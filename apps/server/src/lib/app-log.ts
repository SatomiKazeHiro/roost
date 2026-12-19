import fs from 'node:fs'
import path from 'node:path'

/**
 * 排障日志：**独立的、有界的、带上下文的结构化事件日志**（`<logDir>/app.log`）。
 *
 * ## 为什么不是 pino 的 stdout
 *
 * 壳（Rust + tauri-plugin-log）会把 sidecar 的 stdout/stderr 转存到
 * `<data>/logs/git-nest.log`，但那条路有三个问题，正好是「用户出问题后把日志发给
 * 开发者」最需要的三件事做不到：
 * 1. 混着 Fastify 的请求日志、Node 的警告与 `console.error`，没有固定事件名可查；
 * 2. 用户关掉窗口后窗口里的输出就没了，`git-nest.log` 还有壳自己的轮转策略；
 * 3. 里面可能有 URL 里的凭据、token（git 报错原样带出来），**不能直接发给别人**。
 *
 * 所以这里写一份自己的 JSONL：每行 `{ts, level, event, ...fields}`，只记「发生了什么」
 * （任务/备份/导入导出/回收站/HTTP 错误/命令/启动关闭…），不记记录正文、README、
 * 请求 body；写盘前统一脱敏；单文件 2MB、保留 5 份；诊断包再把它与 shell 日志、
 * 命令日志、任务/备份/设置等汇总成一份可分享的 JSON。
 *
 * ## 几条硬规矩（改这个文件前先读）
 *
 * 1. **永不影响业务**：`logEvent` 不抛；写盘失败只吞掉并最多 `console.error` 一次。
 *    日志是排障工具，不能因为它坏了让导入/备份/任务失败。
 * 2. **脱敏在写盘前**：URL userinfo、token 参数、Authorization、敏感字段名统一打码；
 *    后续读文件（tail / 诊断包）也会再脱敏一遍（防手动/旧文件/壳日志里的凭据）。
 * 3. **有界**：磁盘单文件 {@link MAX_BYTES}、保留 {@link KEEP_FILES} 份；内存环形
 *    缓冲 {@link RING_LIMIT} 条。长时间跑的服务不能把磁盘或内存撑爆。
 * 4. **内存缓冲不受级别/文件开关影响**：默认级别 `info` 时 `debug` 事件不落盘，但
 *    仍进环形缓冲——诊断包里的 `activity` 与测试都要能看到完整时间线（`git.command`
 *    之类只在 debug 级别落盘）。文件目录为 `null`（内存库/测试）时同样只进内存。
 * 5. **不记大对象**：单个字符串字段超过 {@link MAX_STRING_LENGTH} 截断、数组/对象
 *    有上限、循环引用变成 `[circular]`。请求 body / 记录正文 / README 不进来。
 *
 * ## 文件布局与轮转
 *
 * ```
 * <logDir>/app.log     当前文件
 * <logDir>/app.1.log   上一份（最新归档）
 * <logDir>/app.2.log   …最多到 app.(KEEP_FILES-1).log
 * <logDir>/git-nest.log  壳转存的 stdout/stderr（不由本模块写，只读/列出/打包）
 * ```
 *
 * 写入前若 `当前大小 + 本行 > maxBytes` 就先轮转（`app.4` 删掉、`app.3→app.4`…、
 * `app.log→app.1.log`，新 `app.log` 从空开始）；启动/配置时若已有 `app.log` 已超限
 * 也会先轮转。单行本身就超限时照写（不把一行 JSON 劈两半），下一行会触发轮转。
 *
 * 上限默认值可用环境变量/`configureAppLog` 参数调小（测试用）：
 * `GIT_NEST_LOG_MAX_BYTES`、`GIT_NEST_LOG_KEEP_FILES`；级别用 `GIT_NEST_LOG_LEVEL`；
 * 目录用 `GIT_NEST_LOG_DIR`（见 `resolveLogDir`）。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** 日志级别（从低到高）。落盘阈值与类型都认这一份。 */
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

/** 单文件上限（字节）。2MB 文本足够放下几千条事件；轮转后旧事件还有 4 份可翻。 */
export const MAX_BYTES = 2_000_000
/** 保留文件总数：当前 `app.log` + `app.1.log`…`app.4.log`。 */
export const KEEP_FILES = 5
/** 内存环形缓冲条数（不落盘的 debug 也在这里，供诊断包 `activity` 与测试读取）。 */
export const RING_LIMIT = 300
/** `configureAppLog` 之前（如迁移前自动备份）先暂存的条数；首次配置时补写进文件。 */
const PENDING_LIMIT = 200

export const CURRENT_LOG_NAME = 'app.log'
/** Rust 壳（tauri-plugin-log）写的 stdout/stderr 文件；本模块只读/列出，不写。 */
export const SHELL_LOG_NAME = 'git-nest.log'

/** 诊断包读取日志尾部时每份最多读这么多字节（按行切，不读整个文件）。 */
export const TAIL_MAX_BYTES = 131_072

/** 单个字符串字段的上限（超出截断并加省略标记）。 */
export const MAX_STRING_LENGTH = 16_000
const MAX_DEPTH = 8
const MAX_ARRAY_LENGTH = 2_000
const MAX_OBJECT_KEYS = 200
const TRUNCATED_SUFFIX = '…[truncated]'

/** 客户端日志限流/去重（`POST /api/client-log` 用；见 `recordClientLog`）。 */
export const CLIENT_LOG_RATE_LIMIT = 100
export const CLIENT_LOG_RATE_WINDOW_MS = 60_000
export const CLIENT_LOG_DEDUPE_MS = 5_000
export const CLIENT_LOG_DETAIL_MAX_CHARS = 4_000

/** 一条日志事件（落盘就是它的 JSON，一行一条）。保留字段 `ts`/`level`/`event` 由本模块写。 */
export interface LogEvent {
  ts: string
  level: LogLevel
  event: string
  [key: string]: unknown
}

/** `/api/data/logs` 与 `getLogInfo()` 里的文件条目。 */
export interface LogFileInfo {
  name: string
  size: number
  /** 文件 mtime（ISO） */
  updatedAt: string
}

export interface LogInfo {
  /** 解析后的日志目录；`null` = 未启用/内存库（不落盘，仅内存缓冲） */
  dir: string | null
  appLog: string | null
  /** 壳日志路径（通常不存在，由 Rust 壳写）；目录为 null 时也是 null */
  shellLog: string | null
  files: LogFileInfo[]
  limits: { maxBytes: number; keepFiles: number }
}

/* ====================================================================== 路径解析 */

/**
 * 日志目录该是哪（与 `resolveBackupsDir` 同一套优先级，测试/便携版一眼能对上）：
 *
 * 1. `explicit === null` → `null`（**显式禁用**；内存库测试/不想落盘时用）；
 * 2. `explicit` 非空字符串 → 它；
 * 3. 环境变量 `GIT_NEST_LOG_DIR` 非空 → 它（便携版/测试可整体改位置）；
 * 4. 数据库是 `:memory:` 或空 → `null`——**默认绝不把测试日志写进仓库的 `data/`**；
 * 5. 否则数据库同目录的 `logs/`，与 `backups/`、`exports/` 同级
 *    （便携版即 `git-nest-data/logs/`）。
 *
 * 空字符串按「没配」处理（继续往下走），避免 `path.resolve('')` 把日志落到进程当前目录。
 */
export function resolveLogDir(dbFile: string, explicit?: string | null): string | null {
  if (explicit === null) return null
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  const envDir = process.env['GIT_NEST_LOG_DIR']
  if (envDir !== undefined && envDir.trim() !== '') return envDir
  if (dbFile.trim() === '' || dbFile === ':memory:') return null
  return path.join(path.dirname(dbFile), 'logs')
}

/* ====================================================================== 脱敏 */

/**
 * 字段名含这些词的，值整块打码成 `***`（不递归进去——密码/token 可能是对象）。
 * 大小写不敏感。
 */
const SENSITIVE_FIELD_RE =
  /(?:password|passwd|token|secret|authorization|credential|cookie|api[_-]?key|private[_-]?key)/i

/*
  字符串内容的脱敏规则。顺序有讲究：
  1. URL userinfo 先整段换掉（`scheme://user:pass@host` → `scheme://***@host`），
     否则后面的 `password=` 之类规则可能只擦掉一半；
  2. Authorization 头 / 裸 Bearer；
  3. 带引号的 `"token": "..."` 与 `token=...`/`token: ...` 这类赋值；
  4. 常见前缀的 token（GitHub / OpenAI / Slack）与 PEM 私钥块。

  **宁可多擦一点，不可漏**：这些字符串会进 `git-nest.log`/诊断包/用户发来的截图，
  本地路径与项目名要保留（排障需要），凭据不能留。
*/
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@"'<>]+)@/gi
const AUTH_HEADER_RE = /\b(authorization\s*[:=]\s*)(?:bearer|basic|token|digest)\s+[^\s"',;]+/gi
const BARE_BEARER_RE = /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const QUOTED_SECRET_RE =
  /(["'])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|apikey|authorization|credential|session[_-]?id)[A-Za-z0-9_.-]*)\1(\s*:\s*)(["'])([^"'\r\n]*?)\4/gi
const SECRET_ASSIGN_RE =
  /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|apikey|signature|credential|session[_-]?id)[A-Za-z0-9_.-]*)(\s*[:=]\s*)([^\s"'&,;)}\]]+)/gi
const SHORT_SECRET_ASSIGN_RE = /\b(auth|sig|key)=([^\s"'&,;)}\]]+)/gi
const TOKEN_PREFIX_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

function maskSecretsInString(input: string): string {
  return input
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(AUTH_HEADER_RE, '$1***')
    .replace(BARE_BEARER_RE, '$1 ***')
    .replace(QUOTED_SECRET_RE, '$1$2$1$3$4***$4')
    .replace(SECRET_ASSIGN_RE, (_match, name: string, sep: string) => `${name}${sep}***`)
    .replace(SHORT_SECRET_ASSIGN_RE, '$1=***')
    .replace(TOKEN_PREFIX_RE, '***')
    .replace(PRIVATE_KEY_RE, '[private key redacted]')
}

/** 把字符串里的 URL 凭据/凭据赋值打码（导出的字符串脱敏入口；诊断包也用它）。 */
export function sanitizeString(input: string): string {
  return clipString(maskSecretsInString(input))
}

function clipString(input: string): string {
  if (input.length <= MAX_STRING_LENGTH) return input
  return `${input.slice(0, MAX_STRING_LENGTH - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`
}

/**
 * 递归脱敏 + 有界化（导出给诊断包与测试用）。
 *
 * - 字段名命中 {@link SENSITIVE_FIELD_RE} → 值变 `***`（null/undefined 原样）；
 * - 字符串 → `sanitizeString`；`Date` → ISO；`Error` → `describeError`；
 * - 数组/对象递归复制（**不改原对象**），超长截断并标 `…[truncated]`；
 * - 循环引用 → `[circular]`；BigInt → 字符串；函数/symbol/undefined 丢弃。
 */
export function sanitizeValue(value: unknown, key?: string): unknown {
  return sanitizeInner(value, key, 0, new WeakSet<object>())
}

function sanitizeInner(
  value: unknown,
  key: string | undefined,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (key !== undefined && key !== '' && SENSITIVE_FIELD_RE.test(key)) {
    if (value === null || value === undefined) return value
    return '***'
  }
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) return sanitizeInner(describeError(value), key, depth, seen)
  if (typeof value !== 'object') return String(value)
  if (depth >= MAX_DEPTH) return '[max-depth]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY_LENGTH).map((item) => sanitizeInner(item, key, depth + 1, seen))
      if (value.length > MAX_ARRAY_LENGTH) items.push(`…[${value.length - MAX_ARRAY_LENGTH} more]`)
      return items
    }
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_OBJECT_KEYS) {
        out._truncatedKeys = Object.keys(value).length - MAX_OBJECT_KEYS
        break
      }
      const next = sanitizeInner(childValue, childKey, depth + 1, seen)
      if (next !== undefined) out[childKey] = next
      count += 1
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** 把任意异常变成可序列化、可脱敏的三/四个字段（`name`/`message`/`stack?`/`code?`）。 */
export function describeError(error: unknown): {
  name: string
  message: string
  stack?: string
  code?: string
} {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      ...(typeof error.stack === 'string' && error.stack !== '' ? { stack: error.stack } : {}),
      ...(typeof code === 'string' ? { code } : {}),
    }
  }
  if (typeof error === 'string') return { name: 'Error', message: error }
  try {
    const text = JSON.stringify(error)
    return { name: 'Error', message: text ?? String(error) }
  } catch {
    return { name: 'Error', message: String(error) }
  }
}

/* ====================================================================== 模块状态 */

interface AppLogState {
  /** 是否已被 `configureAppLog` 配置过（区分「首次配置补写 pending」与「测试重配重置」） */
  configured: boolean
  dir: string | null
  level: LogLevel
  maxBytes: number
  keepFiles: number
  /** 当前 `app.log` 的字节数（配置/写入时维护；外部改动最多导致提前轮转，不致命） */
  currentSize: number
  dirReady: boolean
  writeErrorReported: boolean
}

const state: AppLogState = {
  configured: false,
  dir: null,
  level: 'info',
  maxBytes: MAX_BYTES,
  keepFiles: KEEP_FILES,
  currentSize: 0,
  dirReady: false,
  writeErrorReported: false,
}

const ring: LogEvent[] = []
/**
 * 配置前产生的事件（生产里唯一的来源：`openDatabase` 里迁移前自动备份写
 * `backup.created`，它发生在 `buildApp` 调用 `configureAppLog` 之前）。
 * 首次配置时补写进文件，避免「每次备份都能查到」漏掉升级前那份。
 */
const pending: LogEvent[] = []

/** 客户端日志限流滑动窗口（已记下的时间戳）与 5s 去重表。 */
const clientRateTimestamps: number[] = []
const clientDedupe = new Map<string, number>()

function resetClientLogState(): void {
  clientRateTimestamps.length = 0
  clientDedupe.clear()
}

/* ====================================================================== 配置 */

export interface ConfigureAppLogOptions {
  /** 日志目录；`null` = 不落盘（只保留内存环形缓冲） */
  dir: string | null
  /** 落盘级别（`debug`/`info`/`warn`/`error`）；缺省读 `GIT_NEST_LOG_LEVEL`，再缺省 `info` */
  level?: string
  /** 单文件上限（测试注入小值用）；缺省读 `GIT_NEST_LOG_MAX_BYTES`，再缺省 {@link MAX_BYTES} */
  maxBytes?: number
  /** 保留文件数；缺省读 `GIT_NEST_LOG_KEEP_FILES`，再缺省 {@link KEEP_FILES} */
  keepFiles?: number
}

/**
 * 配置模块级单例（`buildApp` 调用）。
 *
 * - **首次调用**：把配置前暂存的事件（如迁移前备份）按当前目录/级别补写进文件；保留
 *   环形缓冲（诊断包的 `activity` 要能看到 `app.started` 之前的那几条）。之后重启
 *   进程/新建 app 再次配置时，会清空环形缓冲与限流状态（测试里多 `buildApp` 互不串台）。
 * - 每次配置都尝试建目录并接上已有 `app.log` 的大小；若已超限先轮转。
 * - 本函数不抛：目录不可写只记一次 `console.error`（排查日志坏了不能拖垮启动/业务）。
 */
export function configureAppLog(options: ConfigureAppLogOptions): LogInfo {
  const first = !state.configured
  const dir = options.dir === null ? null : path.resolve(options.dir)
  state.dir = dir
  state.level = normalizeLevel(options.level ?? process.env['GIT_NEST_LOG_LEVEL'])
  state.maxBytes = positiveInt(MAX_BYTES, options.maxBytes, envPositiveInt('GIT_NEST_LOG_MAX_BYTES'))
  state.keepFiles = positiveInt(KEEP_FILES, options.keepFiles, envPositiveInt('GIT_NEST_LOG_KEEP_FILES'))
  state.currentSize = 0
  state.dirReady = false
  state.writeErrorReported = false
  resetClientLogState()

  if (!first) {
    // 同一进程里第二次配置（测试里的第二个 app）：清空上一份状态，避免串台。
    ring.length = 0
    pending.length = 0
  }
  state.configured = true

  if (dir !== null) {
    try {
      ensureReady()
    } catch (err) {
      reportWriteError(err)
    }
    // 首次配置：把配置前的事件补写进文件（它们已在 `logEvent` 里脱敏过）。
    if (first && dir !== null && pending.length > 0) {
      for (const entry of pending) {
        if (LEVEL_WEIGHT[entry.level] >= LEVEL_WEIGHT[state.level]) writeLine(entry)
      }
    }
  }
  pending.length = 0
  return getLogInfo()
}

/** 仅测试用：把单例状态（环形缓冲、pending、限流、目录、级别、上限）全部复位。 */
export function resetAppLogForTests(): void {
  state.configured = false
  state.dir = null
  state.level = 'info'
  state.maxBytes = MAX_BYTES
  state.keepFiles = KEEP_FILES
  state.currentSize = 0
  state.dirReady = false
  state.writeErrorReported = false
  ring.length = 0
  pending.length = 0
  resetClientLogState()
}

/* ====================================================================== 写事件 */

/**
 * 记一条事件。**永不抛**（业务代码可以放心调用）。
 *
 * - `fields` 里保留字段 `ts`/`level`/`event` 会被忽略（由本模块统一写，避免覆盖）；
 * - 先脱敏/有界化，再进环形缓冲；落盘只写级别 ≥ 配置级别的事件；
 * - 配置前（`configureAppLog` 之前）的事件进 pending，首次配置时补写；
 * - 磁盘写失败吞掉（最多一次性 `console.error`）。
 */
export function logEvent(
  level: LogLevel,
  event: string,
  fields?: Record<string, unknown>,
): void {
  try {
    const safeLevel = normalizeLevel(level)
    const safeEvent = typeof event === 'string' && event !== '' ? event : 'unknown'
    const safeFields = sanitizeFields(fields)
    const entry: LogEvent = { ts: new Date().toISOString(), level: safeLevel, event: safeEvent, ...safeFields }
    pushRing(entry)
    if (!state.configured) {
      pending.push(entry)
      if (pending.length > PENDING_LIMIT) pending.splice(0, pending.length - PENDING_LIMIT)
      return
    }
    if (state.dir === null) return
    if (LEVEL_WEIGHT[safeLevel] < LEVEL_WEIGHT[state.level]) return
    writeLine(entry)
  } catch {
    // 永不抛：日志坏了不是业务失败的理由
  }
}

function sanitizeFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'ts' || key === 'level' || key === 'event') continue
    const next = sanitizeInner(value, key, 0, new WeakSet<object>())
    if (next !== undefined) out[key] = next
  }
  return out
}

function pushRing(entry: LogEvent): void {
  ring.push(entry)
  if (ring.length > RING_LIMIT) ring.splice(0, ring.length - RING_LIMIT)
}

/**
 * 最近的事件（**旧→新**，与时间线一致）。
 *
 * 不传 `limit` 返回环形缓冲里全部（最多 {@link RING_LIMIT} 条）；传了就取最后 `limit` 条。
 * 返回浅拷贝数组：调用方改不动环形缓冲的顺序/内容（嵌套对象仍共享，需要改请自行拷贝）。
 */
export function recentLogEvents(limit?: number): LogEvent[] {
  if (limit === undefined) return ring.slice()
  if (!Number.isFinite(limit)) return []
  const n = Math.max(0, Math.min(ring.length, Math.floor(limit)))
  return n === 0 ? [] : ring.slice(ring.length - n)
}

/* ====================================================================== 客户端日志 */

export interface ClientLogInput {
  level?: LogLevel
  event: string
  message: string
  detail?: unknown
  url?: string
  at?: string
}

export type ClientLogOutcome = 'logged' | 'duplicate' | 'rate_limited'

/**
 * 收下一条前端上报（`POST /api/client-log` 的实现体；路由只做 zod 校验）。
 *
 * - 事件 `client.log`，顶层 level = 客户端级别（默认 `info`）；字段
 *   `{clientLevel, clientEvent, message, detail?, detailTruncated?, url?, at?}`。
 *   **注意字段名是 `clientEvent`**：顶层 `event` 已被事件名 `client.log` 占用，
 *   同名会互相覆盖（任务描述里的 `event` 字段只能这么落地）。
 * - `detail` 序列化后 > {@link CLIENT_LOG_DETAIL_MAX_CHARS} 截断（保留前 4000 字符，
 *   并加 `detailTruncated: true`）；正常情况保留原对象（由 `logEvent` 再脱敏）。
 * - 同 `event + message` 5 秒内去重；每分钟最多记 {@link CLIENT_LOG_RATE_LIMIT} 条；
 *   被去重/限流的**静默丢弃**（仍由路由回 `{ok:true}`）。
 * - 返回 `'logged' | 'duplicate' | 'rate_limited'`（测试与路由可观测；正常路由忽略）。
 * - 永不抛：任何内部异常都当作丢弃。
 */
export function recordClientLog(input: ClientLogInput, now: number = Date.now()): ClientLogOutcome {
  try {
    const level = normalizeLevel(input.level)
    const event = String(input.event)
    const message = String(input.message)

    // 先清掉过期的去重项，免得 Map 无限涨（每 5s 一批事件规模很小）
    if (clientDedupe.size > 500) {
      for (const [key, at] of clientDedupe) {
        if (now - at >= CLIENT_LOG_DEDUPE_MS) clientDedupe.delete(key)
      }
    }
    const dedupeKey = `${event}\u0000${message}`
    const last = clientDedupe.get(dedupeKey)
    if (last !== undefined && now - last < CLIENT_LOG_DEDUPE_MS) return 'duplicate'

    // 滑动窗口限流（只看已记下的；被去重/限流的不占额度）
    const windowStart = now - CLIENT_LOG_RATE_WINDOW_MS
    while (clientRateTimestamps.length > 0 && clientRateTimestamps[0]! <= windowStart) {
      clientRateTimestamps.shift()
    }
    if (clientRateTimestamps.length >= CLIENT_LOG_RATE_LIMIT) return 'rate_limited'
    clientRateTimestamps.push(now)
    clientDedupe.set(dedupeKey, now)

    const fields: Record<string, unknown> = {
      clientLevel: level,
      clientEvent: event,
      message,
    }
    const detail = prepareClientDetail(input.detail)
    if (detail !== undefined) {
      fields.detail = detail.value
      if (detail.truncated) fields.detailTruncated = true
    }
    if (input.url !== undefined) fields.url = input.url
    if (input.at !== undefined) fields.at = input.at
    logEvent(level, 'client.log', fields)
    return 'logged'
  } catch {
    return 'rate_limited'
  }
}

function prepareClientDetail(
  detail: unknown,
): { value: unknown; truncated: boolean } | undefined {
  if (detail === undefined) return undefined
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(detail)
  } catch {
    serialized = undefined
  }
  if (serialized === undefined) {
    try {
      serialized = String(detail)
    } catch {
      serialized = '[unserializable]'
    }
  }
  if (serialized.length > CLIENT_LOG_DETAIL_MAX_CHARS) {
    return { value: serialized.slice(0, CLIENT_LOG_DETAIL_MAX_CHARS), truncated: true }
  }
  return { value: detail, truncated: false }
}

/* ====================================================================== 读日志信息 */

/**
 * 日志目录里的相关文件（`app*.log*` + `git-nest.log*`），按 mtime 新→旧。
 * 目录不存在/不是目录 → `[]`；其它读取错误照实抛（接口层据此 500，不假装没日志）。
 */
export function listLogFiles(dir: string | null): LogFileInfo[] {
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
  const found: { mtimeMs: number; info: LogFileInfo }[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!isLogFileName(entry.name)) continue
    let stat: fs.Stats
    try {
      stat = fs.statSync(path.join(dirAbs, entry.name))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    found.push({
      mtimeMs: stat.mtimeMs,
      info: { name: entry.name, size: stat.size, updatedAt: stat.mtime.toISOString() },
    })
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.info.name.localeCompare(b.info.name))
  return found.map((f) => f.info)
}

/** 哪些文件名算「我们的日志」：`app*.log*` 与 `git-nest.log*`。 */
function isLogFileName(name: string): boolean {
  return /^app.*\.log.*$/.test(name) || /^git-nest\.log.*$/.test(name)
}

/**
 * 当前日志配置与文件信息（`GET /api/data/logs` 的主体）。
 * `files` 读取失败（权限等）会抛；目录不存在返回 `[]`。
 */
export function getLogInfo(): LogInfo {
  return {
    dir: state.dir,
    appLog: state.dir === null ? null : path.join(state.dir, CURRENT_LOG_NAME),
    shellLog: state.dir === null ? null : path.join(state.dir, SHELL_LOG_NAME),
    files: listLogFiles(state.dir),
    limits: { maxBytes: state.maxBytes, keepFiles: state.keepFiles },
  }
}

/**
 * 读文件末尾最近若干行（诊断包 tail 用；**每份最多读 `maxBytes` 字节**）。
 *
 * - 文件不存在/读不了/不是文件 → `[]`（诊断包不能因为某份日志缺失就失败）；
 * - 从中间截断时丢掉可能不完整的第一行；末尾空行去掉；按 `\r?\n` 切；
 * - 返回**未脱敏**原文（诊断包调用方负责 `sanitizeString`；app.log 本身已脱敏，
 *   shell 日志则未必）。
 */
export function readLogTail(
  file: string | null | undefined,
  options: { maxLines?: number; maxBytes?: number } = {},
): string[] {
  if (file === null || file === undefined || file === '') return []
  const maxLines = Math.max(0, Math.floor(options.maxLines ?? 300))
  if (maxLines === 0) return []
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? TAIL_MAX_BYTES))
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size === 0) return []
    const start = Math.max(0, stat.size - maxBytes)
    const length = stat.size - start
    const buffer = Buffer.alloc(length)
    const fd = fs.openSync(file, 'r')
    try {
      fs.readSync(fd, buffer, 0, length, start)
    } finally {
      fs.closeSync(fd)
    }
    let text = buffer.toString('utf8')
    if (start > 0) {
      // 从中间开始读：第一行很可能是半行，丢掉它（否则会误导排查）
      const newline = text.indexOf('\n')
      text = newline === -1 ? '' : text.slice(newline + 1)
    }
    let lines = text.split(/\r?\n/)
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (lines.length > maxLines) lines = lines.slice(lines.length - maxLines)
    return lines
  } catch {
    return []
  }
}

/* ====================================================================== 磁盘写入 / 轮转 */

function archiveName(index: number): string {
  return `app.${index}.log`
}

/**
 * 首次写入/配置时接上已有文件：建目录、读大小；若已超限先轮转。
 * 失败抛给调用方（`writeLine`/`configureAppLog` 会吞掉并记一次 console.error）。
 */
function ensureReady(): void {
  if (state.dirReady || state.dir === null) return
  const dir = state.dir
  fs.mkdirSync(dir, { recursive: true })
  const current = path.join(dir, CURRENT_LOG_NAME)
  let size = 0
  try {
    size = fs.statSync(current).size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (size >= state.maxBytes) {
    rotate(dir, state.keepFiles)
    size = 0
  }
  state.currentSize = size
  state.dirReady = true
}

function writeLine(entry: LogEvent): void {
  if (state.dir === null) return
  try {
    const line = `${JSON.stringify(entry)}\n`
    const bytes = Buffer.byteLength(line, 'utf8')
    ensureReady()
    const dir = state.dir
    if (state.currentSize > 0 && state.currentSize + bytes > state.maxBytes) {
      rotate(dir, state.keepFiles)
      state.currentSize = 0
    }
    fs.appendFileSync(path.join(dir, CURRENT_LOG_NAME), line, 'utf8')
    state.currentSize += bytes
  } catch (err) {
    reportWriteError(err)
  }
}

/**
 * 轮转：删最旧、依次后移、当前文件 → `app.1.log`；新 `app.log` 由下一次写入创建。
 * 保留总数 `keepFiles`（`keepFiles<=1` 时直接删掉当前文件，只留一个空位）。
 * 失败抛给调用方（写盘失败只吞掉，不影响业务）。
 */
function rotate(dir: string, keepFiles: number): void {
  const current = path.join(dir, CURRENT_LOG_NAME)
  const keep = Math.max(1, Math.floor(keepFiles))
  if (keep <= 1) {
    rmIfExists(current)
    return
  }
  // 最旧的 `app.(keep-1).log` 直接删掉；之后从大到小后移，最后把当前文件挪到 app.1.log
  rmIfExists(path.join(dir, archiveName(keep - 1)))
  for (let i = keep - 2; i >= 1; i -= 1) {
    renameIfExists(path.join(dir, archiveName(i)), path.join(dir, archiveName(i + 1)))
  }
  renameIfExists(current, path.join(dir, archiveName(1)))
}

function rmIfExists(file: string): void {
  try {
    fs.rmSync(file, { force: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

function renameIfExists(from: string, to: string): void {
  try {
    fs.renameSync(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/** 写盘失败：吞掉；进程生命周期内最多 `console.error` 一次（避免刷屏/拖慢业务）。 */
function reportWriteError(err: unknown): void {
  if (state.writeErrorReported) return
  state.writeErrorReported = true
  try {
    console.error('[app-log] 写排障日志失败（已忽略，不影响业务）：', err)
  } catch {
    // console 本身坏了也不管
  }
}

/* ====================================================================== 小工具 */

function normalizeLevel(value: unknown): LogLevel {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if ((LOG_LEVELS as readonly string[]).includes(lower)) return lower as LogLevel
  }
  return 'info'
}

function positiveInt(fallback: number, ...candidates: (number | undefined)[]): number {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 1) {
      return Math.floor(candidate)
    }
  }
  return fallback
}

function envPositiveInt(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}
