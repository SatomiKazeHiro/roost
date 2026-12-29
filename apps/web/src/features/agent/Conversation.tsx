import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, Loader2 } from 'lucide-react'
import { AGENT_CONTEXT_CHAR_BUDGET, type AgentMessage } from '@roost/core'
import { Button, ErrorNote, Textarea } from '@/components/ui'
import { formatMessageTime, formatRelative } from '@/lib/format'
import { MarkdownBody } from '@/features/readme/MarkdownBody'
import { ContextRing } from './ContextRing'
import { ProposalCard } from './ProposalCard'
import { getProposal } from './api'
import { estimateAgentContextUsage, type AgentContextUsage } from './contextUsage'
import {
  loadAgentSessionDetail,
  sendAgentMessageAction,
  stopAgentRunAction,
  useAgentStore,
} from './store'

/** 一段会话：消息区 + 输入区。运行中只留「停止」，停止后已生成的半截回复保留并标「已停止」。 */
export function Conversation({
  sessionId,
  contextBudget,
}: {
  sessionId: number
  contextBudget?: number
}) {
  const session = useAgentStore((s) => s.sessions.find((item) => item.id === sessionId) ?? null)
  const messages = useAgentStore((s) => s.messagesBySession[sessionId] ?? EMPTY_MESSAGES)
  const loaded = useAgentStore((s) => s.loadedSessions[sessionId] === true)
  const loading = useAgentStore((s) => s.loadingSessions[sessionId] === true)
  const sessionError = useAgentStore((s) => s.sessionErrors[sessionId] ?? null)
  const activeRunId = useAgentStore((s) => s.activeRuns[sessionId] ?? null)
  const streamError = useAgentStore((s) => s.streamErrors[sessionId] ?? null)
  const turnError = useAgentStore((s) => s.turnErrors[sessionId] ?? null)
  const sendError = useAgentStore((s) => s.sendErrors[sessionId] ?? null)
  const running = activeRunId !== null
  const scrollRef = useRef<HTMLDivElement>(null)
  const [resending, setResending] = useState(false)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages])

  const toolArgs = useMemo(() => {
    const map = new Map<string, string>()
    for (const message of messages) {
      if (message.role !== 'assistant' || !message.toolCalls) continue
      for (const call of message.toolCalls) map.set(call.id, call.arguments)
    }
    return map
  }, [messages])

  const turns = useMemo(() => groupTurns(messages), [messages])
  // 只给每轮最终回复（最后一条可见且无 tool_calls 的 assistant 消息）挂时间，
  // 工具调用前的过程说明不单独显示时间。
  const assistantTimeIds = useMemo(() => {
    const ids = new Set<number>()
    for (const entries of turns) {
      let last: AgentMessage | null = null
      for (const { message } of entries) {
        if (message.role !== 'assistant') continue
        if (message.content === '' && message.status !== 'streaming' && message.status !== 'error') {
          continue
        }
        last = message
      }
      if (last && (!last.toolCalls || last.toolCalls.length === 0)) ids.add(last.id)
    }
    return ids
  }, [turns])
  const contextUsage = useMemo(
    () => estimateAgentContextUsage(messages, contextBudget ?? AGENT_CONTEXT_CHAR_BUDGET),
    [messages, contextBudget],
  )

  const resend = async (content: string) => {
    if (running || resending || content.trim() === '') return
    setResending(true)
    await sendAgentMessageAction(sessionId, content)
    setResending(false)
  }

  if (!loaded) {
    if (sessionError) {
      return (
        <div className="p-5">
          <ErrorNote message={sessionError} />
          <div className="mt-2">
            <Button size="sm" onClick={() => void loadAgentSessionDetail(sessionId)}>
              重试
            </Button>
          </div>
        </div>
      )
    }
    return <p className="p-5 font-mono text-[12px] text-ink-3">{loading ? '加载中…' : '…'}</p>
  }

  const renderEntry = ({ message, index }: TurnEntry) => {
    if (message.role === 'user') {
      const time = formatMessageTime(message.createdAt)
      return (
        <div key={message.id} className="agent-msg agent-msg-user">
          <div className="agent-bubble-user whitespace-pre-wrap">{message.content}</div>
          {time ? (
            <time className="agent-msg-time" dateTime={message.createdAt}>
              {time}
            </time>
          ) : null}
        </div>
      )
    }
    if (message.role === 'tool') {
      if (isProposalMessage(message)) {
        return <ProposalCard key={message.id} message={message} />
      }
      return (
        <ToolStep
          key={message.id}
          message={message}
          args={message.toolCallId ? toolArgs.get(message.toolCallId) : undefined}
        />
      )
    }
    // assistant
    const previousUser = findPreviousUserContent(messages, index)
    const showResend =
      previousUser !== null &&
      (message.status === 'stopped' ||
        message.status === 'interrupted' ||
        message.status === 'error')
    if (message.content === '' && message.status !== 'streaming' && message.status !== 'error') {
      return null
    }
    const time = assistantTimeIds.has(message.id) ? formatMessageTime(message.createdAt) : ''
    return (
      <div key={message.id} className="agent-msg agent-msg-assistant">
        {message.content !== '' ? (
          <MarkdownBody>{message.content}</MarkdownBody>
        ) : message.status === 'streaming' ? (
          <p className="text-[13px] text-ink-3">正在思考…</p>
        ) : null}
        {message.status === 'stopped' ? (
          <p className="agent-status-note">
            已停止
            <span className="text-ink-3">（已生成的半截回复已保留）</span>
          </p>
        ) : null}
        {message.status === 'interrupted' ? (
          <p className="agent-status-note">
            已中断
            <span className="text-ink-3">（服务重启时回答尚未完成）</span>
          </p>
        ) : null}
        {message.status === 'error' ? (
          <p role="alert" className="mt-1 text-[13px] text-signal-bad">
            {message.error ?? '模型请求失败'}
          </p>
        ) : null}
        {showResend ? (
          <div className="mt-1.5">
            <Button
              size="sm"
              disabled={running || resending}
              onClick={() => void resend(previousUser)}
            >
              {resending ? '重发中…' : '重发'}
            </Button>
          </div>
        ) : null}
        {time ? (
          <time className="agent-msg-time" dateTime={message.createdAt}>
            {time}
          </time>
        ) : null}
      </div>
    )
  }

  return (
    <section className="agent-main" aria-label="对话">
      <header className="agent-main-head">
        <div className="agent-main-title">
          <h1 className="truncate text-[14px] font-semibold text-ink">{session?.title ?? '新对话'}</h1>
          <p className="agent-main-sub">
            全局会话{session ? ` / ${formatRelative(session.updatedAt)}` : ''}
          </p>
        </div>
        {running ? (
          <span className="inline-flex items-center gap-1 text-[12px] text-ink-2">
            <Loader2 size={12} className="animate-spin" aria-hidden />
            运行中
          </span>
        ) : null}
      </header>

      <div ref={scrollRef} className="agent-messages">
        {messages.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-ink-3">
            发一条消息开始对话，例如：「哪些仓库推荐更新？」或「找一下和部署有关的项目」。
          </p>
        ) : null}
        <div className="agent-messages-inner">
          {turns.map((entries, turnIndex) => {
            const contentEntries = entries.filter((entry) => !isProposalMessage(entry.message))
            const proposalEntries = entries.filter((entry) => isProposalMessage(entry.message))
            const units = groupToolUnits(contentEntries)
            return (
              <div key={entries[0]?.message.id ?? `turn-${turnIndex}`} className="agent-turn">
                {units.map((unit) =>
                  unit.kind === 'entry' ? (
                    renderEntry(unit.entry)
                  ) : unit.entries.length >= TOOL_GROUP_THRESHOLD ? (
                    <ToolGroup
                      key={`tools-${unit.entries[0]!.message.id}`}
                      entries={unit.entries}
                      toolArgs={toolArgs}
                    />
                  ) : (
                    unit.entries.map(renderEntry)
                  ),
                )}
                {proposalEntries.map(renderEntry)}
              </div>
            )
          })}
          {resending && !running ? (
            <p className="text-[12px] text-ink-3">正在重发…</p>
          ) : null}
        </div>
      </div>

      <div className="agent-composer">
        <div className="agent-composer-inner">
          {streamError ? (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <ErrorNote message={streamError} />
              <Button size="sm" onClick={() => void loadAgentSessionDetail(sessionId)}>
                重新连接
              </Button>
            </div>
          ) : null}
          {sendError ? (
            <div className="mb-2">
              <ErrorNote message={sendError} />
            </div>
          ) : null}
          {turnError ? (
            <div className="mb-2">
              <ErrorNote message={`本轮失败：${turnError}`} />
            </div>
          ) : null}
          <AgentComposer
            running={running}
            onSend={(content) => sendAgentMessageAction(sessionId, content)}
            onStop={() => stopAgentRunAction(sessionId)}
            contextUsage={contextUsage}
          />
        </div>
      </div>
    </section>
  )
}

const EMPTY_MESSAGES: AgentMessage[] = []

interface TurnEntry {
  message: AgentMessage
  index: number
}

/** 按用户消息切分对话轮次，供卡片在同一轮末尾统一展示。 */
function groupTurns(messages: AgentMessage[]): TurnEntry[][] {
  const turns: TurnEntry[][] = []
  let current: TurnEntry[] = []
  messages.forEach((message, index) => {
    if (message.role === 'user' && current.length > 0) {
      turns.push(current)
      current = []
    }
    current.push({ message, index })
  })
  if (current.length > 0) turns.push(current)
  return turns
}

function isProposalMessage(message: AgentMessage): boolean {
  return message.role === 'tool' && message.kind === 'proposal' && getProposal(message) !== null
}

const TOOL_GROUP_THRESHOLD = 3

type TurnUnit =
  | { kind: 'entry'; entry: TurnEntry }
  | { kind: 'tools'; entries: TurnEntry[] }

function isToolStepMessage(message: AgentMessage): boolean {
  return message.role === 'tool' && !isProposalMessage(message)
}

/** 与 renderEntry 的 assistant 隐藏条件保持一致：空内容的普通助手消息不占位，也不打断工具分组。 */
function isInvisibleAssistant(message: AgentMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.content === '' &&
    message.status !== 'streaming' &&
    message.status !== 'error'
  )
}

/** 把同一段连续的工具步骤合并成组；有可见助手正文时打断，保持原有阅读顺序。 */
function groupToolUnits(entries: TurnEntry[]): TurnUnit[] {
  const units: TurnUnit[] = []
  for (const entry of entries) {
    const message = entry.message
    if (isInvisibleAssistant(message)) continue
    if (isToolStepMessage(message)) {
      const last = units[units.length - 1]
      if (last?.kind === 'tools') last.entries.push(entry)
      else units.push({ kind: 'tools', entries: [entry] })
    } else {
      units.push({ kind: 'entry', entry })
    }
  }
  return units
}

function findPreviousUserContent(messages: AgentMessage[], assistantIndex: number): string | null {
  for (let i = assistantIndex - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === 'user') return message.content
  }
  return null
}

function prettyContent(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
      return text
    }
  }
  return text
}

/** 同一轮工具步骤较多（≥3 个）时，合并成一个默认折叠的区域。 */
function ToolGroup({
  entries,
  toolArgs,
}: {
  entries: TurnEntry[]
  toolArgs: Map<string, string>
}) {
  const failedCount = entries.filter(
    ({ message }) => message.status === 'error' || message.error !== null,
  ).length
  const runningCount = entries.filter(({ message }) => message.status === 'streaming').length
  return (
    <details className="agent-tool-group">
      <summary className="agent-tool-summary">
        <span className="min-w-0 truncate font-medium">{entries.length} 次工具调用</span>
        {failedCount > 0 ? (
          <span className="shrink-0 text-signal-bad">失败 {failedCount} 个</span>
        ) : runningCount > 0 ? (
          <span className="shrink-0 text-ink-3">进行中…</span>
        ) : (
          <span className="shrink-0 text-ink-3">详情</span>
        )}
      </summary>
      <div className="agent-tool-group-body">
        {entries.map(({ message }) => (
          <ToolStep
            key={message.id}
            message={message}
            args={message.toolCallId ? toolArgs.get(message.toolCallId) : undefined}
          />
        ))}
      </div>
    </details>
  )
}

/** 工具步骤：可折叠一行摘要（工具名 + 关键参数，如「搜索记录：部署」），失败标红。 */
function ToolStep({ message, args }: { message: AgentMessage; args?: string }) {
  const summary =
    typeof message.meta?.summary === 'string' && message.meta.summary !== ''
      ? message.meta.summary
      : (message.toolName ?? '工具调用')
  const failed = message.status === 'error' || message.error !== null
  const running = message.status === 'streaming'
  const StatusIcon = failed ? AlertTriangle : running ? Loader2 : Check
  return (
    <details className={`agent-tool ${failed ? 'agent-tool-error' : ''}`}>
      <summary className="agent-tool-summary">
        <span className="agent-tool-summary-left">
          <StatusIcon
            size={13}
            className={`agent-tool-icon ${running ? 'animate-spin' : ''} ${failed ? 'agent-tool-icon-error' : ''}`}
            aria-hidden
          />
          <span className="min-w-0 truncate font-medium">{summary}</span>
        </span>
        {failed ? (
          <span className="shrink-0 text-signal-bad">失败</span>
        ) : running ? (
          <span className="shrink-0 text-ink-3">进行中…</span>
        ) : (
          <span className="shrink-0 text-ink-3">详情</span>
        )}
      </summary>
      <div className="agent-tool-body">
        {args ? (
          <>
            <p className="agent-tool-label">参数</p>
            <pre>{prettyContent(args)}</pre>
          </>
        ) : null}
        {message.error ? (
          <>
            <p className="agent-tool-label text-signal-bad">错误</p>
            <pre className="text-signal-bad">{message.error}</pre>
          </>
        ) : null}
        {message.content ? (
          <>
            <p className="agent-tool-label">结果</p>
            <pre>{prettyContent(message.content)}</pre>
          </>
        ) : null}
      </div>
    </details>
  )
}

export function AgentComposer({
  running,
  onSend,
  onStop,
  placeholder,
  contextUsage,
}: {
  running: boolean
  onSend: (content: string) => Promise<boolean>
  onStop?: () => Promise<void>
  placeholder?: string
  contextUsage?: AgentContextUsage
}) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)

  useEffect(() => {
    if (!running) setStopping(false)
  }, [running])

  const send = async () => {
    const content = text.trim()
    if (content === '' || running || sending) return
    setSending(true)
    const ok = await onSend(content)
    if (ok) setText('')
    setSending(false)
  }

  const stop = async () => {
    if (stopping || !running || !onStop) return
    setStopping(true)
    await onStop()
  }

  return (
    <div className="agent-composer-box">
      <Textarea
        aria-label="给 Agent 发消息"
        rows={2}
        className="min-h-[3.75rem] max-h-40"
        placeholder={
          running ? 'Agent 正在回答…' : (placeholder ?? '问点什么，比如：哪些仓库推荐更新？')
        }
        value={text}
        disabled={running || sending}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void send()
          }
        }}
      />
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="text-[11.5px] text-ink-3">
          {running ? '正在回答… 停止后已生成的半截回复会保留' : 'Enter 发送，Shift+Enter 换行'}
        </span>
        <div className="flex items-center gap-2">
          {contextUsage ? <ContextRing usage={contextUsage} /> : null}
          {running ? (
            <Button variant="danger" disabled={stopping} onClick={() => void stop()}>
              {stopping ? '正在停止…' : '停止'}
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={text.trim() === '' || sending}
              onClick={() => void send()}
            >
              {sending ? '发送中…' : '发送'}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
