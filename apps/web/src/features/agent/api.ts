import type {
  AgentMessage,
  AgentProposalMeta,
  AgentSession,
  AgentSessionListItem,
} from '@roost/core'
import { api } from '@/lib/api'

/** Agent 对话的线上契约封装：所有地址统一走 `api`（内部 `apiUrl()`） */

export interface AgentSessionDetail {
  session: AgentSessionListItem
  messages: AgentMessage[]
  activeRun: { id: string } | null
}

export interface AgentApplyResponse {
  task: { id: string; kind: 'apply'; status: string } | null
  message: AgentMessage
}

export function fetchAgentSessions() {
  return api.get<{ sessions: AgentSessionListItem[] }>('/agent/sessions')
}

export function createAgentSession(title?: string) {
  return api.post<{ session: AgentSession }>('/agent/sessions', title ? { title } : {})
}

export function renameAgentSession(id: number, title: string) {
  return api.patch<{ session: AgentSession }>(`/agent/sessions/${id}`, { title })
}

export function deleteAgentSession(id: number) {
  return api.del<{ deleted: boolean }>(`/agent/sessions/${id}`)
}

export function fetchAgentSessionDetail(id: number) {
  return api.get<AgentSessionDetail>(`/agent/sessions/${id}/messages`)
}

export function postAgentMessage(sessionId: number, content: string) {
  return api.post<{ runId: string; sessionId: number }>(
    `/agent/sessions/${sessionId}/messages`,
    { content },
  )
}

export function stopAgentRun(runId: string) {
  return api.post<{ stopped: boolean }>(`/agent/runs/${encodeURIComponent(runId)}/stop`, {})
}

export function fetchAgentMessage(messageId: number) {
  return api.get<{ message: AgentMessage }>(`/agent/messages/${messageId}`)
}

export function applyAgentProposal(messageId: number) {
  return api.post<AgentApplyResponse>(`/agent/messages/${messageId}/apply`, {})
}

export function getProposal(message: AgentMessage): AgentProposalMeta | null {
  const raw = message.meta?.proposal
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const candidate = raw as Partial<AgentProposalMeta>
  if (!Array.isArray(candidate.items)) return null
  return {
    items: candidate.items,
    skipped: Array.isArray(candidate.skipped) ? candidate.skipped : [],
    status:
      candidate.status === 'running' || candidate.status === 'done' ? candidate.status : 'pending',
    results: Array.isArray(candidate.results) ? candidate.results : null,
  }
}
