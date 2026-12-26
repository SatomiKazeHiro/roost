import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Ban, ListTodo, RotateCcw } from 'lucide-react'
import { Dialog } from '@/components/Dialog'
import { Button, ErrorNote } from '@/components/ui'
import { ApiError } from '@/lib/api'
import { formatRelative } from '@/lib/format'
import { useInvalidateRepoState } from '@/lib/invalidate'
import {
  UPDATE_PHASE_TONE,
  updatePhaseLabel,
  updatePhaseReason,
  updateStateOfItem,
} from '@/lib/updateState'
import { statusText } from '@/features/status/text'
import { useUiStore } from '@/store/ui'
import {
  TASK_QUERY_KEY,
  cancelTask,
  fetchTasks,
  isPull,
  isReport,
  startApply,
  startCheck,
  type TaskItem,
  type TaskSnapshot,
} from './taskStream'

/**
 * 任务中心：**所有检查 / 更新任务的唯一总览**。
 *
 * ## 为什么需要它
 *
 * 以前任务状态是「单槽」的：列表页的 `useSync` 只记得自己启动的那一个任务，
 * 详情页另有一个槽；新任务顶掉旧流，旧任务在服务端继续跑但界面上再也找不到它，
 * 也没有取消入口。批量更新 30 个仓库时，用户看不到「哪个在跑、哪个跳过了、
 * 为什么跳过」，只能盯着按钮禁用干等。
 *
 * 任务中心不再自己启动任务，而是**读服务端的任务列表**（`GET /api/tasks`，
 * 最多 20 条，新→旧）：
 * - 任何入口启动的任务都会出现在这里（顶部检查更新、行内更新、批量更新、重试）；
 * - 关掉面板不会停任务，重新打开还能续看；
 * - 运行中可取消（协作式：正在跑的那一项会跑完，未开始的标「已取消」）；
 * - 已结束的任务把**未成功项**（跳过 / 失败 / 已取消）列清楚，并可一键重试；
 * - 面板开着时约 1.2s 轮询一次，只在**任务从运行中变为结束**（或列表从有运行中
 *   变无）时失效清单 / 详情 / 状态三族——不每次轮询都失效，否则列表会不停重取。
 *
 * ## 失效为什么不在每次轮询都做
 *
 * 清单与状态查询不便宜（状态要读本机 git）。轮询只是为了看进度，真正改变
 * 数据的是「任务结束」。用 ref 记住每个任务上一次看到的 `status` 与 `finishedAt`，
 * 只有观测到 running → 结束（或出现新的已结束任务、旧的运行中任务从列表消失）
 * 才触发失效；之后同样的轮询结果不会再失效。
 *
 * ## 为什么取消 / 重试在这里而不是任务流 hook 里
 *
 * `useUpdateTask` 只服务「某一页自己启动、自己盯进度」的任务（行内更新、顶部检查）；
 * 任务中心面对的是**任意入口启动的、可能已经结束或流已断开的任务**，只能靠轮询
 * 任务快照。两套通道共用 `taskStream.ts` 里的接口与类型，但状态来源不同。
 */

/** 轮询间隔：进度要跟手，又不能把本机接口当心跳打（任务列表只是内存快照）。 */
export const TASK_POLL_MS = 1_200

/** 一个任务项在界面上的投影：短标签 + 语气色 + 需要可见的原因句。 */
interface ItemView {
  label: string
  tone: string
  reason: string | null
}

/** 汇总里的一格：固定桶（0 也显示），保证四类结果 + 取消都看得见。 */
interface SummaryCell {
  key: string
  label: string
  tone: string | null
}

const APPLY_SUMMARY: SummaryCell[] = [
  { key: 'updated', label: '已更新', tone: 'text-signal-ok' },
  { key: 'upToDate', label: '已是最新', tone: 'text-ink-2' },
  { key: 'skipped', label: '跳过', tone: 'text-amber' },
  { key: 'failed', label: '失败', tone: 'text-signal-bad' },
  { key: 'cancelled', label: '已取消', tone: 'text-ink-3' },
]

const CHECK_SUMMARY: SummaryCell[] = [
  { key: 'behind', label: '落后', tone: 'text-signal-behind' },
  { key: 'upToDate', label: '已是最新', tone: 'text-ink-2' },
  { key: 'ahead', label: '领先', tone: 'text-signal-ahead' },
  { key: 'diverged', label: '分叉', tone: 'text-signal-bad' },
  { key: 'skipped', label: '跳过', tone: 'text-amber' },
  { key: 'failed', label: '失败', tone: 'text-signal-bad' },
  { key: 'cancelled', label: '已取消', tone: 'text-ink-3' },
]

/** 取消按钮的说明：协作式取消的语义必须说清，不然用户会以为正在写的仓库被中断。 */
const CANCEL_TITLE =
  '取消这个任务：还没开始的仓库不再启动；正在跑的那一个会先跑完，已完成的更新不会回滚'
const CANCEL_PENDING_TITLE = '已经请求取消：正在跑的那一项跑完后，任务会以「已取消」收尾'

/** 两个已结束任务的收尾状态（用于 ref 判重，见文件头）。 */
interface SeenTask {
  status: TaskSnapshot['status']
  finishedAt: number | undefined
}

/**
 * 任务中心。
 *
 * `pollMs` 只给测试 / 调试用：生产走默认 1.2s（被测用例不必真的等 1.2 秒一轮）。
 */
export function TaskCenter({ pollMs = TASK_POLL_MS }: { pollMs?: number } = {}) {
  const open = useUiStore((s) => s.tasksOpen)
  const closeTasks = useUiStore((s) => s.closeTasks)
  const qc = useQueryClient()
  const invalidateRepoState = useInvalidateRepoState()

  /** 正在请求取消的任务 id（POST 在途时也算「正在取消…」，避免连点） */
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  /** 正在为哪个任务发起重试（同样用于按钮禁用与文案） */
  const [retryingId, setRetryingId] = useState<string | null>(null)
  /** 已经成功发起过重试的旧任务：按钮置灰为「已重试」，避免重复建任务 */
  const [retriedIds, setRetriedIds] = useState<ReadonlySet<string>>(() => new Set())
  /** 取消 / 重试动作本身的失败原因（读取失败另有 error 通道，见下面 readError） */
  const [actionError, setActionError] = useState<string | null>(null)
  /** 手动点「重试」读取任务列表：只认这一次请求，不跟着后台轮询的 isFetching 闪 */
  const [retryingRead, setRetryingRead] = useState(false)

  const { data, error, refetch } = useQuery({
    queryKey: TASK_QUERY_KEY,
    queryFn: fetchTasks,
    // 面板关着时一个请求都不发：任务中心不是后台轮询器，只在用户看着它时取数
    enabled: open,
    refetchInterval: open ? pollMs : false,
    // 面板开着就继续轮询，哪怕窗口暂时失焦（任务不会因为切走窗口就停下）
    refetchIntervalInBackground: true,
    // 任务列表的全部意义就是「现在」；打开面板时总是重新取一份
    staleTime: 0,
  })

  /*
    记住每个任务上次观测到的状态。`undefined` = 还没观测过任何一轮。
    放在 ref 而不是 state：它只用于判断「这一轮该不该失效」，不该引起渲染。
  */
  const seenRef = useRef<Map<string, SeenTask> | null>(null)

  useEffect(() => {
    if (!open) return
    const tasks = data?.tasks
    if (!tasks) return
    const prev = seenRef.current
    const next = new Map<string, SeenTask>()

    let prevHadRunning = false
    if (prev) {
      for (const seen of prev.values()) if (seen.status === 'running') prevHadRunning = true
    }

    let shouldInvalidate = false
    let hasRunning = false
    for (const task of tasks) {
      next.set(task.id, { status: task.status, finishedAt: task.finishedAt })
      if (task.status === 'running') {
        hasRunning = true
        continue
      }
      const before = prev?.get(task.id)
      if (!before) {
        /*
          第一次看到这条已结束的任务（含首次打开面板时列表里已有的）。它可能在
          我们没盯着的时候结束（例如流断过、页面切走过），所以失效一次把清单 /
          详情 / 状态拉到最新；之后同一 id + finishedAt 不会再触发。
        */
        shouldInvalidate = true
        continue
      }
      if (
        before.status === 'running' ||
        before.status !== task.status ||
        before.finishedAt !== task.finishedAt
      ) {
        shouldInvalidate = true
      }
    }
    // 兜底：上一轮还有运行中的任务，这一轮列表里一个都没有了（任务被 TTL 清掉 /
    // 服务重启丢了内存任务 / 结束得比轮询快）。数据已经变了，同样要失效一次。
    if (prevHadRunning && !hasRunning) shouldInvalidate = true

    seenRef.current = next
    // 只失效 repo_state 影响到的三族：清单 / 详情 / 状态。不动标签 / 设置 / README。
    if (shouldInvalidate) invalidateRepoState()
  }, [open, data, invalidateRepoState])

  if (!open) return null

  const readError = error instanceof ApiError ? error.message : error ? '服务端没应答' : null
  const tasks = data?.tasks ?? []

  const handleClose = () => {
    // 动作错误只属于这一次打开的面板；下次打开不该还挂着上一次的失败提示
    setActionError(null)
    closeTasks()
  }

  const handleRetryRead = async () => {
    if (retryingRead) return
    setRetryingRead(true)
    try {
      await refetch()
    } finally {
      setRetryingRead(false)
    }
  }

  const handleCancel = async (task: TaskSnapshot) => {
    if (cancellingId) return
    setActionError(null)
    setCancellingId(task.id)
    try {
      const { task: updated } = await cancelTask(task.id)
      // 先用响应更新缓存（立刻反映 cancelRequested / cancelled），再失效任务列表让
      // 下一次轮询把权威状态带回来。轮询结束时的失效由上面的 watch 负责。
      qc.setQueryData<{ tasks: TaskSnapshot[] }>(TASK_QUERY_KEY, (prev) =>
        prev ? { tasks: prev.tasks.map((t) => (t.id === updated.id ? updated : t)) } : prev,
      )
      void qc.invalidateQueries({ queryKey: TASK_QUERY_KEY })
    } catch (e) {
      setActionError(`取消失败：${e instanceof ApiError ? e.message : '服务端没应答'}`)
    } finally {
      setCancellingId(null)
    }
  }

  const handleRetry = async (task: TaskSnapshot, ids: number[]) => {
    if (retryingId) return
    if (ids.length === 0) return
    setActionError(null)
    setRetryingId(task.id)
    try {
      // 重试带 ids = 用户点名要重查（暂停的项目也照查；已归档由服务端跳过）
      const started = task.kind === 'check' ? await startCheck(ids) : await startApply(ids)
      // 新任务立刻出现在列表顶部（随后轮询会以服务端列表为准）
      qc.setQueryData<{ tasks: TaskSnapshot[] }>(TASK_QUERY_KEY, (prev) => {
        if (!prev) return { tasks: [started] }
        return { tasks: [started, ...prev.tasks.filter((t) => t.id !== started.id)] }
      })
      setRetriedIds((prev) => new Set(prev).add(task.id))
      // 重试会重新写 repo_state：清单 / 详情 / 状态与任务查询一起失效
      invalidateRepoState()
      void qc.invalidateQueries({ queryKey: TASK_QUERY_KEY })
    } catch (e) {
      setActionError(`重试失败：${e instanceof ApiError ? e.message : '服务端没应答'}`)
    } finally {
      setRetryingId(null)
    }
  }

  return (
    <Dialog
      title="任务中心"
      icon={<ListTodo size={16} aria-hidden />}
      description="最近的检查 / 更新任务（新的在前，最多 20 条）。取消只会停掉还没开始的仓库；正在跑的那一项会先跑完。"
      size="wide"
      /* 关掉任务中心不中断任务（关窗保护另由 CloseGuard 负责），不挡标题栏与窗口控件 */
      tier="light"
      onClose={handleClose}
    >
      {actionError ? (
        <div className="mb-3">
          <ErrorNote message={actionError} />
        </div>
      ) : null}

      {readError ? (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <ErrorNote message={`读不到任务列表：${readError}`} />
          <Button onClick={() => void handleRetryRead()} disabled={retryingRead}>
            {retryingRead ? '重试中…' : '重试'}
          </Button>
        </div>
      ) : null}

      {!data && !readError ? (
        <p className="font-mono text-[12px] text-ink-3">读取中…</p>
      ) : null}

      {data && tasks.length === 0 && !readError ? (
        <p className="text-[13px] text-ink-2">
          还没有任务。点「检查更新」或在清单里更新仓库，跑起来的任务会出现在这里。
        </p>
      ) : null}

      {tasks.length > 0 ? (
        <ul className="flex flex-col gap-2.5" aria-label="任务列表" data-testid="task-list">
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              cancelling={cancellingId === task.id}
              retrying={retryingId === task.id}
              retried={retriedIds.has(task.id)}
              onCancel={() => void handleCancel(task)}
              onRetry={(ids) => void handleRetry(task, ids)}
            />
          ))}
        </ul>
      ) : null}
    </Dialog>
  )
}

/** 单个任务卡片：头部（类型 / 状态 / 进度 / 动作）+ 汇总 + 逐项结果。 */
function TaskRow({
  task,
  cancelling,
  retrying,
  retried,
  onCancel,
  onRetry,
}: {
  task: TaskSnapshot
  /** POST 取消请求在途 */
  cancelling: boolean
  /** POST 重试请求在途 */
  retrying: boolean
  /** 已经为这个任务发起过重试 */
  retried: boolean
  onCancel: () => void
  onRetry: (ids: number[]) => void
}) {
  const cancelPending = cancelling || task.cancelRequested === true
  const status = taskStatusView(task, cancelPending)
  const counts = summaryCounts(task)
  const cells = task.kind === 'apply' ? APPLY_SUMMARY : CHECK_SUMMARY
  const retryIds = unsuccessfulItemIds(task)
  const createdAt = createdAtLabel(task.createdAt)
  const canCancel = task.status === 'running'

  return (
    <li
      className="rounded-[4px] border border-line-soft bg-panel px-3 py-2.5"
      data-testid={`task-${task.id}`}
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className="shrink-0 text-[13px] font-semibold text-ink">
          {task.kind === 'check' ? '检查更新' : '更新'}
        </span>
        <span
          className={`shrink-0 font-mono text-[11.5px] ${status.tone}`}
          data-testid="task-status"
          aria-live="polite"
        >
          {status.label}
        </span>
        <span
          className="shrink-0 font-mono text-[11.5px] text-ink-3"
          data-testid="task-progress"
        >
          进度 {task.done}/{task.total}
        </span>
        {createdAt ? (
          <span className="shrink-0 font-mono text-[11.5px] text-ink-3">创建于 {createdAt}</span>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {canCancel ? (
            <Button
              size="sm"
              onClick={onCancel}
              disabled={cancelPending}
              title={cancelPending ? CANCEL_PENDING_TITLE : CANCEL_TITLE}
            >
              <Ban size={12} aria-hidden />
              取消
            </Button>
          ) : null}
          {retryIds.length > 0 ? (
            <Button
              size="sm"
              onClick={() => onRetry(retryIds)}
              disabled={retrying || retried}
              title={
                retried
                  ? '已经为这些未成功的仓库发起过新一轮任务；等它跑完再看结果'
                  : `只重试这次没成功的 ${retryIds.length} 个仓库（已成功的不重跑）`
              }
            >
              <RotateCcw size={12} aria-hidden />
              {retrying ? '正在重试…' : retried ? '已重试' : `重试未成功 (${retryIds.length})`}
            </Button>
          ) : null}
        </div>
      </header>

      {task.error ? (
        <p className="mt-1.5 text-[12px] leading-5 text-signal-bad" data-testid="task-error">
          任务失败：{task.error}
        </p>
      ) : null}

      <div
        className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]"
        data-testid="task-summary"
      >
        <span className="shrink-0 text-ink-3">汇总</span>
        {cells.map((cell) => {
          const value = counts[cell.key] ?? 0
          return (
            <span
              key={cell.key}
              className={value > 0 ? (cell.tone ?? 'text-ink-2') : 'text-ink-3'}
              data-summary-key={cell.key}
            >
              {cell.label} {value} 个
            </span>
          )
        })}
        {task.kind === 'apply' && (counts.commits ?? 0) > 0 ? (
          <span className="text-ink-3" data-summary-key="commits">
            共 {counts.commits} 个提交
          </span>
        ) : null}
      </div>

      {task.items.length > 0 ? (
        <ul className="mt-2 divide-y divide-line-soft border-t border-line-soft">
          {task.items.map((item) => {
            const view = itemView(task.kind, item)
            return (
              <li
                key={item.projectId}
                className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1 py-1.5 text-[12px]"
                data-testid="task-item"
              >
                <span className="min-w-0 flex-1 truncate text-ink" title={item.name}>
                  {item.name}
                </span>
                <span
                  className={`shrink-0 font-mono text-[11.5px] ${view.tone}`}
                  data-testid="item-state"
                >
                  {view.label}
                </span>
                {view.reason ? (
                  <span
                    className="w-full text-[11.5px] leading-5 text-ink-3"
                    data-testid="item-reason"
                  >
                    原因：{view.reason}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </li>
  )
}

/** 任务状态词 + 语气色。取消请求一旦发出（含 POST 在途）就显示「正在取消…」。 */
function taskStatusView(
  task: TaskSnapshot,
  cancelPending: boolean,
): { label: string; tone: string } {
  switch (task.status) {
    case 'running':
      return cancelPending
        ? { label: '正在取消…', tone: 'text-amber' }
        : { label: '进行中', tone: 'text-ink-2' }
    case 'done':
      return { label: '已完成', tone: 'text-signal-ok' }
    case 'failed':
      return { label: '失败', tone: 'text-signal-bad' }
    case 'cancelled':
      return { label: '已取消', tone: 'text-ink-3' }
  }
}

/**
 * 已结束任务里**没成功**的项 → 项目 id（保持任务里的顺序）。
 *
 * 口径写死在这里，别在按钮和标题里各猜一遍：
 * - 任何状态的 failed / cancelled 都不算成功；
 * - 已结束任务里还停在 pending / running 的（服务端异常或关停）也算没跑完；
 * - apply：只有 outcome 为 updated / already_up_to_date 才算成功——skipped（脏工作区、
 *   判决拦截）与 failed 都要留着重试，这也是「更新后成功项移出选择集、跳过/失败保留」
 *   在任务中心一侧的对应口径；
 * - check：done 却没有报告、或报告带 error 才需要重查；落后 / 领先 / 分叉 / 跳过
 *   （没有远程、没有上游…）都是**有效的检查结论**，重查一遍通常还是同样结果。
 *
 * 任务还在运行时不提供重试（等它收尾）。
 */
export function unsuccessfulItemIds(task: TaskSnapshot): number[] {
  if (task.status === 'running') return []
  return task.items.filter((item) => isUnsuccessfulItem(task.kind, item)).map((i) => i.projectId)
}

function isUnsuccessfulItem(kind: TaskSnapshot['kind'], item: TaskItem): boolean {
  if (
    item.state === 'failed' ||
    item.state === 'cancelled' ||
    item.state === 'pending' ||
    item.state === 'running'
  ) {
    return true
  }
  if (kind === 'apply') {
    if (!isPull(item.result)) return true
    const outcome: string = item.result.outcome
    return outcome !== 'updated' && outcome !== 'already_up_to_date'
  }
  if (!isReport(item.result)) return true
  // 用真值而不是 `!== null`：旧/半截数据里 error 可能是 undefined，不能当成「检查失败」
  return Boolean(item.result.error)
}

/**
 * 单个任务项 → 标签 / 颜色 / 原因。
 *
 * apply 项直接复用 `lib/updateState.ts` 的映射（与清单行内、详情卡同一份真相）：
 * pending 单独显示「排队中」，其余按 phase 走（已更新 / 已是最新 / 已跳过 / 更新失败 /
 * 已取消 / 更新中…）；跳过与失败的原因句必须可见。
 *
 * check 项没有「更新结果」，按检查报告映射：落后 / 已是最新 / 领先 / 分叉 / 跳过 / 失败；
 * 跳过的原因用 `statusText`（没有远程、有未提交改动…），失败的用 `report.error.message`。
 */
function itemView(kind: TaskSnapshot['kind'], item: TaskItem): ItemView {
  if (kind === 'apply') {
    if (item.state === 'pending') return { label: '排队中', tone: 'text-ink-3', reason: null }
    const state = updateStateOfItem(item)
    if (!state) return { label: '排队中', tone: 'text-ink-3', reason: null }
    const label = updatePhaseLabel(state.phase)
    const reason = updatePhaseReason(state)
    return {
      label,
      tone: UPDATE_PHASE_TONE[state.phase],
      // 只有跳过 / 失败有原因句；取消/成功不重复。
      // 原因句与结果词相同（例如没有任何说明的「更新失败」）时不再叠一遍「原因：更新失败」
      reason: reason && reason !== label ? reason : null,
    }
  }

  if (item.state === 'pending') return { label: '排队中', tone: 'text-ink-3', reason: null }
  if (item.state === 'running') return { label: '进行中', tone: 'text-ink-2', reason: null }
  if (item.state === 'failed') {
    return { label: '失败', tone: 'text-signal-bad', reason: item.error?.trim() || '检查失败' }
  }
  if (item.state === 'cancelled') return { label: '已取消', tone: 'text-ink-3', reason: null }

  const report = item.result
  if (!isReport(report)) {
    return { label: '失败', tone: 'text-signal-bad', reason: '没有拿到检查结果' }
  }
  if (report.error) {
    return {
      label: '失败',
      tone: 'text-signal-bad',
      reason: report.error.message?.trim() || '检查失败',
    }
  }
  switch (report.status) {
    case 'behind':
      return { label: '落后', tone: 'text-signal-behind', reason: null }
    case 'up_to_date':
      return { label: '已是最新', tone: 'text-ink-3', reason: null }
    case 'ahead':
      return { label: '领先', tone: 'text-signal-ahead', reason: null }
    case 'diverged':
      return { label: '分叉', tone: 'text-signal-bad', reason: null }
    default:
      // 其余状态（没有远程 / 没有上游 / 脏工作区…）在汇总里都算「跳过」，原因要看得见
      return { label: '跳过', tone: 'text-amber', reason: statusText(report.status) }
  }
}

/**
 * 任务汇总计数。
 *
 * 服务端在任务收尾时写 `summary`；运行中还没有 summary，就用已完成项按同一口径
 * 现算一份，这样进度条旁边的汇总不是空白。服务端已有的键优先（包括显式的 0），
 * 缺的键（例如旧数据的 `cancelled`）才用现算值补。
 */
function summaryCounts(task: TaskSnapshot): Record<string, number> {
  return { ...deriveSummary(task), ...(task.summary ?? {}) }
}

/** 仅根据 items 现算汇总；口径与 `apps/server/src/routes/updates.ts` 的 runCheck/runApply 对齐。 */
function deriveSummary(task: TaskSnapshot): Record<string, number> {
  const counts: Record<string, number> = {}
  const bump = (key: string, n = 1) => {
    counts[key] = (counts[key] ?? 0) + n
  }

  for (const item of task.items) {
    if (item.state === 'failed') {
      bump('failed')
      continue
    }
    if (item.state === 'cancelled') {
      bump('cancelled')
      continue
    }
    if (item.state !== 'done') continue

    if (task.kind === 'apply') {
      if (!isPull(item.result)) {
        bump('failed')
        continue
      }
      const result = item.result
      const outcome: string = result.outcome
      if (outcome === 'updated') {
        bump('updated')
        if (result.newCommits > 0) bump('commits', result.newCommits)
      } else if (outcome === 'already_up_to_date') {
        bump('upToDate')
      } else if (outcome === 'skipped') {
        bump('skipped')
      } else if (outcome === 'cancelled') {
        bump('cancelled')
      } else {
        bump('failed')
      }
      continue
    }

    if (!isReport(item.result)) {
      bump('failed')
      continue
    }
    const report = item.result
    /*
      检查的汇总口径与服务端一致：四个远程结论桶无条件按 status 计数；带 error 的
      额外计入 failed（它也是一次失败的检查）；其余无 error 的非结论状态才算 skipped。
      不重复计 skipped 与 failed。
    */
    switch (report.status) {
      case 'behind':
        bump('behind')
        break
      case 'up_to_date':
        bump('upToDate')
        break
      case 'ahead':
        bump('ahead')
        break
      case 'diverged':
        bump('diverged')
        break
      default:
        if (!report.error) bump('skipped')
    }
    if (report.error) bump('failed')
  }

  return counts
}

/** 创建时间 → 相对时间；缺失 / 非法时不显示（不编一个时间出来）。 */
function createdAtLabel(createdAt: number | undefined): string | null {
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0) return null
  return formatRelative(new Date(createdAt).toISOString())
}
