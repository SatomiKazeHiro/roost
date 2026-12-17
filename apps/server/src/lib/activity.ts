import { randomUUID } from 'node:crypto'

/**
 * 统一活动视图。
 *
 * 「现在有哪些长动作在跑」原来散在各处：check/apply 在 `tasks.ts` 的内存任务表里，
 * auto-fetch 只有一个 inFlight Promise，scan / confirm-rewrite 干脆无从查询。
 * 关窗确认（「还有 N 个任务在运行」）与优雅关停都需要**一个**答案，所以这里收口成
 * 一张进程内注册表：
 *
 * - 运行中的 check/apply 任务由 `tasks.ts` 在 createTask / finish / failTask 时登记、注销；
 * - auto-fetch、scan、confirm-rewrite 由各自的执行入口用 `startActivity` 包裹，
 *   结束时（含异常）在 finally 里注销；
 * - `waitForIdle` 给关停流程用：等所有活动真正结束，再关 HTTP 与数据库。
 *
 * 它只是**可观测性**，不承担调度：谁在跑、怎么停，仍然由各自的模块管。
 * 这里也刻意不 import 任何业务模块——`tasks.ts` 反过来依赖这里，避免循环依赖。
 */

export type ActivityKind = 'check' | 'apply' | 'auto-fetch' | 'scan' | 'confirm'

export interface ActivityInfo {
  id: string
  kind: ActivityKind
  label: string
  startedAt: number
  /** 有明确总量的活动才带（check/apply、auto-fetch） */
  total?: number
  /** 已完成数（check/apply、auto-fetch） */
  done?: number
}

export interface ActivityRegistration {
  /** check/apply 用 task.id：活动与任务中心里那条任务必须对得上 */
  id: string
  kind: ActivityKind
  /** 给用户看的一句话（关窗确认、活动列表里显示） */
  label: string
  startedAt?: number
  total?: number
  done?: number
  /** 关停时用来「能停则停」；没有可中断实现的（scan / confirm）不传即可 */
  onCancel?: () => void
}

interface Entry {
  info: ActivityInfo
  /** 已经被要求取消（`cancelActivities` 幂等：重复标记不重复计数、不重复回调） */
  cancelRequested: boolean
  onCancel?: () => void
}

const activities = new Map<string, Entry>()

/** 关停时最多等活动归零多久（毫秒）。与 lifecycle 的默认等待上限同一个口径。 */
export const ACTIVITY_IDLE_TIMEOUT_MS = 8_000
const IDLE_POLL_MS = 50

export function registerActivity(input: ActivityRegistration): void {
  const info: ActivityInfo = {
    id: input.id,
    kind: input.kind,
    label: input.label,
    startedAt: input.startedAt ?? Date.now(),
    ...(input.total === undefined ? {} : { total: input.total }),
    ...(input.done === undefined ? {} : { done: input.done }),
  }
  activities.set(input.id, {
    info,
    cancelRequested: false,
    ...(input.onCancel ? { onCancel: input.onCancel } : {}),
  })
}

export interface ActivityHandle {
  id: string
  update(patch: ActivityUpdate): void
  finish(): void
}

export interface ActivityUpdate {
  label?: string
  total?: number
  done?: number
}

/**
 * 给「跑一次就结束」的动作用的便捷包装（auto-fetch / scan / confirm）。
 *
 * 返回句柄由调用方在 finally 里 `finish()`——正常、异常、客户端断开都必须走到，
 * 否则活动视图会永远多一条幽灵，关停时的 `waitForIdle` 只能白等到超时。
 */
export function startActivity(
  input: Omit<ActivityRegistration, 'id'> & { id?: string },
): ActivityHandle {
  const id = input.id ?? randomUUID()
  registerActivity({ ...input, id })
  return {
    id,
    update: (patch) => updateActivity(id, patch),
    finish: () => unregisterActivity(id),
  }
}

export function updateActivity(id: string, patch: ActivityUpdate): void {
  const entry = activities.get(id)
  if (!entry) return
  if (patch.label !== undefined) entry.info.label = patch.label
  if (patch.total !== undefined) entry.info.total = patch.total
  if (patch.done !== undefined) entry.info.done = patch.done
}

/** 注销活动（幂等：重复注销、或活动早已结束都不报错）。 */
export function unregisterActivity(id: string): void {
  activities.delete(id)
}

/**
 * 当前活动，按开始时间从早到晚（同一毫秒按登记顺序）。
 * 返回副本：调用方改不动内部状态。
 */
export function listActivities(): ActivityInfo[] {
  return Array.from(activities.values())
    .map((entry) => ({ ...entry.info }))
    .sort((a, b) => a.startedAt - b.startedAt)
}

/**
 * 标记取消（`kinds` 缺省 = 全部），返回本次新标记了几条。
 *
 * 只是「标记 + 通知可选回调」：scan / confirm-rewrite 底层没有可中断的 git 调用，
 * 标记后它们会把当前这一次跑完（关停流程等它们归零或超时）；auto-fetch 与
 * check/apply 由各自的 cancel 函数真正拦下排队项。重复调用幂等。
 */
export function cancelActivities(kinds?: readonly ActivityKind[]): number {
  const wanted = kinds ? new Set(kinds) : null
  let count = 0
  for (const entry of activities.values()) {
    if (wanted && !wanted.has(entry.info.kind)) continue
    if (entry.cancelRequested) continue
    entry.cancelRequested = true
    count += 1
    try {
      entry.onCancel?.()
    } catch {
      // 取消回调失败不该中断关停：标记已经置上，剩下的交给等待与超时
    }
  }
  return count
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * 等所有活动结束（运行中的 check/apply 任务、auto-fetch、scan、confirm 都算）。
 * 到 `timeoutMs` 还没归零就返回 false——关停流程据此决定「不再等，直接关」，
 * 不能因为一个卡住的 git 把用户卡在关不掉的窗口里。
 */
export async function waitForIdle(timeoutMs: number = ACTIVITY_IDLE_TIMEOUT_MS): Promise<boolean> {
  if (activities.size === 0) return true
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (activities.size > 0) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await sleep(Math.min(IDLE_POLL_MS, remaining))
  }
  return true
}

/** 仅测试用：清空注册表，避免用例之间互相串台。 */
export function resetActivitiesForTests(): void {
  activities.clear()
}
