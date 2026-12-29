import type { AgentToolCall } from '@roost/core'
import type { Settings } from '../settings.ts'

/**
 * OpenAI 兼容 `/chat/completions` 客户端（docs/AGENT.md §2 / A5）。
 *
 * 只做三件事：发请求、解析流式文本与 tool_calls 增量、把失败归成可读的类别。
 * **不自动重试**（失败重试会重复扣费）；中止信号原样透传给 fetch。
 */

export interface AgentModelConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export type AgentModelErrorCode =
  | 'not_configured'
  | 'auth'
  | 'model_not_found'
  | 'tool_unsupported'
  | 'timeout'
  | 'network'
  | 'http'
  | 'bad_response'
  | 'aborted'

export class AgentModelError extends Error {
  constructor(
    readonly code: AgentModelErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'AgentModelError'
  }
}

export const DEFAULT_MODEL_TIMEOUT_MS = 120_000
export const CONNECTION_TEST_TIMEOUT_MS = 15_000

export interface AgentToolSpec {
  name: string
  description: string
  /** JSON Schema（Object） */
  parameters: Record<string, unknown>
}

export type ModelMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ModelToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ModelToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface CallModelOptions {
  config: AgentModelConfig
  messages: ModelMessage[]
  tools?: AgentToolSpec[]
  signal?: AbortSignal
  /** 文本增量回调（仅正文，工具调用增量不回调） */
  onText?: (delta: string) => void
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface ModelCompletion {
  content: string
  toolCalls: AgentToolCall[]
  finishReason: string | null
}

/** 从设置里取模型配置；Base URL 或模型名没填时返回 null（视为未配置）。 */
export function resolveAgentModelConfig(
  settings: Pick<Settings, 'agentBaseUrl' | 'agentApiKey' | 'agentModel'>,
): AgentModelConfig | null {
  const baseUrl = settings.agentBaseUrl.trim()
  const model = settings.agentModel.trim()
  if (baseUrl === '' || model === '') return null
  try {
    const url = new URL(baseUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  } catch {
    return null
  }
  return { baseUrl, apiKey: settings.agentApiKey.trim(), model }
}

export function isAgentConfigured(
  settings: Pick<Settings, 'agentBaseUrl' | 'agentModel'>,
): boolean {
  return resolveAgentModelConfig({ ...settings, agentApiKey: '' }) !== null
}

/** 把用户填的 Base URL 拼成 chat/completions 地址（已带后缀就不重复拼）。 */
export function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  return /\/chat\/completions$/.test(trimmed) ? trimmed : `${trimmed}/chat/completions`
}

function buildHeaders(config: AgentModelConfig, stream: boolean): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
    // API Key 留空时不发 Authorization（本地兼容服务常常不需要）
    ...(config.apiKey === '' ? {} : { authorization: `Bearer ${config.apiKey}` }),
  }
}

function upstreamMessage(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown }; message?: unknown }
    const message = parsed.error?.message ?? parsed.message
    if (typeof message === 'string' && message.trim() !== '') return message.trim().slice(0, 300)
  } catch {
    // 不是 JSON，退回截断后的原文
  }
  return bodyText.replace(/\s+/g, ' ').trim().slice(0, 300)
}

function classifyHttpError(status: number, bodyText: string): AgentModelError {
  const detail = upstreamMessage(bodyText)
  if (status === 401 || status === 403) {
    return new AgentModelError(
      'auth',
      `模型服务鉴权失败（API Key 无效或没有权限）${detail ? `：${detail}` : ''}`,
      status,
    )
  }
  if (status === 404) {
    return new AgentModelError(
      'model_not_found',
      `模型名不对或这个模型不可用（HTTP 404）${detail ? `：${detail}` : ''}`,
      status,
    )
  }
  if ((status === 400 || status === 422) && /tool|function.?call/i.test(bodyText)) {
    return new AgentModelError(
      'tool_unsupported',
      '当前模型不支持工具调用（tool calling），无法查询仓库或发起检查。请换一个支持工具调用的模型。',
      status,
    )
  }
  return new AgentModelError(
    'http',
    `模型服务返回错误（HTTP ${status}）${detail ? `：${detail}` : ''}`,
    status,
  )
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

interface StreamAccumulator {
  content: string
  tools: Map<number, { id: string; name: string; arguments: string }>
  finishReason: string | null
}

function createAccumulator(): StreamAccumulator {
  return { content: '', tools: new Map(), finishReason: null }
}

function applyStreamChunk(
  acc: StreamAccumulator,
  payload: unknown,
  onText?: (delta: string) => void,
): void {
  if (payload === null || typeof payload !== 'object') return
  const record = payload as Record<string, unknown>
  if (record.error && typeof record.error === 'object') {
    const message = (record.error as { message?: unknown }).message
    throw new AgentModelError('http', `模型服务返回错误：${typeof message === 'string' ? message : '未知错误'}`)
  }
  const choices = record.choices
  if (!Array.isArray(choices) || choices.length === 0) return
  const choice = choices[0] as Record<string, unknown>
  if (typeof choice.finish_reason === 'string') acc.finishReason = choice.finish_reason
  const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>
  if (typeof delta.content === 'string' && delta.content !== '') {
    acc.content += delta.content
    onText?.(delta.content)
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const raw of delta.tool_calls) {
      if (raw === null || typeof raw !== 'object') continue
      const tc = raw as Record<string, unknown>
      const index = typeof tc.index === 'number' ? tc.index : 0
      let current = acc.tools.get(index)
      if (!current) {
        current = { id: '', name: '', arguments: '' }
        acc.tools.set(index, current)
      }
      if (typeof tc.id === 'string' && tc.id !== '') current.id = tc.id
      const fn = (tc.function ?? {}) as Record<string, unknown>
      if (typeof fn.name === 'string' && fn.name !== '') current.name = fn.name
      if (typeof fn.arguments === 'string') current.arguments += fn.arguments
    }
  }
}

function finishAccumulator(acc: StreamAccumulator): ModelCompletion {
  const toolCalls: AgentToolCall[] = Array.from(acc.tools.entries())
    .sort(([a], [b]) => a - b)
    .map(([index, tool]) => ({
      id: tool.id !== '' ? tool.id : `call_${index}`,
      name: tool.name,
      arguments: tool.arguments,
    }))
    .filter((tool) => tool.name !== '')
  return { content: acc.content, toolCalls, finishReason: acc.finishReason }
}

function parseSseText(
  text: string,
  acc: StreamAccumulator,
  onText?: (delta: string) => void,
): void {
  const lines = text.split(/\r?\n/)
  let dataLines: string[] = []
  const flush = () => {
    if (dataLines.length === 0) return
    const payload = dataLines.join('\n')
    dataLines = []
    if (payload.trim() === '' || payload.trim() === '[DONE]') return
    try {
      applyStreamChunk(acc, JSON.parse(payload), onText)
    } catch (err) {
      if (err instanceof AgentModelError) throw err
      throw new AgentModelError('bad_response', '模型返回的事件流无法解析。')
    }
  }
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    if (line === '') {
      flush()
      continue
    }
    if (!line.startsWith('data:')) continue
    let value = line.slice(5)
    if (value.startsWith(' ')) value = value.slice(1)
    dataLines.push(value)
  }
  flush()
}

async function readStream(
  res: Response,
  acc: StreamAccumulator,
  onText?: (delta: string) => void,
): Promise<void> {
  if (!res.body) throw new AgentModelError('bad_response', '模型没有返回响应体。')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines: string[] = []
  const flush = () => {
    if (dataLines.length === 0) return
    const payload = dataLines.join('\n')
    dataLines = []
    if (payload.trim() === '' || payload.trim() === '[DONE]') return
    try {
      applyStreamChunk(acc, JSON.parse(payload), onText)
    } catch (err) {
      if (err instanceof AgentModelError) throw err
      throw new AgentModelError('bad_response', '模型返回的事件流无法解析。')
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (line === '') {
          flush()
        } else if (line.startsWith('data:')) {
          let data = line.slice(5)
          if (data.startsWith(' ')) data = data.slice(1)
          dataLines.push(data)
        }
        newline = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer !== '') {
      const line = buffer.replace(/\r$/, '')
      if (line.startsWith('data:')) {
        let data = line.slice(5)
        if (data.startsWith(' ')) data = data.slice(1)
        dataLines.push(data)
      }
    }
    flush()
  } finally {
    reader.releaseLock()
  }
}

function parseJsonCompletion(
  bodyText: string,
  onText?: (delta: string) => void,
): ModelCompletion {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    throw new AgentModelError('bad_response', '模型返回的不是合法 JSON。')
  }
  const record = (parsed ?? {}) as Record<string, unknown>
  if (record.error && typeof record.error === 'object') {
    const message = (record.error as { message?: unknown }).message
    throw new AgentModelError('http', `模型服务返回错误：${typeof message === 'string' ? message : '未知错误'}`)
  }
  const choices = record.choices
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new AgentModelError('bad_response', '模型响应里没有 choices。')
  }
  const choice = choices[0] as Record<string, unknown>
  const message = (choice.message ?? {}) as Record<string, unknown>
  const content = typeof message.content === 'string' ? message.content : ''
  if (content !== '') onText?.(content)
  const toolCalls: AgentToolCall[] = []
  if (Array.isArray(message.tool_calls)) {
    for (const raw of message.tool_calls) {
      if (raw === null || typeof raw !== 'object') continue
      const tc = raw as Record<string, unknown>
      const fn = (tc.function ?? {}) as Record<string, unknown>
      const name = typeof fn.name === 'string' ? fn.name : ''
      if (name === '') continue
      toolCalls.push({
        id: typeof tc.id === 'string' && tc.id !== '' ? tc.id : `call_${toolCalls.length}`,
        name,
        arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
      })
    }
  }
  return {
    content,
    toolCalls,
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
  }
}

export async function callModel(options: CallModelOptions): Promise<ModelCompletion> {
  const { config, messages, tools = [], signal, onText } = options
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  const mapTransportError = (err: unknown): AgentModelError => {
    if (timedOut) return new AgentModelError('timeout', '模型请求超时，请稍后重试。')
    if (signal?.aborted) return new AgentModelError('aborted', '已停止')
    if (err instanceof AgentModelError) return err
    return new AgentModelError('network', `连不上模型服务：${describeError(err)}`)
  }

  try {
    let res: Response
    try {
      res = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
        method: 'POST',
        headers: buildHeaders(config, true),
        body: JSON.stringify({
          model: config.model,
          messages,
          stream: true,
          ...(tools.length > 0
            ? {
                tools: tools.map((tool) => ({
                  type: 'function',
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  },
                })),
                tool_choice: 'auto',
              }
            : {}),
        }),
        signal: controller.signal,
      })
    } catch (err) {
      throw mapTransportError(err)
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      if (timedOut) throw new AgentModelError('timeout', '模型请求超时，请稍后重试。')
      if (signal?.aborted) throw new AgentModelError('aborted', '已停止')
      throw classifyHttpError(res.status, text)
    }

    try {
      const contentType = res.headers.get('content-type') ?? ''
      if (contentType.includes('text/event-stream')) {
        const acc = createAccumulator()
        await readStream(res, acc, onText)
        return finishAccumulator(acc)
      }
      const text = await res.text()
      if (/^\s*data:/.test(text)) {
        const acc = createAccumulator()
        parseSseText(text, acc, onText)
        return finishAccumulator(acc)
      }
      return parseJsonCompletion(text, onText)
    } catch (err) {
      throw mapTransportError(err)
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export type ConnectionTestResult =
  | { ok: true; model: string }
  | { ok: false; code: AgentModelErrorCode; message: string }

/** 「测试连接」：发一次最小非流式请求，只回报连通 / 鉴权 / 模型名等类别，不重试。 */
export async function testModelConnection(
  config: AgentModelConfig | null,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ConnectionTestResult> {
  if (!config) {
    return {
      ok: false,
      code: 'not_configured',
      message: '还没配好：请填写 Base URL 和模型名（API Key 视服务而定）。',
    }
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? CONNECTION_TEST_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const res = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers: buildHeaders(config, false),
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: 'ping' }],
        stream: false,
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const err = classifyHttpError(res.status, text)
      return { ok: false, code: err.code, message: err.message }
    }
    // 读掉响应体，避免连接悬空；内容是否合法不影响「连通」判断
    await res.text().catch(() => '')
    return { ok: true, model: config.model }
  } catch (err) {
    if (timedOut) {
      return { ok: false, code: 'timeout', message: '连接模型服务超时，请检查 Base URL 和网络。' }
    }
    if (err instanceof AgentModelError) {
      return { ok: false, code: err.code, message: err.message }
    }
    return { ok: false, code: 'network', message: `连不上模型服务：${describeError(err)}` }
  } finally {
    clearTimeout(timer)
  }
}
