import fs from 'node:fs'
import path from 'node:path'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import {
  RESERVED_CATEGORY_LABELS,
  categoryLabelKey,
  idParamSchema,
  isCategoryIconKey,
  normalizeCategoryLabel,
  tagNameSchema,
  type Category,
} from '@roost/core'
import type { DB } from '../db/index.ts'
import { schemaFingerprint, schemaStatus } from '../db/schema.ts'
import { getLogInfo, logEvent } from '../lib/app-log.ts'
import {
  BACKUP_RETENTION,
  createBackup,
  latestBackup,
  listBackups,
  type BackupInfo,
} from '../lib/backups.ts'
import { writeDiagnosticsPack, type DiagnosticsResult } from '../lib/diagnostics-pack.ts'
import { HttpError, conflict, notFound } from '../lib/errors.ts'
import { clearStatusCache } from '../lib/git.ts'
import { toAbsolutePath } from '../lib/paths.ts'
import { categoryByKey, createCategory, listCategories } from '../repos/categories.ts'
import { insertProject, nextSortOrder, setProjectFlags } from '../repos/projects.ts'
import { setProjectTags } from '../repos/tags.ts'
import { listTrash, purgeTrash, restoreTrash } from '../repos/trash.ts'
import { parse } from './index.ts'

/**
 * 数据安全（第 3 批）：回收站、导出/导入、数据库备份、schema 状态。
 *
 * 三条设计原则，读这个文件时先记住：
 *
 * 1. **导出是给人恢复用的**：JSON 能被 `POST /data/import` 完整还原（记录、标签含颜色、
 *    分类、暂停/归档、加入时间、路径）；Markdown 只供阅读/归档，文件头写死这一句。
 * 2. **导入只合并不覆盖**：按路径（归一 + 小写）匹配已有项目 → 跳过并保留现有记录；
 *    不删除任何东西；不要求目录存在（换机器恢复时路径可能暂时不在）。同一份 JSON
 *    再导一次必须全部跳过（幂等）。
 * 3. **派生状态不进导出**：`repo_state` / 作用域基线 / 改写告警 / 回收站只属于本机，
 *    由同步重新得出；导出里没有它们（README 与 Markdown 都写明了）。
 */

/** 导入请求体上限：备份里光是记录正文（每条最多 2 万字）就可能超过 Fastify 默认的 1MB。 */
export const IMPORT_BODY_LIMIT = 10 * 1024 * 1024

/** 一次导入最多几个项目（超过 → 422，不做半截导入）。 */
export const MAX_IMPORT_PROJECTS = 2000

export interface DataRoutesOptions {
  /** 导出目录（app.ts 传 config.exportsDir 或测试注入的临时目录） */
  exportsDir: string
  /**
   * 数据库备份目录（app.ts 已用 `resolveBackupsDir` 解析好；`null` = 不可用/显式禁用，
   * 如未注入目录的内存库）。所有备份相关路由都只认这一个值，保证「列表看到的目录」
   * 与实际写入目录一致。
   */
  backupsDir: string | null
  /**
   * 日志目录（app.ts 已用 `resolveLogDir` 解析好；与 `configureAppLog` 用的是同一个值）。
   * `null` = 不落盘（内存库/显式禁用）；`/data/logs` 与诊断包的 `logs` 都按它来。
   */
  logDir: string | null
  /**
   * 诊断包目录（app.ts 已用 `resolveDiagnosticsDir` 解析好）；`null` = 不可用，
   * `POST /data/diagnostics` 回 409。
   */
  diagnosticsDir: string | null
}

/** 导出 JSON 里一条自定义分类（内置分类不进导出：程序自带，不算用户数据）。 */
export interface ExportCategory {
  key: string
  label: string
  icon: string | null
}

export interface ExportTag {
  name: string
  color: string | null
}

export interface ExportProject {
  name: string
  path: string
  remoteUrl: string | null
  isOwn: boolean
  category: string
  record: string
  addedAt: string
  sortOrder: number
  paused: boolean
  archived: boolean
  tags: ExportTag[]
}

/**
 * `roost-export` v1。**`format` / `version` 是恢复时的身份判据**：认不出来就明确
 * 拒绝（422），不要猜一份长得像的 JSON。
 */
export interface ExportData {
  format: 'roost-export'
  version: 1
  exportedAt: string
  schemaFingerprint: string
  categories: ExportCategory[]
  tags: ExportTag[]
  projects: ExportProject[]
}

const EXPORT_FORMAT = 'roost-export'
/** 改名前的导出格式：导入仍接受，新导出只写 `roost-export`。 */
const LEGACY_EXPORT_FORMAT = 'git-nest-export'
const EXPORT_VERSION = 1

const exportBodySchema = z.object({
  format: z.enum(['json', 'markdown']).default('json'),
})

const tagColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, '颜色需为 #rrggbb')
  .nullish()
  .transform((v) => v || null)

/**
 * 导入里的标签条目。**名字先只验「是字符串」**：空名 / 超长名字按「非法名字跳过」
 * 处理（见 `importData`），不让备份里一条坏标签把整份恢复挡在 422；颜色仍是硬校验
 * （写进库里就是那个值，规则与 `createTagSchema` 相同）。
 */
const importTagSchema = z.object({
  name: z.string(),
  color: tagColorSchema,
})

const importCategorySchema = z.object({
  key: z.string().trim().min(1, '分类 key 不能为空').max(60, '分类 key 过长'),
  label: z.string().trim().min(1, '分类名不能为空').max(30, '分类名过长'),
  // icon 只验形状/长度；是不是白名单里的图标在导入时判（非法 → 跳过这条分类）。
  icon: z.string().trim().max(40).nullish().transform((v) => v || null),
})

const ISO_LIKE_MAX = 64

const importProjectSchema = z.object({
  name: z.string().trim().min(1, '名称不能为空').max(120, '名称过长'),
  path: z.string().trim().min(1, '本地路径不能为空').max(400, '路径过长'),
  remoteUrl: z.string().trim().max(500).nullish().transform((v) => v || null),
  isOwn: z.boolean().default(false),
  category: z.string().trim().max(60).default(''),
  /*
    **记录不 trim**：它是用户写的 Markdown，首尾换行也是内容；导入必须原样还原
    导出的记录（`createProjectSchema` 那条 trim 是「从表单写进来」的入口约定，
    这里是从备份恢复，保留字节更重要）。
  */
  record: z.string().max(20_000, '记录过长').default(''),
  addedAt: z
    .string()
    .trim()
    .min(1)
    .max(ISO_LIKE_MAX)
    .refine((v) => !Number.isNaN(Date.parse(v)), '加入时间格式不对')
    .optional(),
  sortOrder: z.number().int().optional(),
  paused: z.boolean().default(false),
  archived: z.boolean().default(false),
  tags: z.array(importTagSchema).max(20, '标签最多 20 个').default([]),
})

/**
 * 导入载荷。**只有 `format` / `version` 与每个项目的 `name` / `path` 是硬必填**；
 * 其余字段缺省按安全默认处理（false / 空串 / 服务器当前时间 / 该分类的下一个排序值）。
 * 理由：备份除了从本程序导出，也可能被手写/旧版本改过；少一个布尔字段不该让整份恢复
 * 失败。形状不对或超限（名字/路径长度、记录长度、标签数、颜色、项目数）仍然 422。
 */
const exportImportDataSchema = z.object({
  format: z.enum([EXPORT_FORMAT, LEGACY_EXPORT_FORMAT]),
  version: z.literal(EXPORT_VERSION),
  exportedAt: z.string().optional(),
  schemaFingerprint: z.string().optional(),
  categories: z.array(importCategorySchema).max(500).default([]),
  tags: z.array(importTagSchema).max(2000).default([]),
  projects: z.array(importProjectSchema).max(MAX_IMPORT_PROJECTS),
})

const importBodySchema = z.object({ data: exportImportDataSchema })

type ImportData = z.infer<typeof exportImportDataSchema>

/** 已有同路径时的跳过原因（前端按这个文案显示，别再改字面量）。 */
const SKIP_REASON = '已经在清单里（保留现有记录）'

export const dataRoutes = (db: DB, options: DataRoutesOptions): FastifyPluginAsync => async (fastify) => {
  /* ---------------------------------------------------------------- 回收站 */

  fastify.get('/trash', async () => ({ items: listTrash(db) }))

  fastify.post('/trash/:id/restore', async (req) => {
    const { id } = req.params as { id: string }
    const trashId = parse(idParamSchema, id)
    const result = restoreTrash(db, trashId)
    if (!result.ok) {
      if (result.reason === 'not_found') throw notFound('回收站项目')
      throw conflict('这个路径已经在清单里了')
    }
    // 恢复可能把一条路径重新带回清单：状态缓存按路径存，清掉才不会拿旧结论。
    clearStatusCache()
    logEvent('info', 'trash.restored', {
      trashId,
      projectId: result.projectId,
      name: result.project.name,
      path: result.project.path,
      reusedOriginalId: result.reusedOriginalId,
    })
    return { project: result.project }
  })

  fastify.delete('/trash/:id', async (req) => {
    const { id } = req.params as { id: string }
    const trashId = parse(idParamSchema, id)
    /*
      先确认条目在不在：**404 不做任何备份**（也不该因为备份目录坏了把 404 变成 500）。
      彻底删除是不可恢复的最后一步，动手前先给整库存一份快照；备份失败就取消删除，
      回收站行原样保留。
    */
    const trash = readTrashRow(db, trashId)
    if (trash === null) throw notFound('回收站项目')
    try {
      ensurePrePurgeBackup(trash.deletedAt)
    } catch (err) {
      throw backupFailed('清空回收站前自动备份失败，已取消彻底删除', err)
    }
    if (!purgeTrash(db, trashId)) throw notFound('回收站项目')
    logEvent('info', 'trash.purged', {
      trashId,
      name: trash.name,
      path: trash.path,
      deletedAt: trash.deletedAt,
    })
    return { removed: trashId }
  })

  /**
   * 彻底删除前的自动备份，**同批合并**：
   *
   * 连续彻底删多条时不为每条都新拍一份——只要最近一份 `pre-purge` 备份的 createdAt
   * （文件 mtime）**严格晚于**这条的 `deletedAt`，那份整库快照里就已经有这条回收站行
   * 了，直接复用。理由：`pre-purge` 只保留 3 份，若每条都拍，同批里刚删的那条反而会
   * 只存在于即将被裁掉的旧备份里；合并后「这一批」共用最新那份。
   *
   * 时间读不懂或恰好相等 → 不复用，宁可多拍一份（安全方向）。
   * 备份目录不可用（`backupsDir === null`，如内存库且未注入）→ 跳过。
   */
  function ensurePrePurgeBackup(deletedAt: string): void {
    const dir = options.backupsDir
    if (dir === null) return
    const latest = latestBackup(dir, 'pre-purge')
    if (latest !== null) {
      const backupAt = Date.parse(latest.createdAt)
      const itemDeletedAt = Date.parse(deletedAt)
      if (Number.isFinite(backupAt) && Number.isFinite(itemDeletedAt) && backupAt > itemDeletedAt) {
        return
      }
    }
    createBackup(db, { reason: 'pre-purge', dir })
  }

  /* ------------------------------------------------------------------ 导出 */

  fastify.post('/data/export', async (req) => {
    const startedAt = Date.now()
    const { format } = parse(exportBodySchema, req.body ?? {})
    const exportedAt = new Date().toISOString()
    const fingerprint = schemaFingerprint()
    const { categories, tags, projects } = collectExportData(db)
    const data: ExportData = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt,
      schemaFingerprint: fingerprint,
      categories,
      tags,
      projects,
    }

    // Markdown 里项目分类要显示成「显示名（key）」；导出只带自定义分类，所以渲染时
    // 读全量分类表（含内置四项）。
    const content =
      format === 'json'
        ? `${JSON.stringify(data, null, 2)}\n`
        : renderMarkdown(data, listCategories(db))

    const dir = path.resolve(options.exportsDir)
    // 目录不存在就建：用户不用先手动准备 exports/；也别在建目录失败时假装写成功。
    fs.mkdirSync(dir, { recursive: true })

    const ext = format === 'json' ? 'json' : 'md'
    const base = `roost-export-${fileStamp(new Date(exportedAt))}`
    const file = writeUniqueFile(dir, base, ext, content)
    const response = {
      format,
      path: file,
      dir,
      bytes: Buffer.byteLength(content, 'utf8'),
      projects: projects.length,
      categories: categories.length,
      tags: tags.length,
      exportedAt,
      schemaFingerprint: fingerprint,
    }
    // 导出成功留痕：记格式/文件名/大小/条数；记录正文与文件内容绝不进日志
    logEvent('info', 'data.exported', {
      format,
      file: path.basename(file),
      dir,
      bytes: response.bytes,
      counts: { projects: projects.length, categories: categories.length, tags: tags.length },
      exportedAt,
      durationMs: Date.now() - startedAt,
    })
    return response
  })

  /* ------------------------------------------------------------------ 导入 */

  fastify.post('/data/import', { bodyLimit: IMPORT_BODY_LIMIT }, async (req) => {
    const startedAt = Date.now()
    const { data } = parse(importBodySchema, req.body ?? {})
    /*
      校验通过后、落库之前先整库快照：导入是「只合并不覆盖」的批量写，但仍是影响面
      最大的一步；备份失败就取消整次导入（一条都不执行）。内存库/未注入备份目录时
      `createBackup` 返回 null，直接继续。
    */
    try {
      createBackup(db, { reason: 'pre-import', dir: options.backupsDir })
    } catch (err) {
      throw backupFailed('导入前自动备份失败，已取消导入', err)
    }
    const result = importData(db, data)
    // 导入会带回新项目（可能包含刚被移出清单的路径）：缓存按路径存，清掉重算。
    clearStatusCache()
    logEvent('info', 'data.imported', {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      created: result.projectsCreated,
      skipped: result.projectsSkipped,
      categoriesCreated: result.categoriesCreated,
      tagsCreated: result.tagsCreated,
      total: data.projects.length,
      durationMs: Date.now() - startedAt,
    })
    return result
  })

  /* ------------------------------------------------------------ 数据库备份 */

  /**
   * 备份列表：`dir` 始终返回（哪怕是 null 或目录还不存在），前端据此说明「备份在哪 /
   * 为什么不可用」；`retention` 原样回给前端展示保留策略（每种原因各留几份）。
   * 目录不存在/不是目录 → items 为 `[]`（还没备份过是正常状态）；其它读取错误照实抛。
   */
  fastify.get('/data/backups', async () => ({
    dir: options.backupsDir,
    items: listBackups(options.backupsDir),
    retention: { ...BACKUP_RETENTION },
  }))

  /**
   * 手动整库备份（无 body）。成功返回新备份信息；没有可用目录（内存库且未注入）→ 409；
   * 写入失败 → 500。成功后 `createBackup` 内部已按保留策略裁剪，不写任何业务表，
   * 所以不需要 `clearStatusCache`。
   */
  fastify.post('/data/backup', async () => {
    if (options.backupsDir === null) throw backupUnavailable()
    let backup: BackupInfo | null
    try {
      backup = createBackup(db, { reason: 'manual', dir: options.backupsDir })
    } catch (err) {
      throw backupFailed('数据库备份失败', err)
    }
    // 目录非 null 时正常不会走到这里；真返回 null（目录配置在解析层被当成无效）也按不可用回。
    if (backup === null) throw backupUnavailable()
    return { backup }
  })

  /* ------------------------------------------------------------ 日志与诊断 */

  /**
   * 日志信息：目录在哪、当前/归档文件各多大、壳日志路径、诊断目录、上限。
   * 前端「设置 → 数据」用它显示打开日志目录与文件列表；内存库/未启用时如实返回 null。
   */
  fastify.get('/data/logs', async () => {
    const info = getLogInfo()
    return {
      dir: info.dir,
      appLog: info.appLog,
      shellLog: info.shellLog,
      diagnosticsDir:
        options.diagnosticsDir === null ? null : path.resolve(options.diagnosticsDir),
      files: info.files,
      limits: info.limits,
    }
  })

  const diagnosticsBodySchema = z.object({
    /** 用户写的一句现象；也进诊断包的 `note`（最终统一脱敏） */
    note: z.string().max(1000, '说明最多 1000 字').optional(),
  })

  /**
   * 一键导出诊断包。成功返回 `{path, dir, bytes, generatedAt}`；没有可用目录 409；
   * 生成/写入失败 500 `diagnostics_failed`（带准确原因，不假装成功）。
   */
  fastify.post('/data/diagnostics', async (req) => {
    const { note } = parse(diagnosticsBodySchema, req.body ?? {})
    if (options.diagnosticsDir === null || options.diagnosticsDir.trim() === '') {
      throw new HttpError(409, 'diagnostics_unavailable', '当前没有可用的诊断目录')
    }
    const startedAt = Date.now()
    let result: DiagnosticsResult
    try {
      result = writeDiagnosticsPack(db, {
        paths: {
          dbFile: db.name,
          logDir: options.logDir,
          backupsDir: options.backupsDir,
          exportsDir: options.exportsDir,
          diagnosticsDir: options.diagnosticsDir,
        },
        ...(note === undefined ? {} : { note }),
      })
    } catch (err) {
      // 任何失败都翻成明确的 diagnostics_failed；错误处理器还会再记一条 http.error
      const detail = err instanceof Error ? err.message : String(err)
      throw new HttpError(500, 'diagnostics_failed', `导出诊断包失败：${detail}`)
    }
    logEvent('info', 'diagnostics.exported', {
      file: path.basename(result.path),
      dir: result.dir,
      bytes: result.bytes,
      generatedAt: result.generatedAt,
      durationMs: Date.now() - startedAt,
      noteChars: (note ?? '').trim().length,
    })
    return result
  })

  /* ------------------------------------------------------------ schema 状态 */

  fastify.get('/schema', async () => {
    const status = schemaStatus(db)
    return {
      ok: status.ok,
      fingerprint: status.fingerprint,
      migrations: status.expected.map((id) => ({ id })),
      applied: status.applied,
      storedFingerprint: status.storedFingerprint,
    }
  })
}

/* ====================================================================== 备份辅助 */

/** 没有可用备份目录（内存库且未注入、或显式禁用）时手动备份的回执。 */
function backupUnavailable(): HttpError {
  return new HttpError(409, 'backup_unavailable', '当前数据库没有文件路径，无法做数据库备份')
}

/**
 * 把备份步骤的失败翻译成 `backup_failed`（500），消息 = `<动作>：<原因>`。
 *
 * **备份步骤里的任何异常都按备份失败处理**（不只是 `BackupError`）：这条 try 块里只有
 * 备份这一件事，出什么错都意味着「没拿到安全快照」，导入/彻底删除必须取消并告诉用户
 * 准确原因；若漏给全局错误处理，前端只会看到「服务器出错了，看日志」。
 */
function backupFailed(action: string, err: unknown): HttpError {
  const detail = err instanceof Error ? err.message : String(err)
  return new HttpError(500, 'backup_failed', `${action}：${detail}`)
}

/**
 * 读回收站条目的最小信息（`deletedAt` 判 pre-purge 备份能否复用；name/path 进日志）。
 * 只查需要的三列，不把整个列表读出来——404 判断也不该做任何备份动作。
 */
function readTrashRow(
  db: DB,
  trashId: number,
): { name: string; path: string; deletedAt: string } | null {
  const row = db
    .prepare('SELECT name, path, deleted_at FROM project_trash WHERE id = ?')
    .get(trashId) as { name: string; path: string; deleted_at: string } | undefined
  return row === undefined ? null : { name: row.name, path: row.path, deletedAt: row.deleted_at }
}

/* ====================================================================== 导出 */

interface ExportProjectRow {
  id: number
  name: string
  path: string
  remote_url: string | null
  is_own: number
  category: string
  record: string
  added_at: string
  sort_order: number
  paused: number
  archived: number
}

/**
 * 从库里读一份稳定的导出快照（一个事务里读完，避免读到一半别的请求改了清单）。
 *
 * 项目按 id 升序：两次导出（没有改动时）顺序一致，方便人 diff。
 */
function collectExportData(db: DB): {
  categories: ExportCategory[]
  tags: ExportTag[]
  projects: ExportProject[]
} {
  const read = db.transaction(() => {
    // 只导出用户自定义分类：内置四项由程序自带，写进 JSON/导入反而会被当成用户数据。
    const categories = db
      .prepare(
        `SELECT key, label, icon FROM categories WHERE builtin = 0 ORDER BY sort_order, key`,
      )
      .all() as ExportCategory[]

    const tags = db
      .prepare('SELECT name, color FROM tags ORDER BY name COLLATE NOCASE')
      .all() as ExportTag[]

    const rows = db
      .prepare(
        `SELECT p.id, p.name, p.path, p.remote_url, p.is_own, p.category, p.record,
                p.added_at, p.sort_order,
                COALESCE(pf.paused, 0) AS paused, COALESCE(pf.archived, 0) AS archived
         FROM projects p LEFT JOIN project_flags pf ON pf.project_id = p.id
         ORDER BY p.id ASC`,
      )
      .all() as ExportProjectRow[]

    const tagRows = db
      .prepare(
        `SELECT pt.project_id AS projectId, t.name, t.color
         FROM project_tags pt JOIN tags t ON t.id = pt.tag_id
         ORDER BY t.name COLLATE NOCASE`,
      )
      .all() as { projectId: number; name: string; color: string | null }[]
    const tagsByProject = new Map<number, ExportTag[]>()
    for (const row of tagRows) {
      const list = tagsByProject.get(row.projectId) ?? []
      list.push({ name: row.name, color: row.color })
      tagsByProject.set(row.projectId, list)
    }

    return {
      categories,
      tags,
      projects: rows.map((r) => ({
        name: r.name,
        path: r.path,
        remoteUrl: r.remote_url,
        isOwn: r.is_own === 1,
        category: r.category,
        record: r.record,
        addedAt: r.added_at,
        sortOrder: r.sort_order,
        paused: r.paused === 1,
        archived: r.archived === 1,
        tags: tagsByProject.get(r.id) ?? [],
      })),
    }
  })
  return read()
}

/**
 * 导出文件名里的时间戳：**本地时间**（用户对着自己钟表找文件），与内容里 ISO 的
 * `exportedAt` 指向同一时刻。`YYYYMMDD-HHmmss`。
 */
function fileStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/**
 * 往导出目录写一个**新**文件：同名已存在就依次试 `-2`、`-3`……
 *
 * 用 `flag: 'wx'`（文件已存在则失败）而不是「先 existsSync 再写」：后者两步之间
 * 有窗口，而「导出绝不覆盖已有备份」是这条路的硬保证。同一秒连点两次导出会得到
 * 两个文件，而不是后一次把前一次悄悄盖掉。
 */
function writeUniqueFile(dir: string, base: string, ext: string, content: string): string {
  for (let n = 1; n <= 1000; n += 1) {
    const name = n === 1 ? `${base}.${ext}` : `${base}-${n}.${ext}`
    const file = path.join(dir, name)
    try {
      fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
      return file
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
  }
  throw new Error(`同一个导出目录里已有 1000 个同名文件，换个时间再试：${base}`)
}

/** 人读版备份。**文件头第一句就是「JSON 才是恢复用格式」**——别让人拿这份去导入。 */
function renderMarkdown(data: ExportData, allCategories: Category[]): string {
  const labelOf = (key: string): string => {
    if (key === '') return '未分类'
    const hit = allCategories.find((c) => c.key === key)
    return hit ? `${hit.label}（${hit.key}）` : key
  }
  const tagText = (tags: ExportTag[]): string => {
    if (tags.length === 0) return '（无）'
    return tags.map((t) => (t.color ? `${t.name}（${t.color}）` : t.name)).join('、')
  }

  const lines: string[] = []
    lines.push('# Roost 数据导出')
  lines.push('')
  lines.push(
    '> **JSON 才是恢复用格式，本文件供阅读/归档。** 恢复数据请用同名 `.json` 导出文件走 `POST /api/data/import`；这份 Markdown 不能导入。',
  )
  lines.push('')
  lines.push(`- 导出时间：${data.exportedAt}`)
  lines.push(`- schema 指纹：\`${data.schemaFingerprint}\``)
  lines.push(
    `- 项目：${data.projects.length} 个；自定义分类：${data.categories.length} 个；标签：${data.tags.length} 个`,
  )
  lines.push('')
  lines.push(
    '> 不包含派生状态（上次检查结论、上游基线、改写告警、回收站）——那些由同步重新得出，或只属于本机数据库；JSON 导出同样不含它们。',
  )
  lines.push('')

  lines.push('## 分类')
  lines.push('')
  const builtinLabels = allCategories.filter((c) => c.builtin).map((c) => c.label)
  if (builtinLabels.length > 0) {
    lines.push(`内置分类（程序自带，不随导出写入）：${builtinLabels.join('、')}`)
    lines.push('')
  }
  if (data.categories.length === 0) {
    lines.push('（没有自定义分类）')
  } else {
    for (const c of data.categories) {
      lines.push(`- ${c.label}（\`${c.key}\`）${c.icon ? `，图标：${c.icon}` : ''}`)
    }
  }
  lines.push('')

  lines.push('## 标签')
  lines.push('')
  if (data.tags.length === 0) {
    lines.push('（没有标签）')
  } else {
    for (const t of data.tags) {
      lines.push(`- ${t.color ? `${t.name}（${t.color}）` : t.name}`)
    }
  }
  lines.push('')

  lines.push('## 项目')
  lines.push('')
  for (const p of data.projects) {
    lines.push(`### ${p.name}`)
    lines.push('')
    lines.push(`- 路径：\`${p.path}\``)
    lines.push(`- 分类：${labelOf(p.category)}`)
    lines.push(`- 标签：${tagText(p.tags)}`)
    lines.push(`- 远程：${p.remoteUrl ?? '（无）'}`)
    lines.push(`- 我自己的：${p.isOwn ? '是' : '否'}`)
    lines.push(`- 暂停：${p.paused ? '是' : '否'}`)
    lines.push(`- 归档：${p.archived ? '是' : '否'}`)
    lines.push(`- 加入时间：${p.addedAt}`)
    lines.push('')
    lines.push('#### 记录')
    lines.push('')
    lines.push(p.record.trim() === '' ? '（没有记录）' : p.record)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

/* ====================================================================== 导入 */

interface ImportOutcome {
  projectsCreated: number
  projectsSkipped: number
  categoriesCreated: number
  tagsCreated: number
  skipped: { path: string; reason: string }[]
  /**
   * 实际生效的分类映射：`导入里的 key → 库里实际使用的 key`。
   * 覆盖导入的 `categories` 清单，以及项目引用到的分类（未知分类 → 空串「未分类」，
   * 内置 key → 它自己）。前端可选用它解释「那个分类去哪了」。
   */
  categoriesMapped: Record<string, string>
  schemaFingerprint: string
}

/** 标签名合法化：合法返回 trim 后的名字；空名 / 超长名字返回 null（跳过）。 */
function canonicalTagName(raw: string): string | null {
  const parsed = tagNameSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * 导入一份 `roost-export` v1（整批一个事务：要么按结果落库，要么一条都不落）。
 *
 * 顺序是刻意的：**分类 → 标签 → 项目**。项目和标签都引用分类/标签行，先把它们解析好，
 * 项目循环里只做映射查询，不存在「写到一半又去建分类」的半截状态。
 *
 * 「合并」的具体口径：
 * - 分类：同 key → 用已有；同 label（归一）→ 映射到已有 key；否则新建（icon 非法跳过）；
 * - 标签：缺的按快照颜色建；已有的**保留原颜色**；非法名字跳过；
 * - 项目：路径（`toAbsolutePath` + lower）已在清单里或本批已出现 → 跳过并保留现有记录，
 *   其余插入（不要求目录存在）；不覆盖、不删除任何已有行。
 */
function importData(db: DB, data: ImportData): ImportOutcome {
  const skipped: { path: string; reason: string }[] = []
  const categoriesMapped = new Map<string, string>()
  let projectsCreated = 0
  let projectsSkipped = 0
  let categoriesCreated = 0
  let tagsCreated = 0

  const run = db.transaction(() => {
    /* ---- 1. 分类映射 ---- */
    const existingCategoryKeyByLabel = (label: string): string | null => {
      const wanted = categoryLabelKey(label)
      const hit = listCategories(db).find((c) => categoryLabelKey(c.label) === wanted)
      return hit ? hit.key : null
    }

    for (const imported of data.categories) {
      // 同一个 key 在导入清单里重复出现时，以第一条解析结果为准。
      if (categoriesMapped.has(imported.key)) continue

      // 同 key 已存在（含内置 key）→ 直接用它，不改名字/图标（不覆盖用户现有分类）。
      const byKey = categoryByKey(db, imported.key)
      if (byKey) {
        categoriesMapped.set(imported.key, byKey.key)
        continue
      }

      // 不同 key、同一个显示名（归一 + 忽略大小写）→ 映射到已有 key，不造重复分类。
      const label = normalizeCategoryLabel(imported.label)
      const sameLabel = existingCategoryKeyByLabel(label)
      if (sameLabel !== null) {
        categoriesMapped.set(imported.key, sameLabel)
        continue
      }

      // 保留名（「未分类」）不是真实分类；icon 不在白名单里也不建。
      // 这类条目跳过（项目引用它时归入空串），不让一份备份因为一个坏分类整份进不来。
      if (
        RESERVED_CATEGORY_LABELS.some((r) => categoryLabelKey(r) === categoryLabelKey(label)) ||
        (imported.icon !== null && !isCategoryIconKey(imported.icon))
      ) {
        categoriesMapped.set(imported.key, '')
        continue
      }

      const created = createCategory(db, { label, icon: imported.icon })
      categoriesCreated += 1
      categoriesMapped.set(imported.key, created.key)
    }

    /* ---- 2. 标签 ---- */
    const findTag = db.prepare('SELECT id FROM tags WHERE name = ?')
    const insertTag = db.prepare('INSERT INTO tags (name, color) VALUES (?, ?)')
    const ensureTag = (name: string, color: string | null): void => {
      // 已存在的标签保留它现在的颜色（不覆盖用户改过的颜色）。
      if (findTag.get(name) !== undefined) return
      insertTag.run(name, color)
      tagsCreated += 1
    }

    for (const entry of data.tags) {
      const name = canonicalTagName(entry.name)
      if (name === null) continue // 非法名字跳过
      ensureTag(name, entry.color)
    }

    // 项目引用到的分类：先查导入映射（含新建/映射到已有），再看库里是否已有（内置 key），
    // 都没有就归入空串（未分类）——不失败，映射表里记下「它去了哪」。
    const resolveProjectCategory = (raw: string): string => {
      const key = raw.trim()
      if (key === '') return ''
      const mapped = categoriesMapped.get(key)
      if (mapped !== undefined) return mapped
      if (categoryByKey(db, key)) {
        categoriesMapped.set(key, key)
        return key
      }
      categoriesMapped.set(key, '')
      return ''
    }

    /* ---- 3. 项目 ---- */
    // 与插入时同一套归一（toAbsolutePath + lower）：旧库里的反斜杠/大小写路径也能对上。
    const existingPaths = new Set(
      (db.prepare('SELECT path FROM projects').all() as { path: string }[]).map((r) =>
        toAbsolutePath(r.path).toLowerCase(),
      ),
    )
    const seenInBatch = new Set<string>()
    const batchStartedAt = new Date().toISOString()

    for (const project of data.projects) {
      const abs = toAbsolutePath(project.path)
      const pathKey = abs.toLowerCase()

      // 先确保这个项目引用的标签存在（`tags` 清单是全局数据；项目本身跳过也不该
      // 让备份里的合法标签丢掉）；非法名字跳过。
      const tagNames: string[] = []
      for (const entry of project.tags) {
        const name = canonicalTagName(entry.name)
        if (name === null) continue
        ensureTag(name, entry.color)
        tagNames.push(name)
      }

      const category = resolveProjectCategory(project.category)

      // 已有同路径（大小写不敏感）或本批重复：跳过、保留现有记录，不覆盖任何字段。
      if (existingPaths.has(pathKey) || seenInBatch.has(pathKey)) {
        projectsSkipped += 1
        skipped.push({ path: abs, reason: SKIP_REASON })
        continue
      }
      seenInBatch.add(pathKey)

      const id = insertProject(db, {
        name: project.name,
        path: abs,
        remoteUrl: project.remoteUrl,
        isOwn: project.isOwn,
        category,
        record: project.record,
        sortOrder: project.sortOrder ?? nextSortOrder(db, category),
        addedAt: project.addedAt ?? batchStartedAt,
      })
      setProjectFlags(db, id, { paused: project.paused, archived: project.archived })
      setProjectTags(db, id, tagNames)
      projectsCreated += 1
    }
  })
  run()

  return {
    projectsCreated,
    projectsSkipped,
    categoriesCreated,
    tagsCreated,
    skipped,
    categoriesMapped: Object.fromEntries(categoriesMapped),
    schemaFingerprint: schemaFingerprint(),
  }
}
