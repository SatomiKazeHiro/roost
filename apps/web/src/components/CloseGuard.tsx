import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Power } from 'lucide-react'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { api } from '@/lib/api'
import { isCloseAllowed, registerCloseGuard, requestAppClose } from '@/lib/appClose'
import { clientLog } from '@/lib/clientLog'
import { onWindowCloseRequested } from '@/lib/platform'

/**
 * 关窗保护：**有任务先确认，确认后取消任务并让服务端优雅停服，再关窗**；
 * 没有任务就直接优雅停服再关窗。
 *
 * 两条入口汇到同一条流程：
 * - 自绘标题栏的关闭按钮 → `TitleBar` 调 `requestAppClose()`；
 * - 原生关窗（Alt+F4 / 任务栏右键 / 系统菜单）→ 这里用 `onWindowCloseRequested`
 *   先 `preventDefault()` 拦下，再调同一个 `requestAppClose()`。
 *
 * 对应的产品约定：`docs/DESIGN.md` §13.4、`docs/REVIEW.md` §1。
 * 这一层只管「关窗时怎么办」；窗口控件的判定在 `lib/platform.ts`，守卫去重与放行在
 * `lib/appClose.ts`。
 *
 * ## 为什么流程里每个「失败」都通向「放行关窗」
 *
 * 用户点关闭/按 Alt+F4 的诉求是**离开**。读不到活动、确认框坏了、关停请求失败、服务
 * 迟迟不停……任何一条都不该把用户困在窗口里。所以：
 *
 * - `/api/activity` 读不到（服务已停 / 网络错 / 老服务没这个接口）→ 直接允许关闭；
 * - `/api/shutdown` 请求失败 → 不假装服务端已优雅收尾，也不干等，直接允许关闭
 *   （Rust 的 `RunEvent::ExitRequested` 仍会 terminate sidecar 兜底）；
 * - 等 `/api/health` 停：上限约 4s（无任务）/ 约 10s（有任务），超时也放行；
 * - 守卫本身抛错 → `appClose` 折算为允许关闭。
 *
 * ## 为什么等健康检查失败后还要 `STOP_SETTLE_MS`
 *
 * 服务端关停顺序是：等任务归零 → `db.close()` → `app.close()` → `process.exit(0)`
 * （见 `apps/server/src/lib/lifecycle.ts`）。DB 收尾一定早于 HTTP 断开（也就是早于
 * 健康检查失败），理论上一看到 health 失败就可以关窗；`STOP_SETTLE_MS` 留着是为了
 * 让 sidecar 进程真正退干净（`process.exit` 与 TCP 关闭之间还有几毫秒），避免
 * Tauri 的 `child.kill()` 在 DB 收尾前抢跑。它不改变上限：到点也照关（Rust 兜底）。
 */

/** 无活动任务：请求优雅停服后最多等这么久。正常几百毫秒内就停了。 */
export const IDLE_WAIT_MS = 4000
/**
 * 有活动任务：服务端要先取消任务、等活动归零（自身上限约 8s）再收尾，
 * 客户端比它多留一点余量，最多等约 10s。
 */
export const BUSY_WAIT_MS = 10_000
/** 健康检查轮询间隔。 */
export const POLL_INTERVAL_MS = 150
/**
 * 健康检查失败后的收尾宽限（见文件头）。实测几毫秒就够，留 200ms 抗调度抖动；
 * 它不改变「超时也放行」的上限，只是把「已停」到「关窗」之间垫一下。
 */
export const STOP_SETTLE_MS = 200

/*
  单次请求的上限。本地服务在收尾、事件循环被占住或连接半开时，请求可能一直不返回；
  「关窗流程不能把用户困住」也包括不能被一个挂住的请求困住：
  - 读活动最多等 2s，超时按「读不到活动」→ 直接允许关闭；
  - 请求关停最多等 2s，超时按「请求失败」→ 不再等健康检查，直接允许关闭；
  - 单次健康检查最多等 1s，超时按「不健康/已停」→ 垫上 STOP_SETTLE_MS 后放行。
  这些都比正常本地请求（毫秒级）宽得多，只用于兜住异常。
*/
const ACTIVITY_TIMEOUT_MS = 2000
const SHUTDOWN_REQUEST_TIMEOUT_MS = 2000
const HEALTH_TIMEOUT_MS = 1000

/** `GET /api/activity` 里的一条活动（与服务端契约一致；只用到 label/count）。 */
export interface ActiveTaskInfo {
  id: string
  kind: 'check' | 'apply' | 'auto-fetch' | 'scan' | 'confirm'
  label: string
  /** 毫秒时间戳（服务端 `lib/activity.ts` 用 `Date.now()`） */
  startedAt: number
  total?: number
  done?: number
}

/** `GET /api/activity` 的响应形状。 */
export interface ActivityResponse {
  active: ActiveTaskInfo[]
  count: number
}

interface ActivitySnapshot {
  count: number
  labels: string[]
}

interface DialogInfo {
  count: number
  labels: string[]
}

type PendingConfirmation = DialogInfo & { resolve: (allow: boolean) => void }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 给一个请求加超时上限；超时抛错（由各调用方折算成「读不到 / 失败 / 不健康」）。
 * 原 promise 晚到的结果/异常会被忽略（rejection 已挂处理，不会变成 unhandled）。
 */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}超时（${ms}ms）`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (cause: unknown) => {
        clearTimeout(timer)
        reject(cause)
      },
    )
  })
}

/**
 * 解析活动响应。读不懂就返回 `null`（按「读不到活动」处理 → 放行关闭）。
 * `count` 缺失但 `active` 是数组时按列表长度算：宁可多问一次确认，也不能因为字段
 * 缺失把正在跑的任务当成没有。
 */
function parseActivity(data: unknown): ActivitySnapshot | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as { active?: unknown; count?: unknown }
  const items = Array.isArray(record.active) ? record.active : []
  const numericCount =
    typeof record.count === 'number' && Number.isFinite(record.count) ? record.count : undefined
  const total = numericCount ?? (Array.isArray(record.active) ? items.length : undefined)
  if (total === undefined) return null

  const labels: string[] = []
  for (const item of items) {
    const label = (item as { label?: unknown } | null)?.label
    if (typeof label !== 'string') continue
    const trimmed = label.trim()
    if (trimmed && !labels.includes(trimmed)) labels.push(trimmed)
  }
  return { count: Math.max(0, total), labels }
}

/** 读活动任务。任何失败都返回 `null`：读不到 ≠ 没有任务，但本次关窗必须能放行。 */
async function readActivity(): Promise<ActivitySnapshot | null> {
  try {
    const data = await withTimeout(
      api.get<unknown>('/activity'),
      ACTIVITY_TIMEOUT_MS,
      '读取活动任务',
    )
    return parseActivity(data)
  } catch {
    return null
  }
}

/**
 * 只有明确的 `{ ok: true }` 才算服务还活着；连不上、非 2xx、ok:false、超时都算「不健康」。
 * `budgetMs` 让单次健康检查不超过剩余等待预算：到点就按「超时说明服务已停」放行。
 */
async function serviceHealthy(budgetMs: number = HEALTH_TIMEOUT_MS): Promise<boolean> {
  if (budgetMs <= 0) return false
  try {
    const health = await withTimeout(
      api.get<{ ok?: unknown }>('/health'),
      Math.min(budgetMs, HEALTH_TIMEOUT_MS),
      '健康检查',
    )
    return health?.ok === true
  } catch {
    return false
  }
}

export interface WaitForServiceStopOptions {
  /** 最多等多久；到点无论健康与否都返回 `'timeout'`（调用方照常放行关窗）。 */
  timeoutMs: number
  pollIntervalMs?: number
  /** 健康检查失败后再等多久才认为「停稳了」；测试可传 0。 */
  settleMs?: number
}

/**
 * 等停超时：控制台与客户端日志各留一条，然后照常放行。
 *
 * 超时说明服务端可能卡在收尾 / 取消任务上，是诊断包里最有价值的一条线索之一；但它
 * **不是失败**——用户点关闭的诉求是离开，不能把人困在窗口里（见文件头）。
 */
function reportStopTimeout(timeoutMs: number): void {
  const message = `等待服务停止超时（${timeoutMs}ms），仍继续关闭窗口`
  console.warn(`[CloseGuard] ${message}`)
  clientLog('warn', 'close.wait_timeout', message, { timeoutMs })
}

/**
 * 轮询健康检查，等服务端停下来。返回 `'stopped'` 或 `'timeout'`——**两者都允许关窗**，
 * 区别只在于 timeout 时要不要打一条超时日志（控制台 + 客户端上报）。
 */
export async function waitForServiceStop({
  timeoutMs,
  pollIntervalMs = POLL_INTERVAL_MS,
  settleMs = STOP_SETTLE_MS,
}: WaitForServiceStopOptions): Promise<'stopped' | 'timeout'> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      reportStopTimeout(timeoutMs)
      return 'timeout'
    }
    // 先等一个间隔再查：POST /shutdown 是 202 立即返回的，服务端此刻多半还健康；
    // 立刻查只会把「刚开始收尾」误判成「已停」。
    await sleep(Math.min(pollIntervalMs, remaining))
    const left = deadline - Date.now()
    // 到点了就不再发新的健康检查：宁可走「超时放行」，也不把等待上限拖过去。
    if (left <= 0) {
      reportStopTimeout(timeoutMs)
      return 'timeout'
    }
    if (await serviceHealthy(left)) continue
    // 健康检查失败 = HTTP 监听已关/正在关；再垫一小段让 DB 收尾完（见文件头）。
    if (settleMs > 0) await sleep(settleMs)
    return 'stopped'
  }
}

/** 请求服务端优雅关停。返回 `false` 表示请求没被接受（已打日志，不抛）。 */
async function requestShutdown(cancelTasks: boolean): Promise<boolean> {
  try {
    await withTimeout(
      api.post('/shutdown', { cancelTasks }),
      SHUTDOWN_REQUEST_TIMEOUT_MS,
      '请求服务端关停',
    )
    return true
  } catch (cause) {
    /*
      不能假装服务端已经进入优雅关闭：这里返回 false，调用方立刻放行关窗、不再等健康检查。
      服务不可达（或老服务没有这个接口）时，Rust 的 ExitRequested 会 kill sidecar 兜底。
    */
    const detail = cause instanceof Error ? cause.message : String(cause)
    const message = `请求服务端关停失败（cancelTasks=${String(cancelTasks)}），直接关闭窗口：${detail}`
    console.warn(`[CloseGuard] ${message}`, cause)
    // 服务端关停失败但窗口仍会关闭：这条必须进日志，否则用户只看到窗口一闪而过
    clientLog('error', 'close.shutdown_failed', message, { cancelTasks, cause: detail })
    return false
  }
}

async function shutdownAndWait(cancelTasks: boolean, timeoutMs: number): Promise<void> {
  if (!(await requestShutdown(cancelTasks))) return
  // 超时也放行：不能把用户困在窗口里；Rust 退出时仍会终止 sidecar。
  // 超时日志与客户端上报由 waitForServiceStop 负责（它才是判断 timeout 的地方）。
  await waitForServiceStop({ timeoutMs })
}

export function CloseGuard() {
  const [dialog, setDialog] = useState<DialogInfo | null>(null)
  const [confirming, setConfirming] = useState(false)
  const pendingRef = useRef<PendingConfirmation | null>(null)
  const confirmingRef = useRef(false)
  const mountedRef = useRef(false)

  /** 收掉确认框（不结清 promise）。 */
  const closeDialog = useCallback(() => {
    pendingRef.current = null
    confirmingRef.current = false
    setDialog(null)
    setConfirming(false)
  }, [])

  /** 收掉确认框并以 `allow` 结清守卫的 promise（卸载时用 `false`，避免悬着）。 */
  const settlePending = useCallback(
    (allow: boolean) => {
      const pending = pendingRef.current
      closeDialog()
      pending?.resolve(allow)
    },
    [closeDialog],
  )

  /**
   * 守卫本体：读活动 → 无任务直接优雅停服；有任务弹一次确认 → 确认后取消任务并等停。
   * 只读写 ref 与稳定的 setState，所以可以在整个挂载期保持同一个引用。
   */
  const runGuard = useCallback(async (): Promise<boolean> => {
    const activity = await readActivity()
    // 组件已经卸载（真正的卸载 / 热更新）：这次流程作废，别再去请求关停或关窗。
    if (!mountedRef.current) return false
    // 读不到活动（服务已停 / 网络错 / 老服务没这个接口）：不阻塞，直接允许关闭。
    if (!activity) return true

    if (activity.count <= 0) {
      await shutdownAndWait(false, IDLE_WAIT_MS)
      return mountedRef.current
    }

    // 有活动任务：只弹这一次，等用户决定。重复关窗请求由 appClose 复用同一个 promise。
    const allow = await new Promise<boolean>((resolve) => {
      pendingRef.current = { count: activity.count, labels: activity.labels, resolve }
      setDialog({ count: activity.count, labels: activity.labels })
    })
    if (!allow) {
      closeDialog()
      return false
    }

    // 用户确认：确认框保持打开并转成 loading，等服务端取消任务、停干净后再关窗。
    confirmingRef.current = true
    setConfirming(true)
    try {
      await shutdownAndWait(true, BUSY_WAIT_MS)
    } finally {
      closeDialog()
    }
    // 组件已卸载（真正的卸载 / 热更新）：这次流程不再属于它，别在卸载后再去关窗。
    return mountedRef.current
  }, [closeDialog])

  useEffect(() => {
    mountedRef.current = true
    const unregister: () => void = registerCloseGuard(runGuard)

    let disposed = false
    let unlisten: (() => void) | null = null

    /*
      原生关窗（Alt+F4 / 任务栏关闭 / 系统菜单）：
      - 已放行（`isCloseAllowed()`）：这是 requestAppClose 里 win.close() 触发的同一次
        关闭，不拦截；Tauri 的 onCloseRequested 会在回调返回后自己 destroy 窗口。
      - 未放行：先同步 preventDefault 拦下，再走与标题栏关闭按钮完全相同的流程。
    */
    void onWindowCloseRequested((event) => {
      if (isCloseAllowed()) return
      event.preventDefault()
      void requestAppClose()
    }).then((off) => {
      if (disposed) {
        // 订阅回来时组件已经清理（StrictMode 的二次挂载会走到这里）：立刻反订阅
        off?.()
        return
      }
      unlisten = off
    })

    return () => {
      disposed = true
      mountedRef.current = false
      unlisten?.()
      unlisten = null
      unregister()
      // 卸载时还挂着确认框：以「不关」结清，别让 appClose 里的 promise 永远悬着
      settlePending(false)
    }
  }, [runGuard, settlePending])

  // 取消：只结清守卫 promise（guard 会关掉确认框），不请求关停、任务继续。
  // 已点「仍要关闭」后进入关停等待：此时忽略取消 / Escape / 点遮罩，等它关完。
  function handleCancel() {
    if (confirmingRef.current) return
    pendingRef.current?.resolve(false)
  }

  // 确认：先立起 confirming（防连点），再让 guard 继续走「取消任务 + 等停 + 关窗」。
  function handleConfirm() {
    if (confirmingRef.current) return
    const pending = pendingRef.current
    if (!pending) return
    confirmingRef.current = true
    setConfirming(true)
    pending.resolve(true)
  }

  if (!dialog) return null

  const labelsText = dialog.labels.length > 0 ? `（${dialog.labels.join('、')}）` : ''
  const description =
    `还有 ${dialog.count} 个任务在运行${labelsText}。` +
    '现在关闭会取消排队和未完成的任务，正在运行的任务会先收尾当前操作再退出；' +
    '确认后不会留下半完成的工作区更新。'

  /*
    确认框 portal 到 `document.body`：App 里其它全局弹窗（设置 / 任务中心 / 扫描…）都挂在
    `AppShell` 之后、同一个 z-50 层。若用户正开着某个弹窗时按 Alt+F4，直接渲染在外壳里的
    确认框会排在它们**下面**被遮住（甚至焦点在看不见的层里）。挂到 body 末尾保证它永远
    在最上面，也和「关窗是当前最高优先级的决定」一致。
  */
  return createPortal(
    <ConfirmDialog
      title="还有任务在运行"
      icon={<AlertTriangle size={16} aria-hidden />}
      description={description}
      confirmText={confirming ? '正在关闭…' : '仍要关闭'}
      cancelText="取消"
      confirmIcon={<Power size={14} aria-hidden />}
      /* 关闭会取消正在跑的任务：是「会动数据」的动作，涂危险色、拦一道 */
      danger
      loading={confirming}
      onConfirm={handleConfirm}
      onClose={handleCancel}
    >
      <p className="mt-2 text-[12px] text-ink-3">
        已完成的结果会保留；未完成的任务不会记成成功。
      </p>
    </ConfirmDialog>,
    document.body,
  )
}
