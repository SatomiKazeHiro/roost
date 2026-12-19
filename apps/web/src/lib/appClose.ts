import { desktopWindow, type DesktopWindow } from './platform'
import { clientLog } from './clientLog'

/**
 * 「关窗」这个动作的**唯一入口**。标题栏的关闭按钮与原生关窗事件（Alt+F4）都走这里，
 * 于是「有任务先确认、确认后优雅停服」只有一条流程，不会出现两条路各做各的。
 *
 * 为什么要有 `allowClose`：
 *
 * Tauri v2 的 `onCloseRequested` 在回调**没有** `preventDefault()` 时会自己
 * `destroy()` 窗口。流程是：
 *
 *   原生关窗 → 守卫先 preventDefault → 守卫同意 → 这里调 `win.close()`
 *            → Tauri 再发一次 close-requested → 守卫看到已放行、不再拦截
 *            → Tauri 自己 destroy 窗口。
 *
 * 若没有这个标志，第二次事件又会 preventDefault 并再次调 `requestAppClose()`，
 * 而 `win.close()` 再发事件……就是死循环，窗口永远关不掉。
 *
 * 几条硬规矩（都对应「不能把用户困在窗口里」）：
 *
 * - **守卫抛错 = 放行**：确认流程自己坏了，不能连关窗都不让；
 * - **并发/重复关窗只跑一次守卫**：连点关闭、边弹窗边按 Alt+F4 都复用同一次决定，
 *   不叠弹窗、不重复请求服务端；
 * - **守卫被注销/替换后，迟到的结果作废**：卸载或热更新后的旧流程不能绕过新守卫关窗；
 * - **关闭失败只记录、不抛**：调用方多是 `void requestAppClose()`，抛出去只会变成
 *   unhandled rejection，对用户没有任何帮助。
 */

/** 关窗守卫：返回 `true` 才允许关闭窗口。 */
export type CloseGuard = () => Promise<boolean>

let guard: CloseGuard | null = null
/** 正在跑的那一次守卫。并发/重复关窗复用它，保证只弹一次确认。 */
let inFlight: Promise<boolean> | null = null
/** 已经放行关窗：原生关窗回调据此不再 `preventDefault()`，也不再走守卫。 */
let closeAllowed = false
/** 已经真正调过一次 `close()`（防止连点/重复请求重复发关闭命令；失败则复位可重试）。 */
let closeAttempted = false

/**
 * 注册关窗守卫，返回反注册函数。整个应用只应挂一份（`CloseGuard` 组件负责）。
 *
 * 注册本身会清掉上一轮遗留的放行/进行中状态：新守卫就是新的一轮生命周期。
 * 反注册只在「当前还是自己」时生效——晚到的旧清理不能把新守卫摘掉。
 */
export function registerCloseGuard(fn: CloseGuard): () => void {
  guard = fn
  inFlight = null
  closeAllowed = false
  closeAttempted = false
  return () => {
    if (guard !== fn) return
    guard = null
    inFlight = null
    closeAllowed = false
    closeAttempted = false
  }
}

/**
 * 是否已经放行关窗。原生关窗回调靠它区分两件事：
 * - `false`：这是用户发起的关闭（Alt+F4 等）→ 先拦下、再走守卫；
 * - `true`：这是刚才守卫同意后 `win.close()` 触发的同一次关闭 → 不拦，让 Tauri 收尾。
 */
export function isCloseAllowed(): boolean {
  return closeAllowed
}

/** 调一次守卫。同步抛错与异步拒绝都折算成「允许关闭」。 */
function runGuard(fn: CloseGuard): Promise<boolean> {
  try {
    return Promise.resolve(fn()).catch(() => true)
  } catch {
    return Promise.resolve(true)
  }
}

/**
 * 真正去关窗。只发一次关闭命令：成功后重复请求直接跳过；失败则复位，下次还能重试。
 * 失败只记录、不抛——调用方多是 `void requestAppClose()`。
 */
async function dispatchClose(win: DesktopWindow | null): Promise<void> {
  if (!win || closeAttempted) return
  closeAttempted = true
  try {
    await win.close()
  } catch (cause) {
    closeAttempted = false
    // 只记录、不抛——调用方多是 `void requestAppClose()`，抛出去只会变成 unhandled rejection。
    // 同时送一条客户端日志：关不掉窗口是用户会直接撞上的故障，诊断包里要能看到原因。
    const detail = cause instanceof Error ? cause.message : String(cause)
    console.error('[appClose] 关闭窗口失败：', cause)
    clientLog('error', 'close.window_failed', `关闭窗口失败：${detail}`, { cause: detail })
  }
}

/**
 * 请求关闭应用窗口。
 *
 * @param winOverride 测试或特殊场景下指定窗口；不传就用 `desktopWindow()`（浏览器里为
 *   `null`，此时是安静的 no-op）。**不直接碰 `__TAURI__`**——平台差异只归 `platform.ts`。
 */
export async function requestAppClose(winOverride?: DesktopWindow | null): Promise<void> {
  const win = winOverride === undefined ? desktopWindow() : winOverride
  const activeGuard = guard

  // 没有守卫（例如守卫组件还没挂载/已被卸载）或已经放行：直接关。
  // 放行后的再次点击不会重跑守卫；close 已经发过就跳过（除非上一次失败，可重试）。
  if (closeAllowed || !activeGuard) {
    await dispatchClose(win)
    return
  }

  let running = inFlight
  if (!running) {
    running = runGuard(activeGuard)
    inFlight = running
  }
  const allow = await running

  // 守卫运行期间被注销/替换：这次结果作废。否则旧流程可能绕过新守卫直接把窗口关了。
  if (guard !== activeGuard) return

  if (!allow) {
    // 用户选择「不关了」：清掉进行中的记录，下一次关窗重新询问。
    if (inFlight === running) inFlight = null
    return
  }

  if (inFlight === running) inFlight = null
  if (closeAllowed) return // 并发调用里只有第一个真的去 close
  closeAllowed = true
  await dispatchClose(win)
}
