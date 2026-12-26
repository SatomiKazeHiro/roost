import fs from 'node:fs'
import path from 'node:path'
import { APP_NAME, APP_VERSION } from '@roost/core'
import { recentCommands } from '@roost/core/git'
import type { DB } from '../db/index.ts'
import { schemaStatus } from '../db/schema.ts'
import {
  CURRENT_LOG_NAME,
  SHELL_LOG_NAME,
  TAIL_MAX_BYTES,
  recentLogEvents,
  readLogTail,
  sanitizeValue,
  type LogEvent,
} from './app-log.ts'
import { listBackups } from './backups.ts'
import { readSettings, type Settings } from './settings.ts'
import { listTasks, type Task, type TaskItem } from './tasks.ts'

/**
 * 诊断包：把「开发者定位问题需要的一切」汇总成**一个可以发给别人的 JSON 文件**。
 *
 * ## 为什么要它
 *
 * 用户说「更新失败/界面卡住/数据不对」时，开发者最缺的是现场：什么版本、什么环境、
 * 结构指纹对不对、设置了什么、当时有哪些任务/备份/命令、日志尾部说了什么。让用户
 * 逐个翻文件、截图、复制粘贴，既慢又容易漏；而且日志里可能有 URL 凭据，不能直接发。
 *
 * 所以设置 → 数据里点「导出诊断包」：服务端把下面这些打包成一个文件，**统一脱敏**，
 * 用户写一句现象即可发给开发者：
 *
 * ```
 * { format: 'roost-diagnostics', version: 1, generatedAt, note,
 *   app, paths, schema, settings, counts,
 *   activity,   // 最近 300 条结构化事件（内存环形缓冲，含未落盘的 debug）
 *   tasks,      // 最近任务精简快照（去掉大块 report / commit 列表）
 *   backups,    // 备份列表（不含完整路径）
 *   commands,   // 最近 1000 条 git 命令（args/cwd 脱敏）
 *   logs }      // app.log / 壳日志的文件路径与尾部（app 300 行 / shell 200 行）
 * ```
 *
 * ## 边界（改之前先读）
 *
 * - **绝不带**：项目记录正文、README、请求 body、设置里的大对象（设置本身很小，原样带）；
 * - **脱敏是最后一道闸**：所有内容组装完再过一遍 `sanitizeValue`（URL userinfo、
 *   token 参数、Authorization、敏感字段名），日志 tail 的原文（尤其壳日志）也走同一道；
 * - **有界**：日志 tail 每份最多读 128KB；命令 1000 条；activity 300 条；整个 JSON
 *   若超过 {@link PACK_SOFT_LIMIT_BYTES}（1.5MB）会从最旧的开始裁 commands/activity/
 *   tail，并写 `truncated: true`（正常情况远小于它）；
 * - **保留最近 10 份**：每次导出写新文件（同秒不覆盖，依次 `-2`/`-3`），旧包自动删；
 * - **失败要明确**：目录不可用由路由回 409；生成/写入失败抛 {@link DiagnosticsError}，
 *   路由回 500 `diagnostics_failed`，不假装成功。
 *
 * 文件名：`<diagnosticsDir>/roost-diag-YYYYMMDD-HHmmss(-N)?.json`（本地时间，和
 * 导出/备份同一个格式，用户对着钟表好找）。
 */

export const DIAGNOSTICS_FORMAT = 'roost-diagnostics'
export const DIAGNOSTICS_VERSION = 1
/** 保留最近这么多份诊断包；更旧的自动删。 */
export const DIAGNOSTICS_KEEP = 10
/** 诊断包里的命令条数上限（与 core 的命令日志上限一致）。 */
export const PACK_COMMANDS_LIMIT = 1000
/** 诊断包里的 activity 事件条数上限（与 app-log 环形缓冲一致）。 */
export const PACK_ACTIVITY_LIMIT = 300
export const PACK_APP_TAIL_LINES = 300
export const PACK_SHELL_TAIL_LINES = 200
/** 单份诊断包软上限：超过时从最旧的开始裁，尽量别让用户发一个几 MB 的文件。 */
export const PACK_SOFT_LIMIT_BYTES = 1_500_000
/** 同一秒里最多尝试多少个文件名后缀（与备份/导出同一套兜底）。 */
const MAX_SAME_SECOND = 1000

// 也认旧品牌前缀 `git-nest-diag-...`：改名前的诊断包继续可列出/裁剪，新包只写 roost-
const DIAG_FILE_RE = /^(?:roost|git-nest)-diag-(\d{8})-(\d{6})(?:-(\d+))?\.json$/

export interface DiagnosticsPaths {
  dbFile: string
  logDir: string | null
  backupsDir: string | null
  exportsDir: string | null
  diagnosticsDir: string | null
}

export interface DiagnosticsAppInfo {
  name: string
  version: string
  pid: number
  node: string
  platform: string
  arch: string
  uptimeSec: number
}

export interface DiagnosticsPathsInfo {
  dbFile: string
  dataDir: string | null
  logDir: string | null
  backupsDir: string | null
  exportsDir: string | null
  diagnosticsDir: string | null
}

export interface DiagnosticsSchemaInfo {
  ok: boolean
  fingerprint: string
  appliedCount: number
  migrationsCount: number
  storedFingerprint: string | null
}

export interface DiagnosticsCounts {
  projects: number
  archived: number
  paused: number
  tags: number
  categories: number
  trash: number
  backups: number
}

/** 任务里的一个仓库项：只留定位用的短字段，去掉 report / commit 列表等大块内容。 */
export interface DiagnosticsTaskItem {
  projectId: number
  name: string
  state: TaskItem['state']
  error: string | null
  outcome: string | null
  status: string | null
  reason: string | null
  verdict: string | null
}

export interface DiagnosticsTask {
  id: string
  kind: Task['kind']
  status: Task['status']
  total: number
  done: number
  cancelRequested: boolean
  summary: Record<string, number> | null
  error: string | null
  createdAt: number
  finishedAt: number | null
  items: DiagnosticsTaskItem[]
}

export interface DiagnosticsBackup {
  name: string
  reason: string
  label: string
  size: number
  createdAt: string
}

export interface DiagnosticsLogs {
  appFile: string | null
  shellFile: string | null
  appTail: string[]
  shellTail: string[]
}

export interface DiagnosticsPack {
  format: typeof DIAGNOSTICS_FORMAT
  version: typeof DIAGNOSTICS_VERSION
  generatedAt: string
  note: string
  app: DiagnosticsAppInfo
  paths: DiagnosticsPathsInfo
  schema: DiagnosticsSchemaInfo
  settings: Settings
  counts: DiagnosticsCounts
  activity: LogEvent[]
  tasks: DiagnosticsTask[]
  backups: DiagnosticsBackup[]
  commands: unknown[]
  logs: DiagnosticsLogs
  /** 仅当触发了 1.5MB 软上限裁剪时出现（正常包没有这个字段） */
  truncated?: boolean
}

export interface BuildDiagnosticsOptions {
  paths: DiagnosticsPaths
  note?: string
  /** 测试注入固定时刻（影响 generatedAt 与文件名） */
  now?: Date
}

export interface WriteDiagnosticsOptions extends BuildDiagnosticsOptions {}

export interface DiagnosticsResult {
  path: string
  dir: string
  bytes: number
  generatedAt: string
}

/** 生成/写入诊断包失败。消息面向用户（路由会把它放进 `diagnostics_failed` 的 message）。 */
export class DiagnosticsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DiagnosticsError'
  }
}

/**
 * 诊断目录该是哪（与备份/日志同一套优先级）：
 * `explicit === null` → null；非空 explicit → 它；`ROOST_DIAGNOSTICS_DIR` → 它；
 * `:memory:`/空库 → null；否则数据库同目录的 `diagnostics/`（与 `logs/`、`backups/`、
 * `exports/` 同级）。
 */
export function resolveDiagnosticsDir(dbFile: string, explicit?: string | null): string | null {
  if (explicit === null) return null
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  const envDir = process.env['ROOST_DIAGNOSTICS_DIR']
  if (envDir !== undefined && envDir.trim() !== '') return envDir
  if (dbFile.trim() === '' || dbFile === ':memory:') return null
  return path.join(path.dirname(dbFile), 'diagnostics')
}

/* ====================================================================== 生成 */

/**
 * 组装（尚未排版/裁剪）诊断包。纯读：不改库、不写文件。
 *
 * 所有内容最后统一过 `sanitizeValue`——调用方不需要自己擦字段。
 * 读备份列表/结构状态失败会抛错（由 `writeDiagnosticsPack` 包成 `DiagnosticsError`；
 * 数据库都读不了时给不出可信诊断，宁可明确失败也不发一份假数据）。
 */
export function buildDiagnosticsPack(db: DB, options: BuildDiagnosticsOptions): DiagnosticsPack {
  const now = options.now ?? new Date()
  const paths = normalizePaths(options.paths)
  const status = schemaStatus(db)
  const settings = readSettings(db)
  const backups = listBackups(paths.backupsDir).map((item) => ({
    name: item.name,
    reason: item.reason,
    label: item.label,
    size: item.size,
    createdAt: item.createdAt,
  }))
  const counts = countRows(db)
  const logDir = paths.logDir
  const appFile = logDir === null ? null : path.join(logDir, CURRENT_LOG_NAME)
  const shellFile = logDir === null ? null : path.join(logDir, SHELL_LOG_NAME)

  const raw: DiagnosticsPack = {
    format: DIAGNOSTICS_FORMAT,
    version: DIAGNOSTICS_VERSION,
    generatedAt: now.toISOString(),
    note: typeof options.note === 'string' ? options.note.slice(0, 1000) : '',
    app: {
      name: APP_NAME,
      version: APP_VERSION,
      pid: process.pid,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.round(process.uptime()),
    },
    paths: {
      dbFile: paths.dbFile,
      dataDir: dataDirOf(paths.dbFile),
      logDir: paths.logDir,
      backupsDir: paths.backupsDir,
      exportsDir: paths.exportsDir,
      diagnosticsDir: paths.diagnosticsDir,
    },
    schema: {
      ok: status.ok,
      fingerprint: status.fingerprint,
      appliedCount: status.applied.length,
      migrationsCount: status.expected.length,
      storedFingerprint: status.storedFingerprint,
    },
    settings,
    counts: { ...counts, backups: backups.length },
    activity: recentLogEvents(PACK_ACTIVITY_LIMIT),
    tasks: listTasks().map(slimTask),
    backups,
    // 最近 1000 条（新的在后）；最终统一脱敏 args/cwd
    commands: recentCommands().slice(-PACK_COMMANDS_LIMIT),
    logs: {
      appFile,
      shellFile,
      appTail: readLogTail(appFile, {
        maxLines: PACK_APP_TAIL_LINES,
        maxBytes: TAIL_MAX_BYTES,
      }),
      shellTail: readLogTail(shellFile, {
        maxLines: PACK_SHELL_TAIL_LINES,
        maxBytes: TAIL_MAX_BYTES,
      }),
    },
  }
  // 最后一道闸：整包脱敏 + 有界化（也顺带把所有共享对象复制成独立快照）
  return sanitizeValue(raw) as DiagnosticsPack
}

/**
 * 生成并写出一份诊断包，返回 `{path, dir, bytes, generatedAt}`。
 *
 * - 没有可用目录 → 抛 `DiagnosticsError`（路由层先判并回 409，这里是库层兜底）；
 * - 目录建不了/文件写不了/生成失败 → 抛 `DiagnosticsError`，消息带原因；
 * - 同秒重名自动加 `-2`/`-3`…（不覆盖已有包）；写成功后裁掉超过 10 份的旧包
 *   （裁剪失败不影响本次导出——文件已经在那儿了）。
 */
export function writeDiagnosticsPack(db: DB, options: WriteDiagnosticsOptions): DiagnosticsResult {
  const { paths } = options
  if (paths.diagnosticsDir === null || paths.diagnosticsDir.trim() === '') {
    throw new DiagnosticsError('当前没有可用的诊断目录')
  }
  const now = options.now ?? new Date()
  const generatedAt = now.toISOString()
  const dirAbs = path.resolve(paths.diagnosticsDir)
  const normalizedPaths = normalizePaths(paths)

  let content: string
  try {
    const pack = buildDiagnosticsPack(db, { ...options, paths: normalizedPaths, now })
    content = fitPackToLimit(pack)
  } catch (err) {
    if (err instanceof DiagnosticsError) throw err
    throw new DiagnosticsError(`生成诊断包失败：${causeText(err)}`)
  }

  try {
    fs.mkdirSync(dirAbs, { recursive: true })
  } catch (err) {
    throw new DiagnosticsError(`无法创建诊断目录 ${dirAbs}：${causeText(err)}`)
  }
  const file = writeUniqueFile(dirAbs, localStamp(now), content)
  try {
    pruneDiagnostics(dirAbs)
  } catch {
    // 新包已经安全落盘；旧包删不掉（被占用/权限）不该让用户以为导出失败，下次再试
  }
  return {
    path: file,
    dir: dirAbs,
    bytes: Buffer.byteLength(content, 'utf8'),
    generatedAt,
  }
}

/**
 * 只保留最近 `keep` 份诊断包，删掉更旧的；返回删掉几份。
 *
 * 只认 `roost-diag-YYYYMMDD-HHmmss(-N)?.json`，其它文件不动；按 mtime 新→旧，
 * mtime 相同再按文件名里的时间戳/序号（与备份列表同一套比较，保证稳定）。
 * 目录不存在 → 0。裁剪失败照实抛（写包路径里自己吞掉）。
 */
export function pruneDiagnostics(
  dir: string | null,
  keep: number = DIAGNOSTICS_KEEP,
): number {
  if (dir === null || dir.trim() === '') return 0
  const dirAbs = path.resolve(dir)
  const limit = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0
    throw err
  }
  const found: FoundDiag[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const parsed = parseDiagName(entry.name)
    if (parsed === null) continue
    const file = path.join(dirAbs, entry.name)
    let stat: fs.Stats
    try {
      stat = fs.statSync(file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    found.push({
      path: file,
      mtimeMs: stat.mtimeMs,
      stamp: parsed.stamp,
      seq: parsed.seq,
      name: entry.name,
    })
  }
  found.sort(compareNewestFirst)
  let removed = 0
  for (const item of found.slice(limit)) {
    try {
      fs.unlinkSync(item.path)
      removed += 1
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
  }
  return removed
}

/* ====================================================================== 内部 */

interface CountRow {
  projects: number
  archived: number
  paused: number
  tags: number
  categories: number
  trash: number
}

function countRows(db: DB): CountRow {
  return db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM projects) AS projects,
         (SELECT COUNT(*) FROM project_flags pf JOIN projects p ON p.id = pf.project_id
           WHERE pf.archived = 1) AS archived,
         (SELECT COUNT(*) FROM project_flags pf JOIN projects p ON p.id = pf.project_id
           WHERE pf.paused = 1) AS paused,
         (SELECT COUNT(*) FROM tags) AS tags,
         (SELECT COUNT(*) FROM categories) AS categories,
         (SELECT COUNT(*) FROM project_trash) AS trash`,
    )
    .get() as CountRow
}

function normalizePaths(input: DiagnosticsPaths): DiagnosticsPaths {
  const dbFile =
    input.dbFile === ':memory:' || input.dbFile === ''
      ? input.dbFile
      : path.resolve(input.dbFile)
  return {
    dbFile,
    logDir: input.logDir === null ? null : path.resolve(input.logDir),
    backupsDir: input.backupsDir === null ? null : path.resolve(input.backupsDir),
    exportsDir: input.exportsDir === null ? null : path.resolve(input.exportsDir),
    diagnosticsDir: input.diagnosticsDir === null ? null : path.resolve(input.diagnosticsDir),
  }
}

function dataDirOf(dbFile: string): string | null {
  if (dbFile.trim() === '' || dbFile === ':memory:') return null
  return path.dirname(dbFile)
}

function slimTask(task: Task): DiagnosticsTask {
  return {
    id: task.id,
    kind: task.kind,
    status: task.status,
    total: task.total,
    done: task.done,
    cancelRequested: task.cancelRequested,
    summary: task.summary ?? null,
    error: task.error ?? null,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt ?? null,
    items: task.items.map(slimTaskItem),
  }
}

function slimTaskItem(item: TaskItem): DiagnosticsTaskItem {
  const result = isRecord(item.result) ? item.result : null
  const errorObj = result !== null && isRecord(result['error']) ? result['error'] : null
  const errorText =
    item.error ??
    (errorObj !== null && typeof errorObj['message'] === 'string' ? errorObj['message'] : null)
  return {
    projectId: item.projectId,
    name: item.name,
    state: item.state,
    error: errorText,
    outcome: stringOrNull(result?.['outcome']),
    status: stringOrNull(result?.['status']),
    reason: stringOrNull(result?.['reason']),
    verdict: verdictOf(result),
  }
}

function verdictOf(result: Record<string, unknown> | null): string | null {
  if (result === null) return null
  const recommendation = isRecord(result['recommendation']) ? result['recommendation'] : null
  const verdict = recommendation?.['verdict'] ?? result['verdict']
  return typeof verdict === 'string' ? verdict : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* ---------------------------------------------------------------- 写文件 */

/**
 * 把包排成 2 空格缩进的 JSON（人读/贴 issue 都方便）；超过软上限就从最旧的
 * commands/activity/tail 开始成半裁掉，直到回到上限以内，并标 `truncated: true`。
 * 正常大小的包不会走到裁剪分支（`truncated` 字段也不会出现）。
 */
function fitPackToLimit(pack: DiagnosticsPack): string {
  let text = serializePack(pack)
  if (Buffer.byteLength(text, 'utf8') <= PACK_SOFT_LIMIT_BYTES) return text

  pack.truncated = true
  const steps: (() => boolean)[] = [
    () => dropOldestHalf(pack.commands),
    () => dropOldestHalf(pack.activity),
    () => dropOldestHalf(pack.logs.appTail),
    () => dropOldestHalf(pack.logs.shellTail),
  ]
  // 每轮至少砍掉一个数组的一半；最多砍到全空，必然收敛。
  for (let guard = 0; guard < 100; guard += 1) {
    if (Buffer.byteLength(text, 'utf8') <= PACK_SOFT_LIMIT_BYTES) break
    let changed = false
    for (const step of steps) {
      if (Buffer.byteLength(text, 'utf8') <= PACK_SOFT_LIMIT_BYTES) break
      if (step()) {
        changed = true
        text = serializePack(pack)
      }
    }
    if (!changed) break
  }
  return text
}

function serializePack(pack: DiagnosticsPack): string {
  return `${JSON.stringify(pack, null, 2)}\n`
}

/** 丢掉数组里最旧的一半（保留靠后的、更新的那些）；空数组返回 false。 */
function dropOldestHalf<T>(items: T[]): boolean {
  if (items.length === 0) return false
  items.splice(0, Math.ceil(items.length / 2))
  return true
}

function writeUniqueFile(dirAbs: string, stamp: string, content: string): string {
  for (let n = 1; n <= MAX_SAME_SECOND; n += 1) {
    const name = n === 1 ? `roost-diag-${stamp}.json` : `roost-diag-${stamp}-${n}.json`
    const file = path.join(dirAbs, name)
    try {
      fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
      return file
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      throw new DiagnosticsError(`无法写入诊断包文件 ${file}：${causeText(err)}`)
    }
  }
  throw new DiagnosticsError(
    `无法写入诊断包（目录 ${dirAbs}）：同一秒里已尝试 ${MAX_SAME_SECOND} 个文件名仍写不进去，换个时间再试`,
  )
}

/** 文件名里的时间戳：**本地时间** `YYYYMMDD-HHmmss`（与导出/备份同一个格式）。 */
function localStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

interface FoundDiag {
  path: string
  name: string
  mtimeMs: number
  stamp: string
  seq: number
}

function parseDiagName(name: string): { stamp: string; seq: number } | null {
  const match = DIAG_FILE_RE.exec(name)
  if (!match) return null
  const seqRaw = match[3]
  const seq = seqRaw === undefined ? 1 : Number.parseInt(seqRaw, 10)
  return {
    stamp: `${match[1] ?? ''}-${match[2] ?? ''}`,
    seq: Number.isFinite(seq) ? seq : 1,
  }
}

/** 新→旧：mtime 降序 → 文件名时间戳降序 → 后缀序号降序 → 名称降序（稳定）。 */
function compareNewestFirst(a: FoundDiag, b: FoundDiag): number {
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs
  if (a.stamp !== b.stamp) return b.stamp.localeCompare(a.stamp)
  if (a.seq !== b.seq) return b.seq - a.seq
  return b.name.localeCompare(a.name)
}

function causeText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
