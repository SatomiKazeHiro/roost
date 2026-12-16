import { useMutation } from '@tanstack/react-query'
import type { UpdateReport } from '@git-nest/core'
import { ApiError, api } from '@/lib/api'
import { useInvalidateRepoState } from '@/lib/invalidate'

/**
 * 「我已确认，继续」——解除待确认改写告警的**唯一入口**。
 *
 * ## 为什么它必须是一个显式动作
 *
 * `rewritten` / `unrelated` 告警产生后**不会自己消失**：下一轮检查、自动 fetch、
 * 切分支、换 remote 都不清除它（`docs/BUSINESS-REVIEW.md` §10 第 4 条）。服务端
 * 更新闸也会一直关着，直到用户点下这个确认——因为「告警自己消失」是最坏的一种
 * 假绿：界面重新出现「可更新」，而用户从没机会知道上游历史被改写过。
 *
 * 所以这里不是把告警藏起来，而是向服务端提交「我知道上游变成这样了，把它当作
 * 新基线」这个决定：服务端用**告警观察到的上游**重新检查，成功后推进基线并解除
 * 告警；若上游又改写了 / 当前分支没有上游 / 网络失败，`acknowledged=false`，
 * 告警保留，界面把原因说出来（不能假装成功）。
 *
 * ## 失效发生在成功与失败两侧
 *
 * 确认会改 repo_state（基线、告警、更新闸）：成功时告警消失、更新入口恢复；
 * 失败时告警可能已经被服务端更新了观察值（observedSha / detectedAt），或者
 * 状态本身已经变了。两边都必须让清单 / 详情 / 状态三族重新取数，否则界面会
 * 继续显示旧告警或旧状态。这里只失效 repo_state 三族（`useInvalidateRepoState`），
 * 不碰 README / 标签 / 设置——那些与确认动作无关。
 */

/**
 * `POST /api/projects/:id/confirm-rewrite` 的响应（服务端契约）。
 *
 * - `acknowledged`：确认后告警是否成功解除；
 * - `alreadyConfirmed`：告警在本次请求前已经被确认过（例如另一个窗口点过），
 *   这不是错误，不该弹红；
 * - `report`：服务端用观察到的上游重新检查的结果；`acknowledged=false` 时
 *   可能带着 `error`（上游又改写 / 无上游 / 网络失败的具体原因）。
 */
export interface ConfirmRewriteResult {
  acknowledged: boolean
  alreadyConfirmed?: boolean
  report?: UpdateReport | null
}

/**
 * 确认了、但告警仍未解除时的兜底提示。
 *
 * 只有在服务端没给出具体原因（`report.error.message` 为空）时才用它：宁可说
 * 「上游可能又被改写了，请再确认或看详情」，也不要说一句「已确认」然后让红告警
 * 继续挂在那里——用户会以为自己没点到按钮。
 */
export const REWRITE_STILL_PENDING_MESSAGE =
  '确认后告警仍未解除：上游可能又被改写了，请再确认或看详情'

/** 请求本身失败（HTTP 错误 / 断网）时的兜底文案。 */
export const CONFIRM_REWRITE_FAILED_MESSAGE = '确认改写失败，请重试。'

/**
 * 从确认响应里算出**要展示给用户的错误**；成功（已确认 / 早已确认）返回 null。
 *
 * 判据只看服务端给的两个布尔与 `report.error`，不匹配任何错误文案：
 * - `acknowledged=true` 或 `alreadyConfirmed=true` → 没有错误；
 * - 否则优先用 `report.error.message`（具体的失败归因，例如网络、无上游、
 *   上游又被改写）；没有就退回 `REWRITE_STILL_PENDING_MESSAGE`。
 */
export function confirmRewriteMessage(result: ConfirmRewriteResult): string | null {
  if (result.acknowledged || result.alreadyConfirmed) return null
  const reason = result.report?.error?.message
  return reason ? reason : REWRITE_STILL_PENDING_MESSAGE
}

/** 请求抛错（HTTP 非 2xx / 断网 / 响应不是 JSON）时的可见文案。 */
export function confirmRewriteErrorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : CONFIRM_REWRITE_FAILED_MESSAGE
}

/**
 * 确认改写告警。
 *
 * 调用方用 `mutate(projectId, { onSuccess, onError })` 挂自己的提示：
 * - `onSuccess` 里用 `confirmRewriteMessage(result)` 决定是否显示错误横幅；
 * - `onError` 里用 `confirmRewriteErrorMessage(error)`。
 *
 * 失效政策留在 hook 里（成功 / 失败都失效），调用点不必各自记着刷新——漏一次
 * 就会出现「点了确认，告警还在」的假象。
 *
 * 请求不带业务 body（服务端契约：无 body）；`api.post` 会序列化一个 `{}` 并带
 * JSON 头，与仓库里其它无参 POST（如 `POST /auto-fetch`）一致。
 */
export function useConfirmRewrite() {
  const invalidateRepoState = useInvalidateRepoState()
  return useMutation<ConfirmRewriteResult, Error, number>({
    mutationFn: (projectId) =>
      api.post<ConfirmRewriteResult>(`/projects/${projectId}/confirm-rewrite`),
    onSuccess: () => invalidateRepoState(),
    onError: () => invalidateRepoState(),
  })
}
