import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRunEvent } from '@roost/core'
import { openDatabase, type DB } from '../src/db/index.ts'
import { createSession, listMessages } from '../src/repos/agent.ts'
import { DEFAULT_SETTINGS, type Settings } from '../src/lib/settings.ts'
import { runAgentTurn } from '../src/lib/agent/loop.ts'

let db: DB

const settings: Settings = {
  ...DEFAULT_SETTINGS,
  agentBaseUrl: 'https://api.example.invalid/v1',
  agentApiKey: 'sk-test-1234567890',
  agentModel: 'test-model',
}

beforeEach(() => {
  db = openDatabase(':memory:')
})

afterEach(() => {
  db.close()
})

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

function textChunk(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
}

function toolChunk(id: string, name: string, args: Record<string, unknown>): string {
  const payload = {
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

const DONE = 'data: [DONE]\n\n'

function scriptedFetch(responses: Response[]): {
  fetchImpl: typeof fetch
  requests: { url: string; body: Record<string, unknown> }[]
} {
  const requests: { url: string; body: Record<string, unknown> }[] = []
  let index = 0
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    })
    const response = responses[index]
    index += 1
    if (!response) throw new Error('测试没有准备更多响应')
    return response
  }) as typeof fetch
  return { fetchImpl, requests }
}

describe('runAgentTurn 主循环', () => {
  it('工具调用 → 工具结果 → 最终文本；消息全部落库且事件顺序完整', async () => {
    const session = createSession(db)
    const { fetchImpl, requests } = scriptedFetch([
      sse([textChunk('我先查一下。'), toolChunk('call_1', 'list_projects', {}), DONE]),
      sse([textChunk('当前清单'), textChunk('是空的。'), DONE]),
    ])
    const events: AgentRunEvent[] = []
    const result = await runAgentTurn({
      db,
      settings,
      sessionId: session.id,
      userContent: '有哪些项目？',
      fetchImpl,
      onEvent: (e) => events.push(e),
    })

    expect(result.status).toBe('done')
    expect(result.error).toBeNull()
    expect(events.map((e) => e.type)).toEqual([
      'user_message',
      'assistant_start',
      'assistant_delta',
      'assistant_end',
      'tool_start',
      'tool_result',
      'assistant_start',
      'assistant_delta',
      'assistant_delta',
      'assistant_end',
      'turn_end',
    ])
    expect(events[events.length - 1]).toMatchObject({ type: 'turn_end', status: 'done', error: null })

    const messages = listMessages(db, session.id)
    expect(messages.map((m) => [m.role, m.kind, m.status])).toEqual([
      ['user', 'text', 'done'],
      ['assistant', 'text', 'done'],
      ['tool', 'tool_step', 'done'],
      ['assistant', 'text', 'done'],
    ])
    const firstAssistant = messages[1]!
    expect(firstAssistant.content).toBe('我先查一下。')
    expect(firstAssistant.toolCalls).toEqual([{ id: 'call_1', name: 'list_projects', arguments: '{}' }])
    const toolRow = messages[2]!
    expect(toolRow.toolCallId).toBe('call_1')
    expect(toolRow.toolName).toBe('list_projects')
    expect(toolRow.meta).toMatchObject({ summary: '查询项目清单' })
    expect(toolRow.content).toContain('"total":0')
    expect(messages[3]!.content).toBe('当前清单是空的。')

    // 第一次请求带系统提示 + 用户消息；第二次带 assistant tool_calls 与配对的 tool 结果
    expect(requests).toHaveLength(2)
    const firstMessages = requests[0]!.body.messages as { role: string; content: string }[]
    expect(firstMessages[0]!.role).toBe('system')
    expect(firstMessages[0]!.content).toContain('仓库总表')
    expect(firstMessages[1]).toEqual({ role: 'user', content: '有哪些项目？' })
    const secondMessages = requests[1]!.body.messages as Record<string, unknown>[]
    const assistantCall = secondMessages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    expect(assistantCall).toBeDefined()
    expect(secondMessages).toContainEqual(
      expect.objectContaining({ role: 'tool', tool_call_id: 'call_1' }),
    )
  })

  it('工具报错不回滚：错误文本作为工具结果回给模型，模型可继续作答', async () => {
    const session = createSession(db)
    const { fetchImpl, requests } = scriptedFetch([
      sse([toolChunk('call_x', 'delete_everything', {}), DONE]),
      sse([textChunk('抱歉，我做不到。'), DONE]),
    ])
    const result = await runAgentTurn({
      db,
      settings,
      sessionId: session.id,
      userContent: '删库',
      fetchImpl,
    })
    expect(result.status).toBe('done')
    const toolRow = listMessages(db, session.id).find((m) => m.role === 'tool')!
    expect(toolRow.status).toBe('error')
    expect(toolRow.content).toContain('没有这个工具')
    const secondMessages = requests[1]!.body.messages as { role: string; content: string }[]
    const sentTool = secondMessages.find((m) => m.role === 'tool')!
    expect(sentTool.content).toContain('没有这个工具')
    expect(listMessages(db, session.id).at(-1)!.content).toBe('抱歉，我做不到。')
  })

  it('单轮超过最多模型调用次数：停下并补一条说明', async () => {
    const session = createSession(db)
    const toolCallResponse = () => sse([toolChunk('call_1', 'list_projects', {}), DONE])
    const { fetchImpl } = scriptedFetch([toolCallResponse(), toolCallResponse()])
    const result = await runAgentTurn({
      db,
      settings,
      sessionId: session.id,
      userContent: '一直查',
      fetchImpl,
      maxModelCalls: 2,
    })
    expect(result.status).toBe('done')
    const messages = listMessages(db, session.id)
    const toolRows = messages.filter((m) => m.role === 'tool')
    expect(toolRows).toHaveLength(2)
    const notice = messages.at(-1)!
    expect(notice.role).toBe('assistant')
    expect(notice.content).toContain('已达到单轮最多 2 次模型调用')
    expect(notice.meta).toEqual({ notice: 'max_model_calls' })
  })

  it('停止：立即中止模型流，已产生的半截回复保留并标 stopped', async () => {
    const session = createSession(db)
    const controller = new AbortController()
    const encoder = new TextEncoder()
    const fetchImpl = ((_: Parameters<typeof fetch>[0], init?: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              streamController.enqueue(encoder.encode(textChunk('写到一半')))
              init?.signal?.addEventListener('abort', () => {
                streamController.error(new DOMException('Aborted', 'AbortError'))
              })
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      )) as typeof fetch

    const events: AgentRunEvent[] = []
    const result = await runAgentTurn({
      db,
      settings,
      sessionId: session.id,
      userContent: '写长一点',
      fetchImpl,
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'assistant_delta') controller.abort()
      },
    })
    expect(result.status).toBe('stopped')
    expect(result.error).toBeNull()
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', status: 'stopped' })
    const messages = listMessages(db, session.id)
    const assistant = messages.find((m) => m.role === 'assistant')!
    expect(assistant.status).toBe('stopped')
    expect(assistant.content).toBe('写到一半')
  })

  it('模型鉴权失败：落一条 error 状态的助手消息并如实返回错误，不自动重试', async () => {
    const session = createSession(db)
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    const events: AgentRunEvent[] = []
    const result = await runAgentTurn({
      db,
      settings,
      sessionId: session.id,
      userContent: '你好',
      fetchImpl,
      onEvent: (e) => events.push(e),
    })
    expect(calls).toBe(1)
    expect(result.status).toBe('error')
    expect(result.error).toContain('鉴权失败')
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', status: 'error' })
    const messages = listMessages(db, session.id)
    const assistant = messages.find((m) => m.role === 'assistant')!
    expect(assistant.status).toBe('error')
    expect(assistant.error).toContain('鉴权失败')
  })

  it('使用设置里的上下文预算：超出时丢弃最旧轮次并注明', async () => {
    const session = createSession(db)
    const first = scriptedFetch([sse([textChunk('旧回答'), DONE])])
    await runAgentTurn({
      db,
      settings,
      sessionId: session.id,
      userContent: '旧问题'.repeat(1000),
      fetchImpl: first.fetchImpl,
    })
    const second = scriptedFetch([sse([textChunk('新回答'), DONE])])
    await runAgentTurn({
      db,
      settings: { ...settings, agentContextChars: 1500 },
      sessionId: session.id,
      userContent: '新问题',
      fetchImpl: second.fetchImpl,
    })
    const body = second.requests[0]!.body as { messages: { content: string }[] }
    expect(body.messages[0]!.content).toContain('更早的 2 条对话已省略')
    expect(JSON.stringify(body.messages)).not.toContain('旧问题')
    expect(JSON.stringify(body.messages)).toContain('新问题')
  })

  it('未配置时不接受发送：抛 not_configured，且不落用户消息', async () => {
    const session = createSession(db)
    await expect(
      runAgentTurn({
        db,
        settings: { ...settings, agentBaseUrl: '', agentModel: '' },
        sessionId: session.id,
        userContent: '你好',
      }),
    ).rejects.toMatchObject({ code: 'not_configured' })
    expect(listMessages(db, session.id)).toEqual([])
  })
})
