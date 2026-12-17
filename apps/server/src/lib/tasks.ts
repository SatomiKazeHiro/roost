import { randomUUID } from 'node:crypto'
import { registerActivity, unregisterActivity, updateActivity } from './activity.ts'

/**
 * 批量任务 + 进度推送 + 取消。
 *
 * 批量检查更新可能要联网 fetch 十几个仓库，不能让 HTTP 请求一直挂着，
 * 所以：POST 启动任务拿 id，SSE 端点订阅进度。
 *
 * 事件用「缓冲数组 + 游标」而不是发布订阅：SSE 订阅端点比任务启动晚到是很常见的
 * （前端拿到 id 再开连接），缓冲能保证不丢事件，实现也简单得多。
 *
 * 取消的语义见 `requestCancel`：**排队中的立即作废，正在跑的让它跑完**。
 * 半路掐掉正在写工作区 / refs 的 git 子进程可能留下半完成状态，所以取消只拦
 * 「还没开始」的仓库；任务整体仍以 `cancelled` 收尾，不会冒充成功。
 */

export type TaskKind = 'check' | 'apply'

export type TaskStatus = 'running' | 'done' | 'failed' | 'cancelled'

export type TaskItemState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled'

export interface TaskItem {
  projectId: number
  name: string
  /** 排队中 / 进行中 / 已有结果 / 已取消（取消时还没轮到它，或收尾时仍未开始） */
  state: TaskItemState
  result?: unknown
  error?: string
}

export interface Task {
  id: string
  kind: TaskKind
  status: TaskStatus
  createdAt: number
  total: number
  done: number
  items: TaskItem[]
  events: string[]
  finishedAt?: number
  summary?: Record<string, number>
  error?: string
  /** 用户或关停流程已请求取消：排队项已标 cancelled，进行中的项会跑完 */
  cancelRequested: boolean
}

const TTL_MS = 30 * 60_000
/** 任务中心一次最多列这么多（新→旧）。更早的结束任务由 TTL 负责清掉。 */
export const TASK_LIST_LIMIT = 20
/** 运行中的任务在活动视图里的展示名（与前端任务中心的叫法一致） */
const TASK_LABELS: Record<TaskKind, string> = { check: '检查更新', apply: '更新' }
const tasks = new Map<string, Task>()

export function createTask(kind: TaskKind, projects: { id: number; name: string }[]): Task {
  sweep()
  const task: Task = {
    id: randomUUID(),
    kind,
    status: 'running',
    createdAt: Date.now(),
    total: projects.length,
    done: 0,
    items: projects.map((p) => ({ projectId: p.id, name: p.name, state: 'pending' })),
    events: [],
    cancelRequested: false,
  }
  tasks.set(task.id, task)
  /*
    运行中的任务也是活动视图里的一条（id 与任务 id 相同，前端拿任务中心那条就能对上）。
    登记放在 emit 之前：SSE 刚收到 started 时 `/api/activity` 已经能看见它。
  */
  registerActivity({
    id: task.id,
    kind: task.kind,
    label: TASK_LABELS[task.kind],
    startedAt: task.createdAt,
    total: task.total,
    done: 0,
  })
  emit(task, { type: 'started', total: task.total, kind })
  return task
}

/** 快照与 SSE 都从这里拿任务：顺手清扫，别只依赖 createTask 那一次。 */
export function getTask(id: string): Task | null {
  sweep()
  return tasks.get(id) ?? null
}

/**
 * 任务中心用：新→旧，最多 {@link TASK_LIST_LIMIT} 条，含运行中与 TTL 内已结束的。
 *
 * 同一毫秒创建的任务不少（批量面板连点、用例里连建）：`Array.prototype.sort` 是稳定的，
 * 只按 `createdAt` 倒排会让同毫秒的几条保持「旧在前」，于是「新→旧」这个承诺悄悄不成立。
 * 用登记顺序做第二排序键兜底。
 */
export function listTasks(): Task[] {
  sweep()
  const all = Array.from(tasks.values())
  const order = new Map(all.map((task, index) => [task.id, index]))
  return all
    .sort(
      (a, b) =>
        b.createdAt - a.createdAt || (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0),
    )
    .slice(0, TASK_LIST_LIMIT)
}

/** 拿一份可序列化的快照（去掉事件缓冲，前端用不上）。 */
export function taskSnapshot(task: Task) {
  return {
    id: task.id,
    kind: task.kind,
    status: task.status,
    total: task.total,
    done: task.done,
    cancelRequested: task.cancelRequested,
    items: task.items,
    summary: task.summary,
    error: task.error,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt,
  }
}

/** 从游标开始的事件；SSE 断线重连时带上 Last-Event-ID 就能续上。 */
export function eventsSince(task: Task, cursor: number): { events: string[]; cursor: number } {
  return { events: task.events.slice(cursor), cursor: task.events.length }
}

function emit(task: Task, payload: unknown): void {
  task.events.push(JSON.stringify(payload))
}

/**
 * 请求取消。
 *
 * 语义刻意分成两半：**排队中的立即作废，正在跑的让它跑完**。
 * - pending 项现在立刻标 `cancelled` 并推进度——用户马上看到「排队的都没了」；
 * - running 项不能半路掐 git 进程（可能正在写工作区 / refs），它结束后照常落结论，
 *   只是任务整体以 `cancelled` 收尾；
 * - 已结束的任务原样返回：重复点取消、或取消晚到一步，都不该报错或改写历史。
 * - 重复调用幂等：cancelRequested 已置上就什么都不做（不会重复推进度 / 重复 emit）。
 */
export function requestCancel(taskId: string): Task | null {
  sweep()
  const task = tasks.get(taskId)
  if (!task) return null
  if (task.status !== 'running' || task.cancelRequested) return task
  task.cancelRequested = true
  cancelPendingItems(task)
  updateActivity(task.id, { done: task.done })
  return task
}

/** 关停用：请求取消所有仍在运行的任务，返回被要求取消的任务数（含已在取消中的）。 */
export function cancelAllTasks(): number {
  sweep()
  let count = 0
  for (const task of tasks.values()) {
    if (task.status !== 'running') continue
    count += 1
    requestCancel(task.id)
  }
  return count
}

/**
 * 开始跑某一个仓库。返回 false = 该项已被取消（调用方不应再启动它）。
 *
 * 取消请求可能恰好落在「worker 取到下一个仓库」与「真正开始」之间：
 * 已作废的项不能借这一步复活成「进行中」，否则界面会出现一个永远不会结束的
 * 进行中项（请求取消时已经把它算进 cancelled 与 done 了）。
 */
export function markRunning(task: Task, projectId: number): boolean {
  const item = itemOf(task, projectId)
  if (!item || item.state === 'cancelled') return false
  item.state = 'running'
  emit(task, { type: 'item', item })
  return true
}

/**
 * 标记完成。已取消的项不覆盖、不重复推进度、不再 emit（取消时已经发过 item 事件）。
 * 返回 false = 这次结果被忽略（该项已取消）。
 */
export function markDone(task: Task, projectId: number, result: unknown): boolean {
  const item = itemOf(task, projectId)
  if (!item || item.state === 'cancelled') return false
  item.state = 'done'
  item.result = result
  task.done += 1
  updateActivity(task.id, { done: task.done })
  emit(task, { type: 'item', item, done: task.done, total: task.total })
  return true
}

/** 标记失败。与 markDone 同一条取消保护：取消之后不把已作废的项改写成 failed。 */
export function markFailed(task: Task, projectId: number, message: string): boolean {
  const item = itemOf(task, projectId)
  if (!item || item.state === 'cancelled') return false
  item.state = 'failed'
  item.error = message
  task.done += 1
  updateActivity(task.id, { done: task.done })
  emit(task, { type: 'item', item, done: task.done, total: task.total })
  return true
}

export interface FinishOptions {
  /**
   * 以「被取消」收尾：status='cancelled'，summary 里带 cancelled 数量，
   * finished 事件带 `cancelled: true`（前端据此区分「跑完了」与「被取消了」）。
   */
  cancelled?: boolean
}

/**
 * 收尾。`cancelled` 时会把 summary.cancelled 补成**实际被取消的项数**，
 * 并把残留在 pending 的项一起作废（正常路径已由 requestCancel 立即清掉，
 * 这里兜底保证 cancelled 任务里不会留下没跑也没作废的项）。
 *
 * 已经收过尾的任务不再改动 —— 自动流程在收尾之后偶发异常时，
 * 不能被 `failTask` / 再次 `finish` 把终态改写成另一种说法。
 */
export function finish(
  task: Task,
  summary: Record<string, number>,
  options: FinishOptions = {},
): void {
  if (task.status !== 'running') return
  const cancelled = options.cancelled === true
  if (cancelled) cancelPendingItems(task)
  const finalSummary = cancelled ? { ...summary, cancelled: countCancelled(task) } : summary
  task.status = cancelled ? 'cancelled' : 'done'
  task.finishedAt = Date.now()
  task.summary = finalSummary
  unregisterActivity(task.id)
  emit(task, {
    type: 'finished',
    summary: finalSummary,
    total: task.total,
    ...(cancelled ? { cancelled: true } : {}),
  })
}

export function failTask(task: Task, message: string): void {
  if (task.status !== 'running') return
  task.status = 'failed'
  task.finishedAt = Date.now()
  task.error = message
  unregisterActivity(task.id)
  emit(task, { type: 'error', message })
}

/**
 * 把还没轮到的项标成 cancelled 并推进度，返回本次作废了几项。
 * 只动 pending：running 的项由执行循环跑完；已结束的项一个字不改。
 */
function cancelPendingItems(task: Task): number {
  let cancelled = 0
  for (const item of task.items) {
    if (item.state !== 'pending') continue
    item.state = 'cancelled'
    task.done += 1
    cancelled += 1
    emit(task, { type: 'item', item, done: task.done, total: task.total })
  }
  return cancelled
}

function countCancelled(task: Task): number {
  return task.items.filter((item) => item.state === 'cancelled').length
}

function itemOf(task: Task, projectId: number): TaskItem | null {
  return task.items.find((i) => i.projectId === projectId) ?? null
}

/**
 * 清掉过期的任务，别让内存慢慢涨。
 *
 * 两条硬规矩：
 * 1. **不碰还在 running 的任务**。真实批量任务的耗时没有上限可言：
 *    MAX_BATCH=200 ÷ 并发 4 × 单命令超时 120s ≈ 100 分钟，远超这里 30 分钟的 TTL。
 *    按 createdAt 一刀切会把正在跑的任务从表里摘掉 —— 之后 `/updates/:taskId`
 *    与 SSE 入口都返回 404，前端进度彻底丢失，也没有任何取消路径。
 * 2. TTL 从**结束时间**开始算，不是创建时间。一个跑了 40 分钟的任务，
 *    刚出结果就被清掉，用户根本来不及看。
 */
function sweep(now = Date.now()): void {
  for (const [id, task] of tasks) {
    if (task.status === 'running') continue
    const since = task.finishedAt ?? task.createdAt
    if (now - since > TTL_MS) tasks.delete(id)
  }
}
