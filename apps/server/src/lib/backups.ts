import fs from 'node:fs'
import path from 'node:path'
import type { DB } from '../db/index.ts'
import { describeError, logEvent } from './app-log.ts'

/**
 * 轻量版数据库备份（第 3 批补做）。**范围有意收窄**：
 *
 * - 只做「整库快照」：用 SQLite 的 `VACUUM INTO` 产出**自包含**的 `.db` 文件；
 * - 触发点只有四个：手动、迁移前、导入前、清空回收站前；
 * - **不做**定时备份、不做应用内一键恢复、不做每次写操作备份。
 *
 * ## 为什么是 `VACUUM INTO` 而不是复制 `.db`
 *
 * 本程序的库跑在 WAL 模式。刚提交的数据可能还只在 `-wal` 里，直接拷 `.db` 会得到
 * 一份缺数据的「旧库」；关不关连接都改变不了这个事实（只要还有别的连接/没 checkpoint）。
 * `VACUUM INTO` 由 SQLite 自己读一个一致性快照写新库：**运行中也能做**、已提交的 WAL
 * 内容会包含进去，产物是 rollback journal 模式（旁边不会有 `-wal`/`-shm`），拷走即用。
 * 因此失败时不能只删 `.db`，还要顺手清掉可能残留的 sidecar（见 {@link removePartial}）。
 *
 * 注意 `VACUUM INTO` 的两条硬约束（都由 SQLite 强制，命中时统一转成 {@link BackupError}）：
 * 1. 目标文件必须**不存在**（不会覆盖）——所以同秒连备要依次试 `-2`/`-3`……；
 * 2. 不能跑在事务里——这里刻意不包 `db.transaction`，调用方也不该在事务中调用。
 *
 * ## 为什么按 reason 各自保留
 *
 * 四种原因的「价值半衰期」不同：手动备份是用户主动留的，迁移前备份绑定每次升级，
 * 清空回收站前备份只在「连续彻底删除」那几分钟里有用。若混在一起按总数裁剪，
 * 备一次手动就可能把升级前的旧结构备份挤掉。所以每类各自计数（见
 * {@link BACKUP_RETENTION}），互不挤占。
 *
 * ## 导入循环
 *
 * 本文件只 `import type { DB }`（编译后消失）；`db/index.ts` 会 import 本模块做迁移前
 * 备份。**不要**在这里把 `../db/index.ts` 改成值导入，否则运行时成环。
 */

export type BackupReason = 'manual' | 'pre-migration' | 'pre-import' | 'pre-purge'

/**
 * 每种原因各保留最近几份（按 `listBackups` 的新→旧顺序裁剪）。
 * 数值是拍板过的产品口径，别为了省事把某一类调成 0——那等于把那条自动备份关掉。
 */
export const BACKUP_RETENTION: Record<BackupReason, number> = {
  manual: 10,
  'pre-migration': 5,
  'pre-import': 5,
  'pre-purge': 3,
}

/** 给人看的备份原因文案（前端列表、错误消息里直接显示）。 */
export const BACKUP_REASON_LABEL: Record<BackupReason, string> = {
  manual: '手动备份',
  'pre-migration': '迁移前自动备份',
  'pre-import': '导入前自动备份',
  'pre-purge': '清空回收站前自动备份',
}

/**
 * 一份备份的元信息。`createdAt` **取文件 mtime**（不是文件名里的秒）：
 * 文件名只有秒级精度，而「同秒内谁更新」以及「清空回收站前能否复用上一份」都要
 * 毫秒/更细的比较；mtime 恰好是文件真正写下来的时刻。
 */
export interface BackupInfo {
  /** 文件名（`roost-<reason>-YYYYMMDD-HHmmss(-N)?.db`） */
  name: string
  /** 本地绝对路径 */
  path: string
  /** 字节数 */
  size: number
  reason: BackupReason
  /** `BACKUP_REASON_LABEL[reason]` */
  label: string
  /** ISO 时间（文件 mtime） */
  createdAt: string
}

/**
 * 备份失败。消息**面向用户**（路由/启动提示可直接显示），包含失败原因、目标与备份
 * 原因文案（如 `无法创建备份目录 D:\...\backups：EEXIST ...（手动备份）`）。
 */
export class BackupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupError'
  }
}

export interface CreateBackupOptions {
  reason: BackupReason
  /**
   * 备份目录。`undefined` = 交给 {@link resolveBackupsDir} 按「环境变量 / 数据库同目录
   * 的 backups/」决定；`null` = 显式禁用（不落盘，返回 null）；字符串 = 用它。
   */
  dir?: string | null
  /** 文件名里的时间戳（测试注入固定时刻用）；缺省取当前时间。不影响 createdAt（那是 mtime）。 */
  now?: Date
}

/**
 * 备份文件名：`roost-<reason>-YYYYMMDD-HHmmss(.db 或 -N.db)`。
 *
 * 也认旧品牌前缀 `git-nest-...`（改名前的备份仍在 backups/ 里）：列表/裁剪照常，
 * 新备份只写 `roost-` 前缀——旧用户的历史备份不会从界面里消失。
 */
const BACKUP_NAME_RE =
  /^(?:roost|git-nest)-(manual|pre-migration|pre-import|pre-purge)-(\d{8})-(\d{6})(?:-(\d+))?\.db$/

/** 同一秒里最多尝试多少个后缀（`-2`…`-1000`）；正常不可能用完，兜底防死循环。 */
const MAX_SAME_SECOND = 1000

/**
 * 备份目录该是哪：
 *
 * 1. `explicit === null` → `null`（**显式禁用**，优先级最高：内存库测试/不想落盘时用）；
 * 2. `explicit` 非空字符串 → 它；
 * 3. 环境变量 `ROOST_BACKUPS_DIR` 非空 → 它（便携版/测试可整体改位置）；
 * 4. 数据库是 `:memory:`（或文件名为空，SQLite 的临时库）→ `null`
 *    ——**默认绝不把备份写进仓库的 `data/`**；
 * 5. 否则数据库同目录下的 `backups/`，与现有 `exports/` 同级（`roost-data/backups/`）。
 *
 * 空字符串按「没配」处理（继续往下走），避免 `path.resolve('')` 把备份落到进程当前目录。
 */
export function resolveBackupsDir(dbFile: string, explicit?: string | null): string | null {
  if (explicit === null) return null
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  const envDir = process.env['ROOST_BACKUPS_DIR']
  if (envDir !== undefined && envDir.trim() !== '') return envDir
  if (dbFile.trim() === '' || dbFile === ':memory:') return null
  return path.join(path.dirname(dbFile), 'backups')
}

/**
 * 给当前连接做一份整库快照。
 *
 * - 目录解析为 `null`（内存库且没显式注入、或调用方传 `dir: null`）→ 返回 `null`，
 *   **不写任何文件**。这是「测试用内存库不会污染仓库 data/」的第一道闸；
 * - 成功后按原因裁剪旧备份（每种原因各留 {@link BACKUP_RETENTION} 份），返回新备份信息；
 * - 任何一步失败都清掉半成品并抛 {@link BackupError}（消息可直接展示）。
 *
 * 同步执行（better-sqlite3 的调用都是同步的），调用期间不会与别的请求交错。
 */
export function createBackup(db: DB, options: CreateBackupOptions): BackupInfo | null {
  const startedAt = Date.now()
  const dir = resolveBackupsDir(db.name, options.dir)
  if (dir === null) return null
  const label = BACKUP_REASON_LABEL[options.reason]
  const dirAbs = path.resolve(dir)
  try {
    const info = createBackupAt(db, options, dirAbs)
    /*
      每次备份（手动 / 迁移前 / 导入前 / 清空回收站前）成功都要能查到：记原因、文件名、
      大小、耗时与目录。迁移前那份发生在 `buildApp` 配置日志之前，会先暂存在
      app-log 的 pending 里，首次配置时补写（见 `configureAppLog`）。
    */
    logEvent('info', 'backup.created', {
      reason: options.reason,
      label,
      name: info.name,
      size: info.size,
      durationMs: Date.now() - startedAt,
      dir: dirAbs,
    })
    return info
  } catch (err) {
    // 备份失败必须留痕（error 级）：用户看到的 500 / 启动失败要能对回日志
    logEvent('error', 'backup.failed', {
      reason: options.reason,
      label,
      dir: dirAbs,
      durationMs: Date.now() - startedAt,
      error: describeError(err),
    })
    throw err
  }
}

/** 真正干活的部分：目录已解析为非空绝对路径。任何失败抛 `BackupError`（由外层记录并原样抛出）。 */
function createBackupAt(db: DB, options: CreateBackupOptions, dirAbs: string): BackupInfo {
  const label = BACKUP_REASON_LABEL[options.reason]
  try {
    fs.mkdirSync(dirAbs, { recursive: true })
  } catch (err) {
    throw new BackupError(`无法创建备份目录 ${dirAbs}：${causeText(err)}（${label}）`)
  }

  const stamp = fileStamp(options.now ?? new Date())
  /*
    同秒连备时从「这一秒里已有的最大序号 + 1」接着编，而不是找最小空位：
    保留策略会把同一秒里最旧的几份裁掉（比如 base 被裁掉、-2…-11 还在），若直接
    复用空出来的 base，**同一秒里就会出现「名字看着最旧、内容却最新」的备份**，
    排序与人的直觉都会乱。接着最大序号编，`-12` 就是最新的，哪怕更早的已被裁掉。
  */
  const startSeq = nextSameSecondSeq(dirAbs, options.reason, stamp)
  let target: string | null = null
  for (let n = startSeq; n < startSeq + MAX_SAME_SECOND; n += 1) {
    const candidate = path.join(dirAbs, backupFileName(options.reason, stamp, n))
    /*
      目标已存在就跳到下一个后缀：`VACUUM INTO` 本身也拒绝覆盖，但提前跳过能避免
      「先试一次必然失败」的噪音，也保证同秒连备得到 `-2`/`-3` 而不是报错。
    */
    if (fs.existsSync(candidate)) continue
    try {
      db.exec(`VACUUM INTO '${escapeSqlString(candidate)}'`)
      target = candidate
      break
    } catch (err) {
      const existsRace = /output file already exists/i.test(causeText(err))
      // 「已存在」是上面检查之后的竞态（多进程/外部文件）：不能删那个文件，换后缀重试。
      if (!existsRace) removePartial(candidate)
      if (existsRace && n < startSeq + MAX_SAME_SECOND - 1) continue
      throw new BackupError(`无法写入备份文件 ${candidate}：${causeText(err)}（${label}）`)
    }
  }
  if (target === null) {
    throw new BackupError(
      `无法写入备份文件（目录 ${dirAbs}）：同一秒里已尝试 ${MAX_SAME_SECOND} 个文件名仍写不进去，换个时间再试（${label}）`,
    )
  }

  let info: BackupInfo
  try {
    info = readBackupInfo(target, options.reason)
  } catch (err) {
    // 快照文件已经写出来了；这里失败只可能是读不到它（被外部删掉/权限）。不删它。
    throw new BackupError(`备份文件已生成，但无法读取大小/时间 ${target}：${causeText(err)}（${label}）`)
  }

  /*
    保留策略是**事后收拾旧文件**：新备份已经安全落盘，裁剪失败（比如某个旧文件正被
    别的程序占着）不该让调用方以为这次备份失败——否则导入/彻底删除会被无谓取消，
    而备份其实已经在那儿了。删不掉的留到下一次备份再试。
  */
  try {
    pruneBackups(dirAbs)
  } catch {
    // 故意吞掉：见上。
  }
  return info
}

/**
 * 列出备份目录里的备份（新→旧）。
 *
 * 只认 `roost-<reason>-YYYYMMDD-HHmmss(-N)?.db`，其它文件（导出 JSON、用户随手
 * 放的东西、同名目录）一律忽略。排序**先按文件 mtime（即 `createdAt`）降序**；mtime
 * 相同时再按文件名里的时间戳、后缀序号降序（`-3` 比 `-2` 新，`-2` 比无后缀新），
 * 这样同一毫秒内连备的多份也有确定顺序。
 *
 * 读不到目录时的取舍：**目录不存在 / 不是目录**（`ENOENT`/`ENOTDIR`）→ 返回 `[]`
 * （还没备份过是正常状态；测试常把 backupsDir 指到一个文件来模拟失败，GET 列表也
 * 应照常工作）；**其它读取错误**（无权限等）→ **抛给调用方**，不假装「没有备份」——
 * 列表接口若静默返回空，用户会以为备份丢了或从没备过。`dir===null`（禁用）→ `[]`。
 */
export function listBackups(dir: string | null): BackupInfo[] {
  if (dir === null || dir.trim() === '') return []
  const dirAbs = path.resolve(dir)

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw err
  }

  const found: FoundBackup[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const parsed = parseBackupName(entry.name)
    if (parsed === null) continue
    const file = path.join(dirAbs, entry.name)
    let stat: fs.Stats
    try {
      stat = fs.statSync(file)
    } catch (err) {
      // 与裁剪/外部删除的竞态：文件刚被删掉，跳过；其它错误照实抛。
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    found.push({
      mtimeMs: stat.mtimeMs,
      stamp: parsed.stamp,
      seq: parsed.seq,
      info: {
        name: entry.name,
        path: file,
        size: stat.size,
        reason: parsed.reason,
        label: BACKUP_REASON_LABEL[parsed.reason],
        createdAt: stat.mtime.toISOString(),
      },
    })
  }
  found.sort(compareNewestFirst)
  return found.map((f) => f.info)
}

export type BackupRetention = Partial<Record<BackupReason, number>>

/**
 * 按原因各自保留最近 N 份，删掉更旧的；返回删掉的文件数。
 *
 * - 每个 reason 独立计数（`manual` 10 / `pre-migration` 5 / `pre-import` 5 /
 *   `pre-purge` 3），**不跨原因互相挤占**；`retention` 里没写的 reason 用
 *   {@link BACKUP_RETENTION} 的默认值（不会因为传了半张表就把某类全删光）；
 * - 非备份文件（以及 `dir===null`、目录不存在）一律不动/返回 0；
 * - 删除时遇到已被外部删掉的（`ENOENT`）忽略，其它错误抛出（由调用方决定是否致命）。
 */
export function pruneBackups(dir: string | null, retention: BackupRetention = BACKUP_RETENTION): number {
  const items = listBackups(dir)
  if (items.length === 0) return 0

  const byReason = new Map<BackupReason, BackupInfo[]>()
  for (const item of items) {
    const list = byReason.get(item.reason) ?? []
    list.push(item)
    byReason.set(item.reason, list)
  }

  let removed = 0
  for (const [reason, list] of byReason) {
    // 负数/非整数按 0 处理（= 这类一份不留）；默认值照常生效。
    const configured = retention[reason] ?? BACKUP_RETENTION[reason]
    const limit = Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : 0
    for (const item of list.slice(limit)) {
      try {
        fs.unlinkSync(item.path)
        removed += 1
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
    }
  }
  return removed
}

/**
 * 某个原因最新的一份备份（按 {@link listBackups} 的新→旧顺序取第一份）。
 * 清空回收站前用它判断「能不能复用上一份 pre-purge 快照」。
 */
export function latestBackup(dir: string | null, reason: BackupReason): BackupInfo | null {
  return listBackups(dir).find((item) => item.reason === reason) ?? null
}

/* ====================================================================== 内部 */

interface FoundBackup {
  info: BackupInfo
  /** 文件 mtime（毫秒，浮点）；排序第一关键字 */
  mtimeMs: number
  /** 文件名里的时间戳 `YYYYMMDD-HHmmss`；mtime 相同时的第二关键字 */
  stamp: string
  /** 文件名后缀序号：无后缀 = 1，`-2` = 2，`-3` = 3…… */
  seq: number
}

interface ParsedBackupName {
  reason: BackupReason
  stamp: string
  seq: number
}

/** 解析备份文件名；不是备份（或格式不对）返回 null。 */
function parseBackupName(name: string): ParsedBackupName | null {
  const match = BACKUP_NAME_RE.exec(name)
  if (!match) return null
  // 正则的 alternation 已限定 reason 取值，这里是类型收窄。
  const reason = match[1] as BackupReason
  const date = match[2] ?? ''
  const time = match[3] ?? ''
  const seqRaw = match[4]
  const seq = seqRaw === undefined ? 1 : Number.parseInt(seqRaw, 10)
  return {
    reason,
    stamp: `${date}-${time}`,
    seq: Number.isFinite(seq) ? seq : 1,
  }
}

/** 新→旧：mtime 降序 → 文件名时间戳降序 → 后缀序号降序 → 名称降序（保证稳定）。 */
function compareNewestFirst(a: FoundBackup, b: FoundBackup): number {
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs
  if (a.stamp !== b.stamp) return b.stamp.localeCompare(a.stamp)
  if (a.seq !== b.seq) return b.seq - a.seq
  return b.info.name.localeCompare(a.info.name)
}

function readBackupInfo(file: string, reason: BackupReason): BackupInfo {
  const stat = fs.statSync(file)
  return {
    name: path.basename(file),
    path: file,
    size: stat.size,
    reason,
    label: BACKUP_REASON_LABEL[reason],
    createdAt: stat.mtime.toISOString(),
  }
}

/** 生成备份文件名：同一秒内第一份无后缀，之后 `-2`、`-3`…… */
function backupFileName(reason: BackupReason, stamp: string, n: number): string {
  return n === 1 ? `roost-${reason}-${stamp}.db` : `roost-${reason}-${stamp}-${n}.db`
}

/**
 * 这一秒（同一 reason + 时间戳）里下一个可用序号：已有 **文件** 的最大序号 + 1；
 * 一份都没有时从 1（无后缀）开始。读目录失败时退回 1（后面写之前还有 `existsSync` 兜底）。
 */
function nextSameSecondSeq(dirAbs: string, reason: BackupReason, stamp: string): number {
  let max = 0
  try {
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const parsed = parseBackupName(entry.name)
      if (parsed === null) continue
      if (parsed.reason !== reason || parsed.stamp !== stamp) continue
      if (parsed.seq > max) max = parsed.seq
    }
  } catch {
    return 1
  }
  return max + 1
}

/**
 * 文件名里的时间戳：**本地时间**（用户对着自己的钟表找备份），`YYYYMMDD-HHmmss`。
 * 与导出文件（`routes/data.ts` 的 `fileStamp`）同一个格式，方便并排看。
 */
function fileStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/**
 * SQL 字符串字面量里的单引号要双写；`VACUUM INTO` 的路径只能是字面量（不能用
 * `?` 绑定参数）。反斜杠在 SQLite 字符串里**不是**转义符，Windows 路径原样保留即可。
 */
function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''")
}

/**
 * 清理失败留下的半成品。只应在确认目标原本不存在、且 `VACUUM INTO` 非「已存在」
 * 失败之后调用；失败的清理本身不再抛（别盖住原始错误）。
 */
function removePartial(file: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    try {
      fs.rmSync(`${file}${suffix}`, { force: true })
    } catch {
      // 忽略：原始错误更重要。
    }
  }
}

function causeText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
