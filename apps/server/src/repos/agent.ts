import type { DB } from '../db/index.ts'
import {
  AGENT_DEFAULT_TITLE,
  AGENT_TITLE_LIMIT,
  AGENT_TITLE_MAX_CHARS,
  type AgentMessage,
  type AgentMessageKind,
  type AgentMessageRole,
  type AgentMessageStatus,
  type AgentSession,
  type AgentToolCall,
} from '@roost/core'

/**
 * Agent 会话与消息仓储（迁移 011，见 docs/AGENT.md）。
 *
 * 只负责落库与读出，不跑模型、不碰 git；运行状态（哪个会话正在跑）在
 * `lib/agent/runs.ts` 的内存里，不进库。
 */

interface SessionRow {
  id: number
  title: string
  created_at: string
  updated_at: string
}

interface MessageRow {
  id: number
  session_id: number
  role: string
  kind: string
  content: string
  tool_call_id: string | null
  tool_name: string | null
  tool_calls_json: string | null
  status: string
  error: string | null
  meta_json: string | null
  created_at: string
  updated_at: string
}

function nowIso(): string {
  return new Date().toISOString()
}

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function toSession(row: SessionRow): AgentSession {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toMessage(row: MessageRow): AgentMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as AgentMessageRole,
    kind: row.kind as AgentMessageKind,
    content: row.content,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    toolCalls: parseJson<AgentToolCall[]>(row.tool_calls_json),
    status: row.status as AgentMessageStatus,
    error: row.error,
    meta: parseJson<Record<string, unknown>>(row.meta_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** 首条用户消息 → 会话标题：压空白、按字符截断到约 24 字，超长补省略号。 */
export function deriveSessionTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed === '') return AGENT_DEFAULT_TITLE
  const chars = Array.from(collapsed)
  if (chars.length <= AGENT_TITLE_MAX_CHARS) return collapsed
  return `${chars.slice(0, AGENT_TITLE_MAX_CHARS).join('')}…`
}

export function listSessions(db: DB): AgentSession[] {
  const rows = db
    .prepare('SELECT * FROM agent_sessions ORDER BY updated_at DESC, id DESC')
    .all() as SessionRow[]
  return rows.map(toSession)
}

export function getSession(db: DB, id: number): AgentSession | null {
  const row = db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(id) as SessionRow | undefined
  return row ? toSession(row) : null
}

export function createSession(db: DB, title?: string): AgentSession {
  const now = nowIso()
  const normalized = (title ?? '').replace(/\s+/g, ' ').trim()
  const safeTitle =
    normalized === ''
      ? AGENT_DEFAULT_TITLE
      : Array.from(normalized).slice(0, AGENT_TITLE_LIMIT).join('')
  const info = db
    .prepare('INSERT INTO agent_sessions (title, created_at, updated_at) VALUES (?, ?, ?)')
    .run(safeTitle, now, now)
  return getSession(db, Number(info.lastInsertRowid))!
}

/** 重命名只改标题，不改变「最近更新」排序（最近更新由消息活动决定）。 */
export function renameSession(db: DB, id: number, title: string): AgentSession | null {
  const normalized = title.replace(/\s+/g, ' ').trim()
  if (normalized === '') return null
  const clipped = Array.from(normalized).slice(0, AGENT_TITLE_LIMIT).join('')
  const info = db.prepare('UPDATE agent_sessions SET title = ? WHERE id = ?').run(clipped, id)
  if (info.changes === 0) return null
  return getSession(db, id)
}

/** 永久删除会话；消息由外键 ON DELETE CASCADE 一并清掉。 */
export function deleteSession(db: DB, id: number): boolean {
  return db.prepare('DELETE FROM agent_sessions WHERE id = ?').run(id).changes > 0
}

export interface AddAgentMessageInput {
  sessionId: number
  role: AgentMessageRole
  kind?: AgentMessageKind
  content?: string
  toolCallId?: string | null
  toolName?: string | null
  toolCalls?: AgentToolCall[] | null
  status?: AgentMessageStatus
  error?: string | null
  meta?: Record<string, unknown> | null
}

/**
 * 追加一条消息，并在同一事务里推进会话的 `updated_at`。
 * 首条用户消息会按内容生成标题（仅当会话仍是默认标题时，手动重命名不会被覆盖）。
 */
export function addMessage(db: DB, input: AddAgentMessageInput): AgentMessage {
  const now = nowIso()
  const tx = db.transaction((): number => {
    const session = db.prepare('SELECT id, title FROM agent_sessions WHERE id = ?').get(input.sessionId) as
      | { id: number; title: string }
      | undefined
    if (!session) throw new Error(`会话不存在：${input.sessionId}`)

    const info = db
      .prepare(
        `INSERT INTO agent_messages (
          session_id, role, kind, content, tool_call_id, tool_name, tool_calls_json,
          status, error, meta_json, created_at, updated_at
        ) VALUES (
          @sessionId, @role, @kind, @content, @toolCallId, @toolName, @toolCallsJson,
          @status, @error, @metaJson, @createdAt, @updatedAt
        )`,
      )
      .run({
        sessionId: input.sessionId,
        role: input.role,
        kind: input.kind ?? 'text',
        content: input.content ?? '',
        toolCallId: input.toolCallId ?? null,
        toolName: input.toolName ?? null,
        toolCallsJson: input.toolCalls == null ? null : JSON.stringify(input.toolCalls),
        status: input.status ?? 'done',
        error: input.error ?? null,
        metaJson: input.meta == null ? null : JSON.stringify(input.meta),
        createdAt: now,
        updatedAt: now,
      })
    const id = Number(info.lastInsertRowid)

    let title = session.title
    if (input.role === 'user' && (title === AGENT_DEFAULT_TITLE || title.trim() === '')) {
      const prior = db
        .prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE session_id = ? AND role = 'user' AND id <> ?")
        .get(input.sessionId, id) as { n: number }
      if (prior.n === 0) title = deriveSessionTitle(input.content ?? '')
    }
    db.prepare('UPDATE agent_sessions SET title = ?, updated_at = ? WHERE id = ?').run(
      title,
      now,
      input.sessionId,
    )
    return id
  })
  const id = tx()
  return getMessage(db, id)!
}

export function getMessage(db: DB, id: number): AgentMessage | null {
  const row = db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as MessageRow | undefined
  return row ? toMessage(row) : null
}

export function listMessages(db: DB, sessionId: number): AgentMessage[] {
  const rows = db
    .prepare('SELECT * FROM agent_messages WHERE session_id = ? ORDER BY id ASC')
    .all(sessionId) as MessageRow[]
  return rows.map(toMessage)
}

export interface UpdateAgentMessagePatch {
  content?: string
  kind?: AgentMessageKind
  toolCallId?: string | null
  toolName?: string | null
  toolCalls?: AgentToolCall[] | null
  status?: AgentMessageStatus
  error?: string | null
  meta?: Record<string, unknown> | null
}

/** 按字段更新一条消息（流式正文、工具结果、状态、提案 meta）；没有变化返回 null。 */
export function updateMessage(
  db: DB,
  id: number,
  patch: UpdateAgentMessagePatch,
): AgentMessage | null {
  const sets: string[] = []
  const params: Record<string, unknown> = { id, updatedAt: nowIso() }
  const add = (column: string, key: string, value: unknown) => {
    sets.push(`${column} = @${key}`)
    params[key] = value
  }
  if (patch.content !== undefined) add('content', 'content', patch.content)
  if (patch.kind !== undefined) add('kind', 'kind', patch.kind)
  if (patch.toolCallId !== undefined) add('tool_call_id', 'toolCallId', patch.toolCallId)
  if (patch.toolName !== undefined) add('tool_name', 'toolName', patch.toolName)
  if (patch.toolCalls !== undefined) {
    add('tool_calls_json', 'toolCallsJson', patch.toolCalls === null ? null : JSON.stringify(patch.toolCalls))
  }
  if (patch.status !== undefined) add('status', 'status', patch.status)
  if (patch.error !== undefined) add('error', 'error', patch.error)
  if (patch.meta !== undefined) {
    add('meta_json', 'metaJson', patch.meta === null ? null : JSON.stringify(patch.meta))
  }
  if (sets.length === 0) return getMessage(db, id)
  sets.push('updated_at = @updatedAt')
  const info = db.prepare(`UPDATE agent_messages SET ${sets.join(', ')} WHERE id = @id`).run(params)
  if (info.changes === 0) return null
  return getMessage(db, id)
}

/**
 * 服务启动时调用：把上次进程崩溃 / 被杀时仍处于 `streaming` 的回答标为 `interrupted`。
 * 已产生的半截正文保留，前端可提示「已中断」并允许重发。
 */
export function markInterruptedStreaming(db: DB): number {
  const now = nowIso()
  return db
    .prepare("UPDATE agent_messages SET status = 'interrupted', updated_at = ? WHERE status = 'streaming'")
    .run(now).changes
}
