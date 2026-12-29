import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type {
  AgentApplyOutcome,
  AgentMessage,
  AgentProposalMeta,
  AgentProposalResult,
} from '@roost/core'
import { Button, ErrorNote } from '@/components/ui'
import { ApiError } from '@/lib/api'
import { invalidateRepoState } from '@/lib/invalidate'
import {
  applyAgentProposalAction,
  refreshAgentMessageAction,
  sendAgentMessageAction,
  useAgentStore,
} from './store'
import { getProposal } from './api'

const OUTCOME_LABEL: Record<AgentApplyOutcome, string> = {
  updated: '已更新',
  already_up_to_date: '已是最新',
  skipped: '已跳过',
  failed: '更新失败',
}

const OUTCOME_CLASS: Record<AgentApplyOutcome, string> = {
  updated: 'text-signal-ok',
  already_up_to_date: 'text-signal-ok',
  skipped: 'text-ink-2',
  failed: 'text-signal-bad',
}

const OUTCOME_ORDER: AgentApplyOutcome[] = ['updated', 'already_up_to_date', 'skipped', 'failed']

/**
 * 更新提议动作卡片（docs/AGENT.md §4.3）。
 *
 * 卡片只负责「展示清单 + 用户点击后才启动现有 apply 任务」：
 * 服务端会重新校验每个 id 此刻是否可执行，不绕过改写告警 / 脏工作区 / 归档等闸门；
 * 逐项四类结果回写到消息 meta.proposal.results，完成后触发清单数据刷新。
 */
export function ProposalCard({ message }: { message: AgentMessage }) {
  const qc = useQueryClient()
  const [applying, setApplying] = useState(false)
  const [following, setFollowing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sessionBusy = useAgentStore((s) => s.activeRuns[message.sessionId] != null)
  const proposal = getProposal(message)
  const status = proposal?.status ?? null

  // 任务收尾后卡片状态变为 done：刷新清单 / 详情 / 状态
  useEffect(() => {
    if (status === 'done') invalidateRepoState(qc)
  }, [status, qc])

  // running 期间轮询这条消息：服务端在 apply 任务收尾回调里回写结果
  useEffect(() => {
    if (status !== 'running') return
    const timer = setInterval(() => {
      void refreshAgentMessageAction(message.sessionId, message.id).catch(() => {
        // 轮询失败不打断，下一轮再试
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [status, message.sessionId, message.id])

  if (!proposal) return null

  const apply = async () => {
    setApplying(true)
    setError(null)
    try {
      await applyAgentProposalAction(message.id)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '启动更新失败')
    } finally {
      setApplying(false)
    }
  }

  const followUp = async () => {
    if (!proposal || following || sessionBusy) return
    setFollowing(true)
    setError(null)
    try {
      const ok = await sendAgentMessageAction(message.sessionId, buildFollowUpMessage(proposal))
      if (!ok) {
        setError(useAgentStore.getState().sendErrors[message.sessionId] ?? '发送失败，请重试')
      }
    } finally {
      setFollowing(false)
    }
  }

  return (
    <section className="agent-card" aria-label="更新提议">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] font-semibold text-ink">更新提议（{proposal.items.length} 个仓库）</p>
        {proposal.status === 'done' ? (
          <span className="text-[12px] text-ink-3">已处理</span>
        ) : proposal.status === 'running' ? (
          <span className="text-[12px] text-ink-2">正在更新…</span>
        ) : null}
      </div>

      <ul className="mt-2 flex flex-col gap-1.5">
        {proposal.items.map((item) => (
          <li key={item.projectId} className="text-[13px] leading-[1.55]">
            <span className="font-medium text-ink">{item.name}</span>
            <span className="ml-2 text-ink-2">{item.reason}</span>
          </li>
        ))}
      </ul>

      {proposal.skipped.length > 0 ? (
        <p className="mt-2 text-[12px] leading-[1.55] text-ink-3">
          未包含 {proposal.skipped.length} 个：
          {proposal.skipped.map((s) => `${s.name ?? `#${s.projectId}`}（${s.reason}）`).join('；')}
        </p>
      ) : null}

      {proposal.results && proposal.results.length > 0 ? (
        <div className="mt-3 border-t border-line-soft pt-2">
          <p className="text-[12.5px] font-medium leading-[1.55] text-ink">
            {summarizeProposalResults(proposal.results)}
          </p>
          <ul className="mt-1.5 flex flex-col gap-1">
            {proposal.results.map((result) => (
              <li key={result.projectId} className="text-[12.5px] leading-[1.55]">
                <span className="text-ink">{result.name}</span>
                <span className={`ml-2 font-medium ${OUTCOME_CLASS[result.outcome]}`}>
                  {OUTCOME_LABEL[result.outcome]}
                </span>
                {result.reason ? <span className="ml-2 text-ink-3">{result.reason}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {error ? (
        <div className="mt-2">
          <ErrorNote message={error} />
        </div>
      ) : null}

      {proposal.status === 'pending' ? (
        <div className="mt-3">
          <Button variant="primary" disabled={applying} onClick={() => void apply()}>
            {applying ? '正在启动…' : `更新这 ${proposal.items.length} 个`}
          </Button>
          <p className="mt-1.5 text-[11.5px] text-ink-3">
            点击后会重新校验每个仓库，并走现有更新闸门（改写告警 / 脏工作区 / 归档等）。
          </p>
        </div>
      ) : null}

      {proposal.status === 'done' ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={following || sessionBusy} onClick={() => void followUp()}>
            {following ? '发送中…' : '继续分析'}
          </Button>
          <span className="text-[11.5px] text-ink-3">
            {sessionBusy ? 'Agent 正在运行…' : '让 Agent 总结这次结果，并看看还有哪些仓库可以更新'}
          </span>
        </div>
      ) : null}
    </section>
  )
}

function summarizeProposalResults(results: AgentProposalResult[]): string {
  const counts: Record<AgentApplyOutcome, number> = {
    updated: 0,
    already_up_to_date: 0,
    skipped: 0,
    failed: 0,
  }
  for (const result of results) counts[result.outcome] += 1
  if (counts.updated === results.length) {
    return `都处理完了：${results.length} 个仓库已更新。`
  }
  if (counts.failed === results.length) {
    return `本次没有成功更新：${results.length} 个仓库更新失败，原因见下方。`
  }
  const parts = OUTCOME_ORDER.filter((outcome) => counts[outcome] > 0).map(
    (outcome) => `${OUTCOME_LABEL[outcome]} ${counts[outcome]} 个`,
  )
  const suffix = counts.failed > 0 ? '失败原因见下方。' : ''
  return `处理完成：${parts.join('，')}。${suffix}`
}

function buildFollowUpMessage(proposal: AgentProposalMeta): string {
  const results = proposal.results ?? []
  const lines = ['我已经执行了上面的更新提议。']
  for (const outcome of OUTCOME_ORDER) {
    const rows = results.filter((result) => result.outcome === outcome)
    if (rows.length === 0) continue
    lines.push(
      `${OUTCOME_LABEL[outcome]}（${rows.length} 个）：` +
        rows.map((row) => (row.reason ? `${row.name}（${row.reason}）` : row.name)).join('、'),
    )
  }
  lines.push(
    '请结合当前本机仓库信息，简洁总结这次更新结果；如果有失败，说明原因和建议；再告诉我现在还有哪些仓库可以更新。',
  )
  return lines.join('\n')
}
