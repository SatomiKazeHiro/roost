import { apiUrl } from './api'

/**
 * 浏览器端排障日志：把前端自己撞上的错误 / 警告送进本地服务端的 `logs/app.log`。
 *
 * ## 为什么前端也要往服务端日志里写
 *
 * 前面几批的排障线索都落在服务端与壳的日志里（`logs/app.log` 的结构化事件、
 * `logs/git-nest.log` 的壳与服务输出）。但**界面崩掉、接口 5xx、关窗失败**这些事
 * 发生在浏览器里：它们原来只 `console.error` 在 webview 控制台里，用户看不到、
 * 开发者也拿不到。等用户说「刚才点了没反应」时，服务端日志里什么都没有。
 * 所以前端也留一份：出错时把上下文（事件名、消息、栈、接口路径）发回本地服务端，
 * 由服务端统一写盘、统一轮转，导出诊断包时一起带上。
 *
 * ## 几条硬规矩（每一条都对应一种会反噬的坏法）
 *
 * 1. **上报是尽力而为，绝不能反过来弄坏业务**：`clientLog()` 永不抛、永不同步等网络；
 *    发送失败静默丢弃，**不重试**——服务端一挂，重试只会把错误路径变成请求风暴。
 * 2. **短延迟合并**：错误常常成串来（一次渲染崩带出十几个子组件异常）。立刻发请求
 *    等于把一次故障放大成一次小流量；攒 1 秒或满 10 条再发，把一个脉冲合并成一批。
 *    注意服务端契约是**单条** POST，所以这里「批量」是把多条请求攒在同一时刻发，
 *    而不是把请求体改成数组（那样会直接 422）。
 * 3. **去重 + 限流**：同一 `event + message` 5 秒内只报一次（错误循环触发时日志会被
 *    同一句话刷满）；整体最多 100 条/分钟，超出的丢弃并计数（见 `getClientLogStats`），
 *    避免死循环 / 递归把服务端写爆。
 * 4. **不递归**：发送走裸 `fetch`，不经过 `api.request`；`api.request` 对 `/client-log`
 *    自身也不上报。这样上报失败不会触发新的 `api.network` 错误。
 * 5. **不记录凭据**：URL 里的 userinfo、查询串里的 token / password 等参数、Bearer
 *    凭据会被替换成 `***`；`detail` 里键名像密码 / token 的字段整项脱敏。诊断包会被
 *    发给别人，日志里不该先带出秘密。
 * 6. **不产生新的裸 `/api` 拼接**：地址仍由 `api.ts` 的 `apiUrl()` 收口（`apiUrl.guard.test.ts`
 *    会扫源码）。`apiUrl` 住在 `api.ts`，所以本文件静态依赖它；反过来 `api.ts` 只用
 *    **动态** `import('./clientLog')` 拿上报函数（说明见 `api.ts`），不让两个模块在
 *    初始化期形成静态环。
 *
 * ## 什么时候发
 *
 * - 正常：入队后 1 秒（`CLIENT_LOG_BATCH_DELAY_MS`）或队列满 10 条（`CLIENT_LOG_BATCH_SIZE`）；
 * - 页面隐藏 / 离开：`installGlobalErrorLogging()` 里挂了 `visibilitychange` 与
 *   `pagehide`，把还没到点的队列立刻发出去；请求都带 `keepalive`，页面卸载后仍会送达。
 *
 * ## 全局异常
 *
 * `installGlobalErrorLogging()` 还要挂 `window` 的 `error` / `unhandledrejection`：
 * 没被 ErrorBoundary 或 Promise 链接住的异常，只有这里能看到。`main.tsx` 启动时调一次。
 */

export type ClientLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** 一条真正发给服务端的 payload（字段与服务端契约一致）。 */
export interface ClientLogPayload {
  level: ClientLogLevel
  event: string
  message: string
  detail?: unknown
  at: string
  url?: string
}

/** 上报统计。给测试断言「超出丢弃并计数」，也方便排查上报自身是不是被限流了。 */
export interface ClientLogStats {
  /** 还在本地队列里、尚未发出的条数 */
  queued: number
  /** 已成功发送（HTTP 2xx）的条数 */
  sent: number
  /** 发送失败（网络错 / 非 2xx）的条数；失败不重试 */
  failed: number
  /** 超过每分钟上限被丢弃的条数 */
  droppedByRate: number
  /** 5 秒内重复（同 event + message）被丢弃的条数 */
  droppedByDedupe: number
  /** event 为空 / 非字符串等非法输入被丢弃的条数 */
  droppedInvalid: number
}

/** 短延迟：1 秒内的错误合成一批发，别让一次故障变成一串即时请求。 */
export const CLIENT_LOG_BATCH_DELAY_MS = 1000
/** 队列满 10 条立刻发：错误风暴时不必等满 1 秒。 */
export const CLIENT_LOG_BATCH_SIZE = 10
/** 同一 `event + message` 的去重窗口。 */
export const CLIENT_LOG_DEDUPE_MS = 5000
/** 每分钟最多真正上报多少条。 */
export const CLIENT_LOG_RATE_LIMIT = 100
/** 限流窗口长度。 */
export const CLIENT_LOG_RATE_WINDOW_MS = 60_000

/** 服务端对 `event` / `message` 的长度上限（见 task 契约）；本地先裁，避免白发一条 422。 */
const EVENT_MAX = 80
const MESSAGE_MAX = 2000
/** detail 里单个字符串最多保留多少字符、整段 JSON 最多多少字符。 */
const TEXT_MAX = 4000
const DETAIL_JSON_MAX = 8000
/** detail 的递归深度、数组 / 对象键数上限：诊断信息够用即可，别把日志撑爆。 */
const MAX_DEPTH = 4
const MAX_KEYS = 50
/** 日志目录下的收口路径（拼上 `apiUrl` 的 `/api` 前缀才是完整地址）。 */
const CLIENT_LOG_PATH = '/client-log'

/**
 * 凭据类字段名：键名命中就整项脱敏。
 *
 * 宁可比需要的宽一点：`author` 这种误伤只影响一条 detail 的可读性，而漏掉一个
 * `access_token` 是实打实的泄漏。值里出现 `Bearer …` 也会被 `redactText` 拦下。
 */
const SENSITIVE_KEY =
  /pass(?:word|wd)?|pwd|secret|token|api[-_]?key|auth(?:orization)?|cookie|session|credential/i

/** `https://user:pass@host` → `https://***@host`；只动 authority，不碰路径与查询串。 */
const URL_USERINFO = /(https?:\/\/)[^/\s@?#]+@/gi
/** 查询串 / hash 里的常见凭据参数值。 */
const SENSITIVE_QUERY =
  /([?&#](?:access[_-]?token|refresh[_-]?token|token|password|passwd|pwd|secret|api[_-]?key|key|auth|authorization|session|sig|signature)=)[^&#\s]*/gi
/** 文本里出现的 Bearer 凭据。 */
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi

const queue: ClientLogPayload[] = []
/** event + message → 最近一次被接受的时刻；5 秒内再来同一条就丢弃。 */
const recentKeys = new Map<string, number>()
/** 最近被接受的入队时刻；滑动窗口计数，最多 100 条/60 秒。 */
const acceptedAt: number[] = []
const counters = {
  sent: 0,
  failed: 0,
  droppedByRate: 0,
  droppedByDedupe: 0,
  droppedInvalid: 0,
}

let timer: ReturnType<typeof setTimeout> | null = null
/** 当前 / 最近一批发送的 promise；`flushClientLogs()` 等它，保证测试与卸载路径可等待。 */
let inFlight: Promise<void> = Promise.resolve()
/**
 * 上一批是否已经发完。**页面卸载时的 flush 必须同步发起请求**（fetch 在事件回调里
 * 直接调用，keepalive 才可靠），所以没有在途批次时 `flushClientLogs()` 同步开火；
 * 有在途批次时才排到它后面，避免同一时刻叠出一堆并发。
 */
let idle = true
/** 每次开新批次递增：迟到的旧批次收尾不能把新批次的 idle 改回 true。 */
let flushGeneration = 0

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function safeString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message || value.name
  try {
    return String(value)
  } catch {
    return '[无法转成字符串]'
  }
}

/** 对自由文本做凭据脱敏。日志 / 诊断包会被交出去，这一步在入队前完成。 */
function redactText(text: string): string {
  return text
    .replace(URL_USERINFO, '$1***@')
    .replace(BEARER, 'Bearer ***')
    .replace(SENSITIVE_QUERY, '$1***')
}

function stackOf(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  try {
    const stack = (value as { stack?: unknown }).stack
    return typeof stack === 'string' && stack ? stack : null
  } catch {
    return null
  }
}

/** 从 Error / 字符串 / 带 message 的对象里取一句人读的消息；取不到就返回空串。 */
function errorMessage(reason: unknown): string {
  if (reason === null || reason === undefined) return ''
  if (reason instanceof Error) return reason.message || reason.name
  if (typeof reason === 'string') return reason
  if (typeof reason === 'object') {
    try {
      const message = (reason as { message?: unknown }).message
      if (typeof message === 'string') return message
    } catch {
      return ''
    }
  }
  return safeString(reason)
}

function normalizeLevel(level: unknown): ClientLogLevel {
  return level === 'debug' || level === 'info' || level === 'warn' || level === 'error'
    ? level
    : 'error'
}

function normalizeEvent(event: unknown): string {
  if (typeof event !== 'string') return ''
  const cleaned = truncate(redactText(event.trim()), EVENT_MAX)
  return cleaned
}

function currentUrl(): string | undefined {
  try {
    if (typeof window === 'undefined') return undefined
    const href = window.location?.href
    if (typeof href !== 'string' || href === '') return undefined
    return truncate(redactText(href), MESSAGE_MAX)
  } catch {
    return undefined
  }
}

/**
 * 把一个 detail 值变成「一定能 JSON.stringify」且已脱敏的结构。
 *
 * 失败降级分两层：单个属性读不出来标成「读取失败」，整段读不懂（Proxy 的
 * `ownKeys` 抛错、对象没有原型等）由 `safeDetail` 退化成字符串。**绝不把原始
 * 对象直接交给 `JSON.stringify`**——它一抛错，异常就会从错误上报路径里冒出来。
 */
function sanitizeDetailValue(
  value: unknown,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value

  const kind = typeof value
  if (kind === 'string') return truncate(redactText(value as string), TEXT_MAX)
  if (kind === 'number') return Number.isFinite(value as number) ? value : String(value)
  if (kind === 'boolean') return value
  if (kind === 'bigint') return String(value)
  if (kind === 'function') return '[Function]'
  if (kind === 'symbol') return String(value)

  const object = value as object
  if (depth >= MAX_DEPTH) return '[嵌套过深]'
  if (object instanceof Date) {
    try {
      return object.toISOString()
    } catch {
      return 'Invalid Date'
    }
  }
  if (ancestors.has(object)) return '[循环引用]'

  ancestors.add(object)
  try {
    if (object instanceof Error) {
      const out: Record<string, unknown> = {
        name: redactText(safeString(object.name)),
        message: truncate(redactText(safeString(object.message)), TEXT_MAX),
      }
      const stack = stackOf(object)
      if (stack) out['stack'] = truncate(redactText(stack), TEXT_MAX)
      if (object.cause !== undefined) {
        out['cause'] = sanitizeDetailValue(object.cause, depth + 1, ancestors)
      }
      return out
    }

    if (Array.isArray(object)) {
      const items = object
        .slice(0, MAX_KEYS)
        .map((item) => sanitizeDetailValue(item, depth + 1, ancestors))
      if (object.length > MAX_KEYS) items.push(`…还有 ${object.length - MAX_KEYS} 项`)
      return items
    }

    if (object instanceof Map) {
      const out: Record<string, unknown> = {}
      let count = 0
      for (const [rawKey, rawValue] of object) {
        if (count >= MAX_KEYS) {
          out['…'] = `还有 ${object.size - MAX_KEYS} 项`
          break
        }
        const key = redactText(safeString(rawKey))
        out[SENSITIVE_KEY.test(key) ? '[已脱敏]' : truncate(key, 100)] = sanitizeDetailValue(
          rawValue,
          depth + 1,
          ancestors,
        )
        count += 1
      }
      return out
    }

    if (object instanceof Set) {
      const items = Array.from(object)
      const out = items
        .slice(0, MAX_KEYS)
        .map((item) => sanitizeDetailValue(item, depth + 1, ancestors))
      if (items.length > MAX_KEYS) out.push(`…还有 ${items.length - MAX_KEYS} 项`)
      return out
    }

    if (object instanceof ArrayBuffer) return `[ArrayBuffer ${object.byteLength} 字节]`
    if (ArrayBuffer.isView(object)) return `[二进制视图 ${object.byteLength} 字节]`

    // 普通对象：逐键读取。单独 try 每个属性，某个 getter 炸了不能连累其余字段。
    const keys = Object.keys(object)
    const out: Record<string, unknown> = {}
    for (const key of keys.slice(0, MAX_KEYS)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = '[已脱敏]'
        continue
      }
      let child: unknown
      try {
        child = (object as Record<string, unknown>)[key]
      } catch {
        child = '[读取失败]'
      }
      out[truncate(redactText(key), 100)] = sanitizeDetailValue(child, depth + 1, ancestors)
    }
    if (keys.length > MAX_KEYS) out['…'] = `还有 ${keys.length - MAX_KEYS} 项`
    return out
  } finally {
    ancestors.delete(object)
  }
}

function fallbackDetailText(detail: unknown): string {
  try {
    return truncate(redactText(safeString(detail)), TEXT_MAX)
  } catch {
    return '[detail 无法序列化]'
  }
}

/** detail 的对外安全形态；undefined = 请求里不带 detail 字段。 */
function safeDetail(detail: unknown): unknown {
  if (detail === undefined) return undefined
  try {
    const safe = sanitizeDetailValue(detail, 0, new WeakSet<object>())
    if (safe === undefined) return undefined
    const text = JSON.stringify(safe)
    if (text === undefined) return fallbackDetailText(detail)
    if (text.length > DETAIL_JSON_MAX) {
      return { truncated: true, preview: text.slice(0, DETAIL_JSON_MAX) }
    }
    return safe
  } catch {
    return fallbackDetailText(detail)
  }
}

function pruneRecent(now: number): void {
  for (const [key, seenAt] of recentKeys) {
    if (now - seenAt >= CLIENT_LOG_DEDUPE_MS) recentKeys.delete(key)
  }
}

function pruneAccepted(now: number): void {
  while (acceptedAt.length > 0) {
    const oldest = acceptedAt[0]
    if (oldest === undefined || now - oldest < CLIENT_LOG_RATE_WINDOW_MS) break
    acceptedAt.shift()
  }
}

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}

function scheduleFlush(): void {
  if (timer !== null) return
  timer = setTimeout(() => {
    timer = null
    void flushClientLogs()
  }, CLIENT_LOG_BATCH_DELAY_MS)
}

function trackFlush(run: Promise<void>): Promise<void> {
  const generation = ++flushGeneration
  idle = false
  const tracked = run
    .catch(() => {
      // 发送路径里每一步都有自己的 catch；这里只兜住意外的 rejection，保证 flush 永不 reject
    })
    .finally(() => {
      if (generation === flushGeneration) idle = true
    })
  inFlight = tracked
  return tracked
}

/**
 * 发一条。`fetch` 在第一个 `await` 之前同步调用，所以 `sendBatch` 能同步把一整批
 * 请求发出去（页面卸载时这很关键）；失败只计数，不重试、不上报。
 */
async function sendOne(endpoint: string, payload: ClientLogPayload): Promise<void> {
  let body: string
  try {
    body = JSON.stringify(payload)
  } catch {
    // sanitizeDetail 之后理论上不会走到这里；真走到就退化成纯字符串，绝不往外抛
    try {
      body = JSON.stringify({ ...payload, detail: fallbackDetailText(payload.detail) })
    } catch {
      counters.failed += 1
      return
    }
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: true,
    })
    if (res.ok) counters.sent += 1
    else counters.failed += 1
  } catch {
    // 服务端没起来 / 请求被中止：静默丢弃；重试或再上报都会变成递归风暴
    counters.failed += 1
  }
}

function sendBatch(batch: ClientLogPayload[]): Promise<void> {
  let endpoint: string
  try {
    endpoint = apiUrl(CLIENT_LOG_PATH)
  } catch {
    counters.failed += batch.length
    return Promise.resolve()
  }
  // 同批请求并发发起（不是逐条 await）：卸载时每个请求都要在回调里先发出去
  return Promise.all(batch.map((payload) => sendOne(endpoint, payload))).then(
    () => undefined,
    () => undefined,
  )
}

/**
 * 立刻把当前队列发出去，并等它发完。定时器、`pagehide`、`visibilitychange` 与测试
 * 都走这一个入口。
 *
 * 没有在途批次时会**同步**调用 `fetch`（`sendBatch` → `sendOne` 在第一个 await 前
 * 就把请求发出）；有在途批次时排到它后面，结果仍是一个可 await 的 promise。
 */
export function flushClientLogs(): Promise<void> {
  clearTimer()
  if (queue.length === 0) return inFlight
  const batch = queue.splice(0, queue.length)
  if (idle) return trackFlush(sendBatch(batch))
  return trackFlush(inFlight.then(() => sendBatch(batch)))
}

/**
 * 记录一条前端日志。**永不抛**，可以在任何 catch / `componentDidCatch` 里放心调用。
 *
 * 处理顺序刻意是：规范化 → 去重 → 限流 → 生成 payload → 入队。被去重 / 限流丢掉的
 * 条目不占队列、不算进限流窗口，也不会让 detail 的序列化白做。
 *
 * @param level 日志级别；非法值按 `error` 处理（宁可重一点，也别把它当 debug 丢掉）
 * @param event 事件名（1..80 字，如 `api.network`、`render.error`）
 * @param message 人读消息（0..2000 字）；超长截断
 * @param detail 结构化上下文；会脱敏、限深限宽，序列化失败退化成字符串
 */
export function clientLog(
  level: ClientLogLevel,
  event: string,
  message: string,
  detail?: unknown,
): void {
  try {
    const cleanEvent = normalizeEvent(event)
    if (!cleanEvent) {
      counters.droppedInvalid += 1
      return
    }
    const cleanMessage = truncate(
      redactText(typeof message === 'string' ? message : safeString(message)),
      MESSAGE_MAX,
    )
    const now = Date.now()

    pruneRecent(now)
    const key = `${cleanEvent}\u0000${cleanMessage}`
    const lastSeen = recentKeys.get(key)
    if (lastSeen !== undefined && now - lastSeen < CLIENT_LOG_DEDUPE_MS) {
      counters.droppedByDedupe += 1
      return
    }

    pruneAccepted(now)
    if (acceptedAt.length >= CLIENT_LOG_RATE_LIMIT) {
      counters.droppedByRate += 1
      return
    }

    const payload: ClientLogPayload = {
      level: normalizeLevel(level),
      event: cleanEvent,
      message: cleanMessage,
      at: new Date(now).toISOString(),
    }
    const safe = safeDetail(detail)
    if (safe !== undefined) payload.detail = safe
    const url = currentUrl()
    if (url) payload.url = url

    recentKeys.set(key, now)
    acceptedAt.push(now)
    queue.push(payload)
    if (queue.length >= CLIENT_LOG_BATCH_SIZE) void flushClientLogs()
    else scheduleFlush()
  } catch {
    // 上报是旁路：连规范化 / 入队失败都不能影响调用方原本的错误处理
  }
}

/** 当前队列与计数快照。 */
export function getClientLogStats(): ClientLogStats {
  return { queued: queue.length, ...counters }
}

/**
 * 清空本模块的全部状态。**只给测试与热更新用**：正式路径不需要重置（日志队列是
 * 进程级的）。在途请求没法取消，所以测试里先 `await flushClientLogs()` 再重置，
 * 避免上一轮的结果落到下一轮。
 */
export function resetClientLog(): void {
  clearTimer()
  queue.length = 0
  recentKeys.clear()
  acceptedAt.length = 0
  counters.sent = 0
  counters.failed = 0
  counters.droppedByRate = 0
  counters.droppedByDedupe = 0
  counters.droppedInvalid = 0
  flushGeneration += 1
  idle = true
  inFlight = Promise.resolve()
}

let globalUninstall: (() => void) | null = null
/** 全局错误兜底自身重入时不再上报，避免「上报抛错 → 触发 window.error → 再上报」。 */
let handlingGlobalError = false

/**
 * 挂全局异常监听：`window` 的 `error` 与 `unhandledrejection`，外加页面隐藏 / 离开时
 * 的队列刷新。**幂等**：重复调用不会挂第二套监听，返回同一个卸载函数。`main.tsx` 调一次。
 *
 * 只记录、不 `preventDefault()`：这里不是错误处理策略，不能把异常吞成「没发生」。
 * 监听器内部全部包在 try/catch 里——兜底自己抛错会递归触发 `window.error`。
 */
export function installGlobalErrorLogging(): () => void {
  if (typeof window === 'undefined') return () => {}
  if (globalUninstall) return globalUninstall

  const onError = (event: ErrorEvent): void => {
    if (handlingGlobalError) return
    handlingGlobalError = true
    try {
      const error: unknown = event.error
      const message =
        errorMessage(error) ||
        (typeof event.message === 'string' ? event.message : '') ||
        '脚本运行出错'
      clientLog('error', 'window.error', message, { stack: stackOf(error) })
    } catch {
      // 吞掉：否则会递归触发 window.error
    } finally {
      handlingGlobalError = false
    }
  }

  const onRejection = (event: PromiseRejectionEvent): void => {
    if (handlingGlobalError) return
    handlingGlobalError = true
    try {
      const reason: unknown = event.reason
      clientLog(
        'error',
        'window.unhandledrejection',
        errorMessage(reason) || '未处理的 Promise 拒绝',
        { stack: stackOf(reason) },
      )
    } catch {
      // 同上：上报失败不能变成新的未处理拒绝
    } finally {
      handlingGlobalError = false
    }
  }

  const onPageHide = (): void => {
    void flushClientLogs()
  }

  const onVisibilityChange = (): void => {
    try {
      if (document.visibilityState === 'hidden') void flushClientLogs()
    } catch {
      // 读不到 visibilityState 就不刷；下一次 pagehide 还会再试
    }
  }

  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
  window.addEventListener('pagehide', onPageHide)
  document.addEventListener('visibilitychange', onVisibilityChange)

  const uninstall = (): void => {
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
    window.removeEventListener('pagehide', onPageHide)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    if (globalUninstall === uninstall) globalUninstall = null
  }
  globalUninstall = uninstall
  return uninstall
}
