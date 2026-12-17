import type { LastUpdateAttempt, PullResult, UpdateReport } from '@git-nest/core'

/**
 * 「更新 / 检查结果」在界面上的投影：**一份纯映射，所有入口共用**。
 *
 * 为什么单独成模块：
 *
 * 1. **结果分类曾经断在两层之间**。服务端把 `updated / already_up_to_date /
 *    skipped / failed` 都 `markDone`，而 `sync.ts` 只认 `item.state === 'failed'`；
 *    行内按钮又写成「只要 text 非空且非 failed 就显示已更新」。于是脏工作区跳过、
 *    断网失败都会显示成「已更新」——原因句子被塞进 `title`，屏幕上只有一个假绿。
 * 2. 这次把「outcome → phase / 文案 / 是否失败」收成纯函数：`sync.ts` 只负责把
 *    任务里的 item 传进来，行内、详情、测试都读同一份映射；`skipped` 与 `failed`
 *    永远分得开，且**只有 outcome 为 updated 才是已更新**——不再看 text 猜。
 * 3. 检查（`check`）与更新（`apply`）是两种任务：`stateOf` 只描述 apply。
 *    检查任务没有「更新结果」，拿它的 item 去显示「已更新 / 更新失败」是另一类假话。
 *
 * 本模块只依赖 `@git-nest/core` 的类型与 `@git-nest/core` 的纯工具；不碰 React、
 * 不碰网络，可被单测直接枚举。位置在 `lib/`（而不是某个 feature）是依赖方向的要求：
 * `features/projects` 与 `features/status` 都要用它，而 `lib` 不反向依赖 feature。
 */

/**
 * 一次 apply（`pull --ff-only`）在界面上的阶段。名称与服务端 outcome 对齐。
 *
 * `cancelled` 不在 core 的 `PullOutcome` 里（那是服务端对一次 pull 的结论）；
 * 它描述的是**任务项被用户取消**：任务取消时还没轮到 / 正在排队的仓库没有
 * 任何 outcome，服务端把它们标成 `item.state = 'cancelled'`。它既不是成功
 * 也不是失败——不能显示「已更新」，也不该涂成告警红。
 */
export type UpdatePhase =
  | 'updating'
  | 'updated'
  | 'already_up_to_date'
  | 'skipped'
  | 'failed'
  | 'cancelled'

export interface UpdateState {
  phase: UpdatePhase
  /**
   * 是不是**失败**。只有 `phase === 'failed'` 时为 true；
   * `skipped` / `cancelled` 都不是失败（判颜色/重试时要用 phase，不要只拿 text 猜）。
   */
  failed: boolean
  /**
   * 完整结果句 / 原因句。成功时形如「已更新 2 个提交」，跳过/失败时是原因
   * （如「连不上远程。检查网络、代理或 DNS」）。**不能只放进 title**：
   * 跳过与失败的原因必须在行内 / 详情里看得见。
   */
  text: string
}

/** 按钮上那一小句。行内按钮与详情按钮共用这一份，不各拼各的。 */
export const UPDATE_PHASE_LABEL: Record<UpdatePhase, string> = {
  updating: '更新中…',
  updated: '已更新',
  already_up_to_date: '已是最新',
  skipped: '已跳过',
  failed: '更新失败',
  cancelled: '已取消',
}

export function updatePhaseLabel(phase: UpdatePhase): string {
  return UPDATE_PHASE_LABEL[phase]
}

/**
 * 阶段 → 语气色。
 *
 * 失败用告警红、跳过用琥珀、已更新用绿、已是最新/更新中中性灰——
 * 与 `features/status/text.ts` 的色调词表同一套（`signal-*` / `amber` / `ink-*`）。
 */
export const UPDATE_PHASE_TONE: Record<UpdatePhase, string> = {
  updating: 'text-ink-3',
  updated: 'text-signal-ok',
  already_up_to_date: 'text-ink-3',
  skipped: 'text-amber',
  failed: 'text-signal-bad',
  // 取消是用户自己的决定，不指责、也不表扬：中性灰（与「更新中」同档）
  cancelled: 'text-ink-3',
}

/**
 * 一句完整的结果说明（给可见结果行与 `title` 用）。
 *
 * - 成功 / 已是最新：`text` 本身就是完整句（「已更新 2 个提交」「已是最新」）；
 * - 跳过 / 失败：`text` 是原因句，补上结果词，读起来才知道发生了什么
 *   （「已跳过：…」「更新失败：…」）；
 * - 更新中：只有那一句，没有原因可讲。
 */
export function updateStateSentence(state: UpdateState): string {
  const label = updatePhaseLabel(state.phase)
  if (state.phase === 'updating') return label
  if (state.phase === 'cancelled') {
    // text 缺省就是「已取消」；只有调用方给了不同原因时才补成「已取消：…」，避免叠两遍
    return state.text && state.text !== label ? `${label}：${state.text}` : label
  }
  if (state.phase === 'updated' || state.phase === 'already_up_to_date') {
    // 这两档的 text 本身就是结果句（「已更新 2 个提交」「已是最新」）
    return state.text || label
  }
  return state.text ? `${label}：${state.text}` : label
}

/** 跳过 / 失败的原因（需要行内可见）；其它阶段返回 null。 */
export function updatePhaseReason(state: UpdateState): string | null {
  return state.phase === 'skipped' || state.phase === 'failed' ? state.text : null
}

/**
 * 任务项里与结果映射有关的最小形状。
 *
 * 只写结构、不 import `features/updates/taskStream`：`lib` 不反向依赖 feature
 * （`TaskItem` 结构上满足它，`sync.ts` 直接传进来即可）。
 */
export interface UpdateTaskItemLike {
  projectId: number
  state: 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
  result?: PullResult | UpdateReport | undefined
  error?: string | undefined
}

/** 只描述 apply 任务的最小形状（`TaskSnapshot` 结构上满足它）。 */
export interface UpdateTaskLike {
  kind: 'check' | 'apply'
  items: UpdateTaskItemLike[]
}

const UPDATING_STATE: UpdateState = { phase: 'updating', failed: false, text: '更新中…' }
const CANCELLED_STATE: UpdateState = { phase: 'cancelled', failed: false, text: '已取消' }

/** 把 `PullResult.summary` 里的「跳过：/失败：」前缀剥掉，得到纯原因句。 */
function stripResultPrefix(summary: string, prefix: '跳过：' | '失败：'): string {
  return summary.startsWith(prefix) ? summary.slice(prefix.length).trim() : summary.trim()
}

function stateOfPullResult(result: PullResult): UpdateState {
  switch (result.outcome) {
    case 'updated':
      return {
        phase: 'updated',
        failed: false,
        // summary 是 core 拼好的完整句（「已更新 N 个提交」）；缺省时按 newCommits 补
        text:
          result.summary.trim() ||
          (result.newCommits > 0 ? `已更新 ${result.newCommits} 个提交` : '已更新'),
      }
    case 'already_up_to_date':
      return { phase: 'already_up_to_date', failed: false, text: result.summary.trim() || '已是最新' }
    case 'skipped': {
      // 原因优先取 `reason`（core 的原始原因句）；旧任务或异常形状退回 summary 去掉前缀
      const fromSummary = stripResultPrefix(result.summary, '跳过：')
      return {
        phase: 'skipped',
        failed: false,
        text: result.reason?.trim() || fromSummary || '被跳过',
      }
    }
    case 'failed': {
      const fromSummary = stripResultPrefix(result.summary, '失败：')
      return {
        phase: 'failed',
        failed: true,
        // 给人看的那句来自归因；`raw` 可能很长，不放这里（title 里也不需要）
        text: result.error?.message?.trim() || fromSummary || '更新失败',
      }
    }
    default: {
      // PullOutcome 只有四种；运行期真漏进未知值时宁可算失败，也不能冒充成功
      const unexpected: never = result.outcome
      void unexpected
      return { phase: 'failed', failed: true, text: '更新结果无法识别' }
    }
  }
}

/**
 * 单个任务项 → 更新状态。
 *
 * 规则（与 docs/BUSINESS-REVIEW.md §3.2 对齐）：
 * - `pending` / `running` → `updating`；
 * - `cancelled`（任务被取消时还没轮到它）→ `cancelled`，不是失败也不是成功；
 * - 任务项 `failed`（抛异常，没有 PullResult）→ `failed`，原因是 `item.error`；
 * - `done` 且有 `PullResult` → 严格按 `outcome` 映射，**不靠 text 猜**；
 * - `done` 却没有可识别的 `PullResult` → `failed`（拿不到结果不能显示已更新）。
 *
 * 注意 `UpdateReport`（检查结果）出现在 apply 任务里属于异常形状：同样不当作成功。
 */
export function updateStateOfItem(item: UpdateTaskItemLike | null | undefined): UpdateState | null {
  if (!item) return null
  if (item.state === 'pending' || item.state === 'running') return UPDATING_STATE
  if (item.state === 'cancelled') return CANCELLED_STATE
  if (item.state === 'failed') {
    return { phase: 'failed', failed: true, text: item.error?.trim() || '更新失败' }
  }
  const result = item.result
  if (result && 'outcome' in result) {
    /*
      `PullOutcome` 只有四类；但任务取消时服务端可能把 `outcome: 'cancelled'`
      留在结果里（任务契约允许）。它和 `item.state === 'cancelled'` 是同一件事，
      必须映射成已取消——落进下面的 default 会变成「更新失败」，把用户的取消
      说成一次失败。
    */
    const outcome: string = result.outcome
    if (outcome === 'cancelled') return CANCELLED_STATE
    return stateOfPullResult(result)
  }
  return { phase: 'failed', failed: true, text: '没有拿到更新结果' }
}

/**
 * 某个项目当前的**更新**状态（`stateOf` 的纯映射本体）。
 *
 * 只描述 apply 任务：
 * - 任务不是 apply（比如正在「联网同步」检查）→ null，绝不把检查结果当更新结果；
 * - 没轮到 / 任务里没有这个项目 → null（「这一轮没轮到它」）。
 */
export function updateStateForProject(
  task: UpdateTaskLike | null | undefined,
  projectId: number,
): UpdateState | null {
  if (!task || task.kind !== 'apply') return null
  const item = task.items.find((i) => i.projectId === projectId)
  return updateStateOfItem(item)
}

/**
 * 「最近一次检查失败」的归因（供清单「上次检查」格与详情卡共用）。
 *
 * 只认 `error.message`：旧记录或半条记录（只有 `{kind:'network'}`）在服务端会被
 * 守卫读成 `error: null`——这里也就不报失败。**一枚说不出原因的警示只会让人更慌**。
 */
export interface CheckFailure {
  /** 这次失败发生的时间（ISO） */
  at: string
  /** 给人看的原因句 */
  reason: string
  /** 失败之前是否已经有过一次成功的远程检查（决定措辞指向哪个时间） */
  hasEarlierSuccess: boolean
}

export function checkFailureOf(
  lastAttempt: LastUpdateAttempt | null | undefined,
  latestCheck: { checkedAt: string } | null | undefined,
): CheckFailure | null {
  const at = lastAttempt?.at
  const reason = lastAttempt?.error?.message?.trim()
  if (!at || !reason) return null
  return { at, reason, hasEarlierSuccess: Boolean(latestCheck) }
}

/**
 * 失败归因的一句可见说明。**相对时间由调用方格式化后传入**（`formatRelative` 依赖
 * 当前时间，不属于纯映射，也不该在这里被 mock 掉）。
 *
 * 措辞把两件事分开写：哪一次尝试失败、为什么；以及**显示的检查时间其实是更早那次
 * 成功**的（不能拿失败刷新 `latestCheck`，否则断网后界面会显示刚确认过的绿色结论）。
 * 清单「上次检查」格的 `title` 与详情卡的可读失败行读同一句，两处不会各说各的。
 */
export function checkFailureNote(failure: CheckFailure, relativeAt: string): string {
  return failure.hasEarlierSuccess
    ? `最近一次检查失败（${relativeAt}）：${failure.reason}；显示的时间来自更早一次成功的检查`
    : `最近一次检查失败（${relativeAt}）：${failure.reason}；还没有过一次成功的检查`
}
