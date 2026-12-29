/**
 * Agent 对话（docs/AGENT.md）的共享类型与上限。
 *
 * 放在 core 是因为前端要渲染会话 / 消息 / 工具步骤 / 提议卡片，服务端要落库；
 * 两边读同一份形状与数字，避免各写一份后漂开。
 */

/** 新建会话 / 用户没给标题时的默认标题 */
export const AGENT_DEFAULT_TITLE = '新对话'
/** 首条用户消息截断成标题时的字数（按字符计，含省略号前的部分） */
export const AGENT_TITLE_MAX_CHARS = 24
/** 手动重命名时标题的最大长度 */
export const AGENT_TITLE_LIMIT = 100

/** 单轮用户消息最多触发几次模型调用 / 工具往返，超限停下并说明 */
export const AGENT_MAX_MODEL_CALLS = 10
/**
 * 发给模型的会话历史字符预算默认值（从最新消息往前装）。
 * 约 20 万字符：常见 128K 上下文模型留出系统提示、仓库总表与输出余量；
 * 32K/64K 模型建议在设置里调低，200K+ 模型可调高。
 */
export const AGENT_CONTEXT_CHAR_BUDGET = 200_000
/** 上下文预算可配置的最小值（字符） */
export const AGENT_CONTEXT_CHAR_BUDGET_MIN = 20_000
/** 上下文预算可配置的最大值（字符） */
export const AGENT_CONTEXT_CHAR_BUDGET_MAX = 2_000_000
/**
 * 历史上下文达到配置预算的这个百分比时，开始省略最旧的完整对话轮次。
 * 留出约 10% 余量，避免贴近模型上下文上限；最新一轮始终保留。
 */
export const AGENT_CONTEXT_COMPRESS_PERCENT = 90
/** 配置的字符预算换算成实际可用于历史的压缩阈值（向下取整） */
export function agentContextCompressLimit(budgetChars: number): number {
  const budget = Math.max(1, Math.round(budgetChars))
  return Math.max(1, Math.floor((budget * AGENT_CONTEXT_COMPRESS_PERCENT) / 100))
}
/** 单条工具结果发给模型前的字符上限（超出截断并标注） */
export const AGENT_TOOL_RESULT_MAX_CHARS = 8 * 1024
/** read_readme 最多读取的字节数 */
export const AGENT_README_MAX_BYTES = 32 * 1024
/** 每轮注入的仓库总表最多行数，超出截断并注明总数 */
export const AGENT_SUMMARY_MAX_ROWS = 200

export type AgentMessageRole = 'user' | 'assistant' | 'tool'
export type AgentMessageKind = 'text' | 'tool_step' | 'proposal'
export type AgentMessageStatus = 'streaming' | 'done' | 'stopped' | 'interrupted' | 'error'

/** assistant 消息里保存的一次工具调用（与 OpenAI tool_calls 对齐，arguments 是原样 JSON 文本） */
export interface AgentToolCall {
  id: string
  name: string
  arguments: string
}

export interface AgentSession {
  id: number
  title: string
  createdAt: string
  updatedAt: string
}

/** 会话列表里的一行：多一个「是否正在运行」的指示（不同会话可并行） */
export interface AgentSessionListItem extends AgentSession {
  running: boolean
}

export type AgentRunStatus = 'done' | 'stopped' | 'error'

/** 一轮 Agent 运行推给前端的事件（服务端落库后按顺序发出；SSE 层只负责搬运） */
export type AgentRunEvent =
  | { type: 'user_message'; message: AgentMessage }
  | { type: 'assistant_start'; message: AgentMessage }
  | { type: 'assistant_delta'; messageId: number; delta: string }
  | { type: 'assistant_end'; message: AgentMessage }
  | { type: 'tool_start'; message: AgentMessage }
  | { type: 'tool_result'; message: AgentMessage }
  | { type: 'turn_end'; status: AgentRunStatus; error: string | null }

/** 更新提议卡片里的一个仓库（理由由 Agent 解释，不改变 verdict） */
export interface AgentProposalItem {
  projectId: number
  name: string
  reason: string
}

export interface AgentProposalSkipped {
  projectId: number
  name: string | null
  reason: string
}

export type AgentApplyOutcome = 'updated' | 'already_up_to_date' | 'skipped' | 'failed'

export interface AgentProposalResult {
  projectId: number
  name: string
  outcome: AgentApplyOutcome
  reason: string | null
}

/** `propose_update` 工具消息的 meta.proposal 形状：卡片渲染与执行回写共用 */
export interface AgentProposalMeta {
  items: AgentProposalItem[]
  skipped: AgentProposalSkipped[]
  status: 'pending' | 'running' | 'done'
  results: AgentProposalResult[] | null
}

export interface AgentMessage {
  id: number
  sessionId: number
  role: AgentMessageRole
  kind: AgentMessageKind
  content: string
  toolCallId: string | null
  toolName: string | null
  toolCalls: AgentToolCall[] | null
  status: AgentMessageStatus
  error: string | null
  /** 展示 / 流程附加信息（如 propose_update 的仓库清单与执行结果） */
  meta: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
}
