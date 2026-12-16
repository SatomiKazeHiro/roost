import { useRef } from 'react'
import { useInvalidate } from '@/lib/invalidate'
import { updateStateForProject, type UpdateState } from '@/lib/updateState'
import { useUpdateTask } from './taskStream'

/**
 * 「同步 / 更新一个或一批仓库」——**界面里唯一的一份**。
 *
 * 弹窗删掉之后，这两个动作出现在三个地方（清单的行内按钮、详情页那颗「联网同步」、
 * 以及将来可能的批量），如果每处各写一份 `useUpdateTask` + 一份状态映射，
 * 它们迟早会说不一样的话（一个说「更新中…」另一个说「更新失败」）。
 * 所以：**哪个按钮都不许自己拼状态**，都从这里拿。
 *
 * 与「顶部刷新」的分工（两者不是同一件事）：
 * - `syncAll` / `syncOne`：跑一次同步（fetch + 算），产出状态。行内与详情页用它；
 * - 顶部刷新：调 `POST /api/auto-fetch`，后台整批跑一轮、不建任务、不开进度条
 *   ——它要的是「让全清单变新」，不是「盯着一行看」。
 */
export function useSync() {
  const invalidate = useInvalidate()
  const { task, busy, error, startCheck, startApply } = useUpdateTask(() => invalidate())

  /**
   * 记住这次任务到底是 check 还是 apply。
   *
   * 从 POST 启动到任务快照回来之间，`task` 可能还是上一个任务（或 null）；
   * 只靠 `task.kind` 判断会让「刚点了联网同步」那一下不显示同步中，或反过来
   * 把更新中显示到检查上。在调用处同步记下意图，渲染时优先读它。
   */
  const startedKind = useRef<'check' | 'apply' | null>(null)
  const runCheck = (ids?: number[], includeOwn?: boolean) => {
    startedKind.current = 'check'
    return startCheck(ids, includeOwn)
  }
  const runApply = (ids: number[]) => {
    startedKind.current = 'apply'
    return startApply(ids)
  }

  /*
    检查与更新是两种任务，忙也要分开：
    - `checking`：只认 check——详情页「联网同步」的 syncing 只该看它；
    - `updating`：只认 apply——批量更新 / 行内更新的 busy 只该看它。
    `busy` 保留为 apply-only（= updating）的旧名字，供批量选择区继续使用；
    检查进行中时 `busy === false`，不会让批量按钮误显示「更新中」。
  */
  const activeKind = busy ? (startedKind.current ?? task?.kind ?? null) : null
  const checking = activeKind === 'check'
  const updating = activeKind === 'apply'

  /**
   * 某一行现在是什么状态。没有 = 这一轮没轮到它。
   *
   * **只描述 apply 任务**（纯映射见 `lib/updateState.ts`）：
   * - 不是 apply（正在检查 / 上一轮是检查）→ null；
   * - outcome 严格映射成 phase / failed / text；skipped 与 failed 分得开，
   *   不再有「有 text 就算已更新」。
   */
  const stateOf = (id: number): UpdateState | null => updateStateForProject(task, id)

  return {
    task,
    /** apply（更新）任务进行中；批量选择区用它（check 时保持 false） */
    busy: updating,
    /** check（联网同步）任务进行中；详情页 syncing 只认它 */
    checking,
    /** apply（更新）任务进行中；与 `busy` 等价，新代码优先用这个 */
    updating,
    error,
    /** 同步全部（服务端按设置跳过「我自己的」） */
    syncAll: () => runCheck(),
    /** 同步**指定的一个**：用户点名要它，所以显式带上「我自己的」 */
    syncOne: (id: number) => runCheck([id], true),
    /** 更新**指定的一个**：只 ff-only，只动这一个仓库 */
    updateOne: (id: number) => runApply([id]),
    /** 批量更新：一次把勾选的几个都快进（仍然是逐个串行、只 ff-only） */
    updateMany: (ids: number[]) => runApply(ids),
    stateOf,
  }
}
