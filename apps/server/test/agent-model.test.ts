import { describe, expect, it } from 'vitest'
import {
  AgentModelError,
  callModel,
  chatCompletionsUrl,
  resolveAgentModelConfig,
  testModelConnection,
  type AgentModelConfig,
  type CallModelOptions,
} from '../src/lib/agent/model.ts'

const config: AgentModelConfig = {
  baseUrl: 'https://api.example.invalid/v1',
  apiKey: 'sk-test-1234567890',
  model: 'test-model',
}

function sse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('配置解析与地址', () => {
  it('缺少 Base URL 或模型名视为未配置；API Key 可留空（本地兼容服务）', () => {
    expect(resolveAgentModelConfig({ agentBaseUrl: '', agentApiKey: 'k', agentModel: 'm' })).toBeNull()
    expect(resolveAgentModelConfig({ agentBaseUrl: 'https://x.invalid', agentApiKey: 'k', agentModel: '' })).toBeNull()
    expect(
      resolveAgentModelConfig({ agentBaseUrl: 'ftp://x.invalid', agentApiKey: 'k', agentModel: 'm' }),
    ).toBeNull()
    expect(
      resolveAgentModelConfig({ agentBaseUrl: 'https://x.invalid/v1', agentApiKey: '', agentModel: 'm' }),
    ).toEqual({ baseUrl: 'https://x.invalid/v1', apiKey: '', model: 'm' })
  })

  it('chatCompletionsUrl 不重复拼后缀', () => {
    expect(chatCompletionsUrl('https://x.invalid/v1/')).toBe('https://x.invalid/v1/chat/completions')
    expect(chatCompletionsUrl('https://x.invalid/v1/chat/completions')).toBe(
      'https://x.invalid/v1/chat/completions',
    )
  })
})

describe('callModel：流式解析', () => {
  it('拼接文本增量与分片 tool_calls，并带 Bearer 头与工具定义', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return sse([
        'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"好","tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"list_projects","arguments":"{\\"att"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ention\\":\\"ready\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ])
    }) as typeof fetch

    const deltas: string[] = []
    const options: CallModelOptions = {
      config,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'list_projects', description: 'd', parameters: { type: 'object' } }],
      fetchImpl,
      onText: (d) => deltas.push(d),
    }
    const completion = await callModel(options)
    expect(completion.content).toBe('你好')
    expect(completion.toolCalls).toEqual([
      { id: 'call_a', name: 'list_projects', arguments: '{"attention":"ready"}' },
    ])
    expect(completion.finishReason).toBe('tool_calls')
    expect(deltas).toEqual(['你', '好'])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://api.example.invalid/v1/chat/completions')
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer sk-test-1234567890')
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'test-model', stream: true, tool_choice: 'auto' })
    expect(Array.isArray(body.tools)).toBe(true)
  })

  it('非流式 JSON 响应也能解析（文本 + tool_calls）', async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: '先看看',
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'get_project', arguments: '{"id":1}' } },
              ],
            },
          },
        ],
      })) as typeof fetch
    const deltas: string[] = []
    const completion = await callModel({
      config,
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl,
      onText: (d) => deltas.push(d),
    })
    expect(completion.content).toBe('先看看')
    expect(completion.toolCalls).toEqual([{ id: 'call_1', name: 'get_project', arguments: '{"id":1}' }])
    expect(deltas).toEqual(['先看看'])
  })
})

describe('callModel：错误分类与中止', () => {
  function errorFetch(status: number, body: unknown): typeof fetch {
    return (async () => jsonResponse(body, status)) as typeof fetch
  }

  it('401 → auth；404 → model_not_found；400 提到 tools → tool_unsupported；500 → http', async () => {
    await expect(
      callModel({ config, messages: [], fetchImpl: errorFetch(401, { error: { message: 'bad key' } }) }),
    ).rejects.toMatchObject({ code: 'auth' })
    await expect(
      callModel({ config, messages: [], fetchImpl: errorFetch(404, { error: { message: 'model not found' } }) }),
    ).rejects.toMatchObject({ code: 'model_not_found' })
    await expect(
      callModel({
        config,
        messages: [],
        fetchImpl: errorFetch(400, { error: { message: 'This model does not support tools' } }),
      }),
    ).rejects.toMatchObject({ code: 'tool_unsupported' })
    await expect(
      callModel({ config, messages: [], fetchImpl: errorFetch(500, { error: { message: 'boom' } }) }),
    ).rejects.toMatchObject({ code: 'http' })
  })

  it('网络失败 → network', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    await expect(callModel({ config, messages: [], fetchImpl })).rejects.toMatchObject({ code: 'network' })
  })

  it('超时 → timeout；外部中止 → aborted', async () => {
    const hangingFetch = ((_: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })) as typeof fetch
    await expect(
      callModel({ config, messages: [], fetchImpl: hangingFetch, timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'timeout' })

    const controller = new AbortController()
    const pending = callModel({
      config,
      messages: [],
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 5000,
    })
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(AgentModelError)
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
  })

  it('流里出现 error 对象 → 失败而不是当成空回复', async () => {
    const fetchImpl = (async () =>
      sse(['data: {"error":{"message":"upstream exploded"}}\n\n'])) as typeof fetch
    await expect(callModel({ config, messages: [], fetchImpl })).rejects.toMatchObject({ code: 'http' })
  })
})

describe('testModelConnection', () => {
  it('未配置 → not_configured；成功 → ok；401 → auth', async () => {
    expect((await testModelConnection(null)).ok).toBe(false)
    const okFetch = (async () =>
      jsonResponse({ choices: [{ message: { content: 'pong' } }] })) as typeof fetch
    expect(await testModelConnection(config, { fetchImpl: okFetch })).toEqual({ ok: true, model: 'test-model' })

    const badFetch = (async () => jsonResponse({ error: { message: 'nope' } }, 401)) as typeof fetch
    const bad = await testModelConnection(config, { fetchImpl: badFetch })
    expect(bad).toMatchObject({ ok: false, code: 'auth' })
  })
})
