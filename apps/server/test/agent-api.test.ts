import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { addMessage, createSession, getMessage, listMessages } from '../src/repos/agent.ts'
import { insertProject } from '../src/repos/projects.ts'
import { resetAgentRunsForTests } from '../src/lib/agent/runs.ts'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let db: DB
let app: ReturnType<typeof buildApp>['app']
let baseUrl: string
let root: string
let agentFetchImpl: typeof fetch

const json = { 'content-type': 'application/json' }

function url(instance: ReturnType<typeof buildApp>['app']): string {
  const address = instance.server.address()
  if (address === null || typeof address === 'string') throw new Error('拿不到端口')
  return `http://127.0.0.1:${address.port}`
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

function textChunk(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
}

const DONE = 'data: [DONE]\n\n'

function scriptedFetch(responses: Response[]): typeof fetch {
  let index = 0
  return (async () => {
    const response = responses[index]
    index += 1
    if (!response) throw new Error('测试没有准备更多响应')
    return response
  }) as typeof fetch
}

function hangingSse(firstChunk: string, signal?: AbortSignal): Response {
  const encoder = new TextEncoder()
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      controller.enqueue(encoder.encode(firstChunk))
    },
  })
  signal?.addEventListener('abort', () => {
    try {
      streamController?.error(new DOMException('aborted', 'AbortError'))
    } catch {
      // 流已关闭
    }
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

type SseEvent = Record<string, unknown> & { type: string }

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue
    try {
      events.push(JSON.parse(line.slice(6)) as SseEvent)
    } catch {
      // 忽略非 JSON 帧
    }
  }
  return events
}

async function readEvents(runId: string, query = ''): Promise<SseEvent[]> {
  const res = await fetch(`${baseUrl}/api/agent/runs/${runId}/events${query}`)
  expect(res.status).toBe(200)
  return parseSse(await res.text())
}

async function configure(): Promise<void> {
  const res = await fetch(`${baseUrl}/api/settings`, {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify({
      agentBaseUrl: 'https://api.example.invalid/v1',
      agentApiKey: 'sk-test-1234567890',
      agentModel: 'test-model',
    }),
  })
  expect(res.status).toBe(200)
}

async function createSessionViaApi(payload: Record<string, unknown> = {}): Promise<number> {
  const res = await fetch(`${baseUrl}/api/agent/sessions`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify(payload),
  })
  expect(res.status).toBe(201)
  const body = (await res.json()) as { session: { id: number } }
  return body.session.id
}

async function waitFor<T>(check: () => Promise<T | null> | T | null, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value !== null && value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('等待超时')
}

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'roost-agent-api-')))
  db = openDatabase(':memory:')
  resetAgentRunsForTests()
  agentFetchImpl = scriptedFetch([])
  const dynamicFetch = ((...args: Parameters<typeof fetch>) => agentFetchImpl(...args)) as typeof fetch
  app = buildApp({ db, logger: false, agentFetch: dynamicFetch, sseHeartbeatMs: 1000 }).app
  await app.listen({ port: 0, host: '127.0.0.1' })
  baseUrl = url(app)
})

afterEach(async () => {
  resetAgentRunsForTests()
  await app.close()
  db.close()
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    // 忽略
  }
})

describe('M3 会话与消息接口', () => {
  it('会话创建/列表/重命名/删除，404 处理', async () => {
    const created = await fetch(`${baseUrl}/api/agent/sessions`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ title: '我的会话' }),
    })
    expect(created.status).toBe(201)
    const { session } = (await created.json()) as { session: { id: number; title: string } }
    expect(session.title).toBe('我的会话')

    const list = (await (await fetch(`${baseUrl}/api/agent/sessions`)).json()) as {
      sessions: { id: number; running: boolean }[]
    }
    expect(list.sessions).toHaveLength(1)
    expect(list.sessions[0]).toMatchObject({ id: session.id, running: false })

    const renamed = await fetch(`${baseUrl}/api/agent/sessions/${session.id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ title: '新名字' }),
    })
    expect(renamed.status).toBe(200)
    expect(((await renamed.json()) as { session: { title: string } }).session.title).toBe('新名字')

    const messages = await fetch(`${baseUrl}/api/agent/sessions/${session.id}/messages`)
    expect(messages.status).toBe(200)
    const detail = (await messages.json()) as { session: { running: boolean }; messages: unknown[]; activeRun: null }
    expect(detail.session.running).toBe(false)
    expect(detail.messages).toEqual([])
    expect(detail.activeRun).toBeNull()

    const deleted = await fetch(`${baseUrl}/api/agent/sessions/${session.id}`, { method: 'DELETE' })
    expect(deleted.status).toBe(200)
    expect(((await deleted.json()) as { deleted: boolean }).deleted).toBe(true)

    const missing = await fetch(`${baseUrl}/api/agent/sessions/${session.id}/messages`)
    expect(missing.status).toBe(404)
    const missingRename = await fetch(`${baseUrl}/api/agent/sessions/${session.id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ title: 'x' }),
    })
    expect(missingRename.status).toBe(404)
    const missingDelete = await fetch(`${baseUrl}/api/agent/sessions/${session.id}`, { method: 'DELETE' })
    expect(missingDelete.status).toBe(404)
  })

  it('未配置时发送消息返回 409 且不落消息', async () => {
    const sessionId = await createSessionViaApi()
    const res = await fetch(`${baseUrl}/api/agent/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ content: '你好' }),
    })
    expect(res.status).toBe(409)
    const body = (await res.json()) as { message: string }
    expect(body.message).toContain('Agent 还没配置')
    expect(listMessages(db, sessionId)).toHaveLength(0)
  })

  it('发送消息返回 runId；SSE 完整事件流并收尾 closed；cursor 可回放', async () => {
    await configure()
    const sessionId = await createSessionViaApi()
    agentFetchImpl = scriptedFetch([sse([textChunk('你好'), textChunk('，世界'), DONE])])

    const send = await fetch(`${baseUrl}/api/agent/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ content: '打个招呼' }),
    })
    expect(send.status).toBe(202)
    const { runId } = (await send.json()) as { runId: string }

    const events = await readEvents(runId)
    const types = events.map((e) => e.type)
    expect(types).toContain('user_message')
    expect(types).toContain('assistant_start')
    expect(types).toContain('assistant_delta')
    expect(types).toContain('assistant_end')
    expect(types[types.length - 2]).toBe('turn_end')
    expect(types[types.length - 1]).toBe('closed')
    const turnEnd = events.find((e) => e.type === 'turn_end')
    expect(turnEnd).toMatchObject({ status: 'done', error: null })

    // cursor 回放：跳过前 2 条
    const replayed = await readEvents(runId, '?cursor=2')
    expect(replayed.length).toBeLessThan(events.length)
    expect(replayed[0]?.type).toBe(events[2]?.type)

    const messagesRes = await fetch(`${baseUrl}/api/agent/sessions/${sessionId}/messages`)
    const detail = (await messagesRes.json()) as {
      messages: { role: string; content: string; status: string }[]
    }
    expect(detail.messages.some((m) => m.role === 'user' && m.content === '打个招呼')).toBe(true)
    expect(detail.messages.some((m) => m.role === 'assistant' && m.content === '你好，世界')).toBe(true)
  })

  it('不存在的 run 的 SSE 返回 200 + error 事件 + closed（避免 EventSource 重连）', async () => {
    const res = await fetch(`${baseUrl}/api/agent/runs/not-a-run/events`)
    expect(res.status).toBe(200)
    const events = parseSse(await res.text())
    expect(events[0]?.type).toBe('error')
    expect(events[events.length - 1]?.type).toBe('closed')
  })

  it('同会话运行中再次发送 409，删除运行中会话 409；不同会话可并行', async () => {
    await configure()
    const first = await createSessionViaApi()
    const second = await createSessionViaApi()
    let fetchCalls = 0
    agentFetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      fetchCalls += 1
      if (fetchCalls === 1) return hangingSse(textChunk('半截'), init?.signal ?? undefined)
      return sse([textChunk('另一个会话完成'), DONE])
    }) as typeof fetch

    const sendFirst = await fetch(`${baseUrl}/api/agent/sessions/${first}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ content: '跑久一点' }),
    })
    expect(sendFirst.status).toBe(202)
    const { runId } = (await sendFirst.json()) as { runId: string }

    const duplicate = await fetch(`${baseUrl}/api/agent/sessions/${first}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ content: '再来一条' }),
    })
    expect(duplicate.status).toBe(409)

    const deleteRunning = await fetch(`${baseUrl}/api/agent/sessions/${first}`, { method: 'DELETE' })
    expect(deleteRunning.status).toBe(409)

    const sendSecond = await fetch(`${baseUrl}/api/agent/sessions/${second}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ content: '并行' }),
    })
    expect(sendSecond.status).toBe(202)
    const { runId: secondRun } = (await sendSecond.json()) as { runId: string }
    const secondEvents = await readEvents(secondRun)
    expect(secondEvents.find((e) => e.type === 'turn_end')).toMatchObject({ status: 'done' })

    // 等第一条的增量落库后停止
    await waitFor(() =>
      listMessages(db, first).some((m) => m.role === 'assistant' && m.content.includes('半截'))
        ? true
        : null,
    )
    const stop = await fetch(`${baseUrl}/api/agent/runs/${runId}/stop`, { method: 'POST' })
    expect(stop.status).toBe(200)
    expect(((await stop.json()) as { stopped: boolean }).stopped).toBe(true)

    const firstEvents = await readEvents(runId)
    expect(firstEvents.find((e) => e.type === 'turn_end')).toMatchObject({ status: 'stopped' })
    expect(firstEvents[firstEvents.length - 1]?.type).toBe('closed')

    const assistant = listMessages(db, first).find((m) => m.role === 'assistant')
    expect(assistant?.status).toBe('stopped')
    expect(assistant?.content).toBe('半截')

    // 停止后可以再次发送
    agentFetchImpl = scriptedFetch([sse([textChunk('恢复了'), DONE])])
    const again = await fetch(`${baseUrl}/api/agent/sessions/${first}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ content: '继续' }),
    })
    expect(again.status).toBe(202)
    const { runId: againRun } = (await again.json()) as { runId: string }
    const againEvents = await readEvents(againRun)
    expect(againEvents.find((e) => e.type === 'turn_end')).toMatchObject({ status: 'done' })
  })

  it('停止不存在的 run 返回 404', async () => {
    const res = await fetch(`${baseUrl}/api/agent/runs/missing/stop`, { method: 'POST' })
    expect(res.status).toBe(404)
  })

  it('启动时把遗留的 streaming 消息标为 interrupted', async () => {
    const session = createSession(db, '中断测试')
    const placeholder = addMessage(db, {
      sessionId: session.id,
      role: 'assistant',
      content: '写到一半',
      status: 'streaming',
    })
    expect(placeholder.status).toBe('streaming')

    const second = buildApp({ db, logger: false }).app
    expect(getMessage(db, placeholder.id)?.status).toBe('interrupted')
    await second.close()
  })

  it('测试连接：未配置提示、成功、401、404 模型名', async () => {
    const unconfigured = await fetch(`${baseUrl}/api/agent/test-connection`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({}),
    })
    expect(unconfigured.status).toBe(200)
    expect((await unconfigured.json()) as { ok: boolean }).toMatchObject({ ok: false })

    await configure()

    const setMode = (mode: 'ok' | 'auth' | 'not_found') => {
      agentFetchImpl = (async () =>
        mode === 'ok'
          ? new Response(
              JSON.stringify({
                choices: [{ message: { content: 'pong' } }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          : new Response(JSON.stringify({ error: { message: 'bad' } }), {
              status: mode === 'auth' ? 401 : 404,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch
    }

    setMode('ok')
    const ok = await fetch(`${baseUrl}/api/agent/test-connection`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({}),
    })
    expect((await ok.json()) as { ok: boolean; model: string }).toMatchObject({
      ok: true,
      model: 'test-model',
    })

    setMode('auth')
    const auth = await fetch(`${baseUrl}/api/agent/test-connection`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({}),
    })
    expect((await auth.json()) as { ok: boolean; code: string }).toMatchObject({
      ok: false,
      code: 'auth',
    })

    setMode('not_found')
    const notFound = await fetch(`${baseUrl}/api/agent/test-connection`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({}),
    })
    expect((await notFound.json()) as { ok: boolean; code: string }).toMatchObject({
      ok: false,
      code: 'model_not_found',
    })
  })
})

describe('M3 提议卡片与更新执行', () => {
  function setRepoState(projectId: number, verdict: string, canPull: number, status = 'behind') {
    const now = new Date().toISOString()
    db.prepare('DELETE FROM repo_state WHERE project_id = ?').run(projectId)
    db.prepare(
      `INSERT INTO repo_state (project_id, checked_at, status, ahead, behind, verdict, can_pull, incoming, attempt_at, attempt_status, error)
       VALUES (?, ?, ?, 0, 2, ?, ?, '[]', ?, ?, NULL)`,
    ).run(projectId, now, status, verdict, canPull, now, status)
  }

  function createProposalSession(projectId: number) {
    const session = createSession(db, '提案测试')
    const message = addMessage(db, {
      sessionId: session.id,
      role: 'tool',
      kind: 'proposal',
      content: '{"ok":true}',
      toolCallId: 'call_prop',
      toolName: 'propose_update',
      meta: {
        summary: '提议更新 1 个仓库',
        proposal: {
          items: [{ projectId, name: 'proj', reason: '有 2 个新提交' }],
          skipped: [],
          status: 'pending',
          results: null,
        },
      },
    })
    return { session, message }
  }

  it('非提议消息/不存在消息 apply 返回 400 或 404', async () => {
    const session = createSession(db, '普通消息')
    const userMsg = addMessage(db, {
      sessionId: session.id,
      role: 'user',
      content: '你好',
    })
    const res = await fetch(`${baseUrl}/api/agent/messages/${userMsg.id}/apply`, { method: 'POST' })
    expect(res.status).toBe(400)
    const missing = await fetch(`${baseUrl}/api/agent/messages/99999/apply`, { method: 'POST' })
    expect(missing.status).toBe(404)
  })

  it('点击应用前重新校验：项目已不可更新时全部 skipped，不启动任务并回写卡片', async () => {
    const projectId = insertProject(db, {
      name: 'proj',
      path: path.join(root, 'proj'),
      remoteUrl: null,
      category: '',
      record: '',
    })
    setRepoState(projectId, 'diverged', 0)
    const { message } = createProposalSession(projectId)

    const res = await fetch(`${baseUrl}/api/agent/messages/${message.id}/apply`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      task: null
      message: { meta: { proposal: { status: string; results: { outcome: string; reason: string }[] } } }
    }
    expect(body.task).toBeNull()
    const proposal = body.message.meta.proposal
    expect(proposal.status).toBe('done')
    expect(proposal.results).toHaveLength(1)
    expect(proposal.results[0]?.outcome).toBe('skipped')
    expect(proposal.results[0]?.reason).toContain('分叉')

    // 已完成卡片再次点击返回 409
    const second = await fetch(`${baseUrl}/api/agent/messages/${message.id}/apply`, { method: 'POST' })
    expect(second.status).toBe(409)
  })

  it('可执行提议启动 apply 任务，任务收尾把结果回写到卡片，重复点击返回 409', async () => {
    const projectId = insertProject(db, {
      name: 'proj',
      path: path.join(root, 'proj-not-a-repo'),
      remoteUrl: null,
      category: '',
      record: '',
    })
    fs.mkdirSync(path.join(root, 'proj-not-a-repo'), { recursive: true })
    setRepoState(projectId, 'safe', 1, 'behind')
    const { message } = createProposalSession(projectId)

    const res = await fetch(`${baseUrl}/api/agent/messages/${message.id}/apply`, { method: 'POST' })
    expect(res.status).toBe(202)
    const body = (await res.json()) as {
      task: { id: string; kind: string } | null
      message: { meta: { proposal: { status: string } } }
    }
    expect(body.task).not.toBeNull()
    expect(body.task?.kind).toBe('apply')
    expect(body.message.meta.proposal.status).toBe('running')

    const done = await waitFor(() => {
      const fresh = getMessage(db, message.id)
      const meta = fresh?.meta as { proposal?: { status: string; results: unknown[] | null } } | null
      return meta?.proposal?.status === 'done' && meta.proposal.results ? meta.proposal : null
    })
    const results = done.results ?? []
    expect(results).toHaveLength(1)
    const result = results[0] as { projectId: number; outcome: string; reason: string | null }
    expect(result.projectId).toBe(projectId)
    expect(['updated', 'already_up_to_date', 'skipped', 'failed']).toContain(result.outcome)
    expect(result.reason).toBeTruthy()

    const second = await fetch(`${baseUrl}/api/agent/messages/${message.id}/apply`, { method: 'POST' })
    expect(second.status).toBe(409)
  })
})
