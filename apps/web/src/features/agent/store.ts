import { create } from 'zustand'
import type { AgentMessage, AgentSession, AgentSessionListItem } from '@roost/core'
import { ApiError, apiUrl } from '@/lib/api'
import {
  applyAgentProposal,
  createAgentSession,
  deleteAgentSession,
  fetchAgentMessage,
  fetchAgentSessionDetail,
  fetchAgentSessions,
  postAgentMessage,
  renameAgentSession,
  stopAgentRun,
  type AgentApplyResponse,
} from './api'

interface AgentState {
  sessions: AgentSessionListItem[]
  sessionsStatus: 'idle' | 'loading' | 'ready' | 'error'
  sessionsError: string | null
  messagesBySession: Record<number, AgentMessage[]>
  loadedSessions: Record<number, boolean>
  loadingSessions: Record<number, boolean>
  sessionErrors: Record<number, string | null>
  activeRuns: Record<number, string | null>
  streamErrors: Record<number, string | null>
  turnErrors: Record<number, string | null>
  sendErrors: Record<number, string | null>
  notice: string | null
  missingSessions: Record<number, boolean>
}

const initialState: AgentState = {
  sessions: [],
  sessionsStatus: 'idle',
  sessionsError: null,
  messagesBySession: {},
  loadedSessions: {},
  loadingSessions: {},
  sessionErrors: {},
  activeRuns: {},
  streamErrors: {},
  turnErrors: {},
  sendErrors: {},
  notice: null,
  missingSessions: {},
}

const LAST_SESSION_KEY = 'roost.agent.lastSessionId'

export function readLastAgentSessionId(): number | null {
  try {
    const raw = window.localStorage.getItem(LAST_SESSION_KEY)
    if (raw === null) return null
    const id = Number(raw)
    return Number.isInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

export function rememberAgentSession(id: number | null): void {
  try {
    if (id === null) window.localStorage.removeItem(LAST_SESSION_KEY)
    else window.localStorage.setItem(LAST_SESSION_KEY, String(id))
  } catch {
    // 隐私模式等场景下忽略持久化失败
  }
}

export function setAgentNotice(notice: string | null): void {
  useAgentStore.setState({ notice })
}

export function clearAgentNotice(): void {
  useAgentStore.setState({ notice: null })
}

export const useAgentStore = create<AgentState>(() => ({ ...initialState }))

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback
}

function sortSessions(sessions: AgentSessionListItem[]): AgentSessionListItem[] {
  return [...sessions].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : b.id - a.id))
}

function upsertSessionInState(session: AgentSession & { running?: boolean }) {
  useAgentStore.setState((state) => {
    const existing = state.sessions.find((s) => s.id === session.id)
    const merged: AgentSessionListItem = {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      running: session.running ?? existing?.running ?? false,
    }
    const rest = state.sessions.filter((s) => s.id !== session.id)
    return { sessions: sortSessions([merged, ...rest]) }
  })
}

function upsertMessageInState(sessionId: number, message: AgentMessage) {
  useAgentStore.setState((state) => {
    const list = state.messagesBySession[sessionId] ?? []
    const index = list.findIndex((m) => m.id === message.id)
    const next =
      index >= 0
        ? list.map((m) => (m.id === message.id ? message : m))
        : [...list, message].sort((a, b) => a.id - b.id)
    return {
      messagesBySession: { ...state.messagesBySession, [sessionId]: next },
      loadedSessions: { ...state.loadedSessions, [sessionId]: true },
    }
  })
}

function setSessionError(sessionId: number, error: string | null) {
  useAgentStore.setState((state) => ({
    sessionErrors: { ...state.sessionErrors, [sessionId]: error },
  }))
}

function patchSessionState(
  patch: Pick<Partial<AgentState>, 'activeRuns' | 'streamErrors' | 'turnErrors' | 'sendErrors'>,
) {
  useAgentStore.setState((state) => {
    const next: Partial<AgentState> = {}
    if (patch.activeRuns) next.activeRuns = { ...state.activeRuns, ...patch.activeRuns }
    if (patch.streamErrors) next.streamErrors = { ...state.streamErrors, ...patch.streamErrors }
    if (patch.turnErrors) next.turnErrors = { ...state.turnErrors, ...patch.turnErrors }
    if (patch.sendErrors) next.sendErrors = { ...state.sendErrors, ...patch.sendErrors }
    return next
  })
}

export async function loadAgentSessions(): Promise<void> {
  useAgentStore.setState({ sessionsStatus: 'loading', sessionsError: null })
  try {
    const { sessions } = await fetchAgentSessions()
    useAgentStore.setState({ sessions: sortSessions(sessions), sessionsStatus: 'ready' })
  } catch (error) {
    useAgentStore.setState({
      sessionsStatus: 'error',
      sessionsError: errorMessage(error, '读不到会话列表'),
    })
  }
}

/** 静默刷新会话列表（标题 / updatedAt / running 指示） */
export async function refreshAgentSessions(): Promise<void> {
  try {
    const { sessions } = await fetchAgentSessions()
    useAgentStore.setState({ sessions: sortSessions(sessions), sessionsStatus: 'ready' })
  } catch {
    // 静默刷新失败不打断当前对话
  }
}

export async function loadAgentSessionDetail(
  sessionId: number,
  options: { silent?: boolean } = {},
): Promise<void> {
  const before = useAgentStore.getState()
  if (before.loadingSessions[sessionId]) return
  useAgentStore.setState((state) => ({
    loadingSessions: { ...state.loadingSessions, [sessionId]: true },
    sessionErrors: { ...state.sessionErrors, [sessionId]: options.silent ? state.sessionErrors[sessionId] ?? null : null },
    missingSessions: { ...state.missingSessions, [sessionId]: false },
  }))
  try {
    const detail = await fetchAgentSessionDetail(sessionId)
    const current = useAgentStore.getState()
    // 拉取期间如果已经有一条新的运行开始了，不让旧快照覆盖
    if (current.activeRuns[sessionId] && detail.activeRun?.id !== current.activeRuns[sessionId]) {
      return
    }
    useAgentStore.setState((state) => ({
      messagesBySession: { ...state.messagesBySession, [sessionId]: detail.messages },
      loadedSessions: { ...state.loadedSessions, [sessionId]: true },
      activeRuns: { ...state.activeRuns, [sessionId]: detail.activeRun?.id ?? null },
    }))
    upsertSessionInState(detail.session)
    if (detail.activeRun) attachAgentStream(sessionId, detail.activeRun.id)
  } catch (error) {
    if (!options.silent && error instanceof ApiError && error.status === 404) {
      if (readLastAgentSessionId() === sessionId) rememberAgentSession(null)
      useAgentStore.setState((state) => ({
        missingSessions: { ...state.missingSessions, [sessionId]: true },
        notice: '这个会话已经不在了（可能已被删除）。',
        sessions: state.sessions.filter((s) => s.id !== sessionId),
      }))
    } else if (!options.silent) {
      setSessionError(sessionId, errorMessage(error, '读不到这个会话'))
    }
  } finally {
    useAgentStore.setState((state) => ({
      loadingSessions: { ...state.loadingSessions, [sessionId]: false },
    }))
  }
}

export async function createAgentSessionAction(title?: string): Promise<AgentSession> {
  const { session } = await createAgentSession(title)
  upsertSessionInState(session)
  return session
}

export async function renameAgentSessionAction(id: number, title: string): Promise<void> {
  const { session } = await renameAgentSession(id, title)
  upsertSessionInState(session)
}

/**
 * 新对话的首条消息：先创建会话再发送。
 * 发送失败时尝试删掉刚建的空会话，避免左侧留下空条目。
 */
export async function startAgentConversationAction(
  content: string,
): Promise<{ ok: true; sessionId: number } | { ok: false; error: string }> {
  let created: AgentSession
  try {
    const { session } = await createAgentSession()
    created = session
  } catch (error) {
    return { ok: false, error: errorMessage(error, '新建会话失败') }
  }
  try {
    await postAgentMessage(created.id, content)
  } catch (error) {
    try {
      await deleteAgentSession(created.id)
    } catch {
      // 清理失败不覆盖原始发送错误
    }
    return { ok: false, error: errorMessage(error, '发送失败') }
  }
  upsertSessionInState({ ...created, running: true })
  rememberAgentSession(created.id)
  return { ok: true, sessionId: created.id }
}

export async function deleteAgentSessionAction(id: number): Promise<void> {
  await deleteAgentSession(id)
  if (readLastAgentSessionId() === id) rememberAgentSession(null)
  const handle = streams.get(id)
  if (handle) closeHandle(handle)
  streams.delete(id)
  useAgentStore.setState((state) => {
    const messages = { ...state.messagesBySession }
    delete messages[id]
    const loaded = { ...state.loadedSessions }
    delete loaded[id]
    const active = { ...state.activeRuns }
    delete active[id]
    return {
      sessions: state.sessions.filter((s) => s.id !== id),
      messagesBySession: messages,
      loadedSessions: loaded,
      activeRuns: active,
    }
  })
}

export async function sendAgentMessageAction(sessionId: number, content: string): Promise<boolean> {
  patchSessionState({
    sendErrors: { [sessionId]: null },
    turnErrors: { [sessionId]: null },
    streamErrors: { [sessionId]: null },
  })
  try {
    const { runId } = await postAgentMessage(sessionId, content)
    useAgentStore.setState((state) => ({
      messagesBySession: {
        ...state.messagesBySession,
        [sessionId]: state.messagesBySession[sessionId] ?? [],
      },
      activeRuns: { ...state.activeRuns, [sessionId]: runId },
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, running: true } : s)),
    }))
    attachAgentStream(sessionId, runId)
    return true
  } catch (error) {
    patchSessionState({ sendErrors: { [sessionId]: errorMessage(error, '发送失败') } })
    return false
  }
}

export async function stopAgentRunAction(sessionId: number): Promise<void> {
  const runId = useAgentStore.getState().activeRuns[sessionId]
  if (!runId) return
  try {
    await stopAgentRun(runId)
  } catch (error) {
    patchSessionState({ sendErrors: { [sessionId]: errorMessage(error, '停止失败') } })
  }
}

export async function applyAgentProposalAction(messageId: number): Promise<AgentApplyResponse> {
  const result = await applyAgentProposal(messageId)
  upsertMessageInState(result.message.sessionId, result.message)
  return result
}

export async function refreshAgentMessageAction(
  sessionId: number,
  messageId: number,
): Promise<AgentMessage> {
  const { message } = await fetchAgentMessage(messageId)
  upsertMessageInState(sessionId, message)
  return message
}

/* ------------------------------------------------------------------ SSE 流 */

interface StreamHandle {
  sessionId: number
  runId: string
  cursor: number
  retries: number
  source: EventSource | null
  retryTimer: ReturnType<typeof setTimeout> | null
  silenceTimer: ReturnType<typeof setTimeout> | null
  done: boolean
}

const streams = new Map<number, StreamHandle>()

const RETRY_DELAY_MS = 500
const MAX_RETRIES = 3
const SILENCE_TIMEOUT_MS = 75_000
const STREAM_EVENT_COUNTED = new Set(['user_message', 'assistant_start', 'assistant_delta', 'assistant_end', 'tool_start', 'tool_result', 'turn_end'])

function clearStreamTimers(handle: StreamHandle) {
  if (handle.retryTimer) clearTimeout(handle.retryTimer)
  if (handle.silenceTimer) clearTimeout(handle.silenceTimer)
  handle.retryTimer = null
  handle.silenceTimer = null
}

function closeHandle(handle: StreamHandle) {
  handle.done = true
  clearStreamTimers(handle)
  handle.source?.close()
  handle.source = null
  if (streams.get(handle.sessionId) === handle) streams.delete(handle.sessionId)
}

function finishRunStream(handle: StreamHandle, options: { error?: string } = {}) {
  if (streams.get(handle.sessionId) === handle) streams.delete(handle.sessionId)
  handle.done = true
  clearStreamTimers(handle)
  handle.source?.close()
  handle.source = null
  patchSessionState({
    activeRuns: { [handle.sessionId]: null },
    ...(options.error === undefined ? {} : { streamErrors: { [handle.sessionId]: options.error } }),
  })
  void refreshAgentSessions()
  if (options.error === undefined) {
    // 收尾后静默对一次库：SSE 丢帧也能看到完整消息；有更新的一轮开始时会被跳过
    void loadAgentSessionDetail(handle.sessionId, { silent: true })
  }
}

function handleStreamEvent(sessionId: number, event: Record<string, unknown>) {
  const type = event.type
  if (type === 'tick' || type === 'closed') return
  if (type === 'error') {
    const message = typeof event.message === 'string' ? event.message : '这次回答已经不在了，请重新发送。'
    patchSessionState({
      streamErrors: { [sessionId]: message },
      activeRuns: { [sessionId]: null },
    })
    return
  }
  if (type === 'assistant_delta') {
    const messageId = event.messageId
    const delta = event.delta
    if (typeof messageId !== 'number' || typeof delta !== 'string') return
    useAgentStore.setState((state) => {
      const list = state.messagesBySession[sessionId] ?? []
      let found = false
      const next = list.map((m) => {
        if (m.id !== messageId) return m
        found = true
        return { ...m, content: m.content + delta, status: 'streaming' as const }
      })
      if (!found) return {}
      return { messagesBySession: { ...state.messagesBySession, [sessionId]: next } }
    })
    return
  }
  if (type === 'turn_end') {
    const status = event.status
    const error = typeof event.error === 'string' ? event.error : null
    patchSessionState({
      turnErrors: { [sessionId]: status === 'error' ? error ?? '模型请求失败' : null },
    })
    return
  }
  if (
    type === 'user_message' ||
    type === 'assistant_start' ||
    type === 'assistant_end' ||
    type === 'tool_start' ||
    type === 'tool_result'
  ) {
    const message = event.message as AgentMessage | undefined
    if (!message || typeof message.id !== 'number') return
    upsertMessageInState(sessionId, message)
    if (type === 'user_message') void refreshAgentSessions()
  }
}

function connectStream(handle: StreamHandle) {
  if (handle.done) return
  const source = new EventSource(apiUrl(`/agent/runs/${encodeURIComponent(handle.runId)}/events?cursor=${handle.cursor}`))
  handle.source = source

  const armSilenceWatchdog = () => {
    if (handle.silenceTimer) clearTimeout(handle.silenceTimer)
    handle.silenceTimer = setTimeout(() => {
      if (handle.done || handle.source !== source) return
      source.close()
      handle.source = null
      scheduleRetry(handle, '对话进度流断了，重连几次都没成功。请刷新或重新进入会话。')
    }, SILENCE_TIMEOUT_MS)
  }
  armSilenceWatchdog()

  source.onerror = () => {
    if (handle.done || handle.source !== source) return
    source.close()
    handle.source = null
    clearStreamTimers(handle)
    scheduleRetry(handle, '对话进度流断了，重连几次都没成功。请刷新或重新进入会话。')
  }

  source.onmessage = (raw) => {
    if (handle.done || handle.source !== source) return
    armSilenceWatchdog()
    let event: Record<string, unknown>
    try {
      event = JSON.parse(raw.data) as Record<string, unknown>
    } catch {
      return
    }
    if (event.type === 'tick') return
    if (event.type === 'closed') {
      finishRunStream(handle)
      return
    }
    if (typeof event.type === 'string' && STREAM_EVENT_COUNTED.has(event.type)) {
      handle.cursor += 1
    }
    handleStreamEvent(handle.sessionId, event)
  }
}

function scheduleRetry(handle: StreamHandle, finalMessage: string) {
  if (handle.done) return
  if (handle.retries >= MAX_RETRIES) {
    finishRunStream(handle, { error: finalMessage })
    return
  }
  handle.retries += 1
  handle.retryTimer = setTimeout(() => {
    handle.retryTimer = null
    connectStream(handle)
  }, RETRY_DELAY_MS)
}

export function attachAgentStream(sessionId: number, runId: string): void {
  const existing = streams.get(sessionId)
  if (existing && existing.runId === runId && !existing.done) return
  if (existing) closeHandle(existing)
  const handle: StreamHandle = {
    sessionId,
    runId,
    cursor: 0,
    retries: 0,
    source: null,
    retryTimer: null,
    silenceTimer: null,
    done: false,
  }
  streams.set(sessionId, handle)
  patchSessionState({
    activeRuns: { [sessionId]: runId },
    streamErrors: { [sessionId]: null },
  })
  connectStream(handle)
}

/** 关闭所有流并清空状态（测试 / 热更新清理用） */
export function resetAgentStoreForTests(): void {
  for (const handle of [...streams.values()]) closeHandle(handle)
  streams.clear()
  useAgentStore.setState({ ...initialState })
}
