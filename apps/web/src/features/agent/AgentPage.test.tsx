import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { http, HttpResponse } from 'msw'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentMessage, AgentSession } from '@roost/core'
import { server } from '@/test/mocks/server'
import { FakeEventSource } from '@/test/setup'
import { useUiStore } from '@/store/ui'
import { AgentPage } from './AgentPage'
import { resetAgentStoreForTests } from './store'

const createdAt = '2026-12-29T10:00:00.000Z'

function message(overrides: Partial<AgentMessage> & Pick<AgentMessage, 'id' | 'role'>): AgentMessage {
  return {
    sessionId: 1,
    kind: 'text',
    content: '',
    toolCallId: null,
    toolName: null,
    toolCalls: null,
    status: 'done',
    error: null,
    meta: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  }
}

const baseSettings = {
  gitTimeoutMs: 120_000,
  concurrency: 4,
  confirmThreshold: 20,
  readmeImages: false,
  scanDirs: [],
  imageHosts: [],
  agentBaseUrl: 'https://api.example.invalid/v1',
  agentApiKeyConfigured: true,
  agentModel: 'test-model',
  agentContextChars: 200_000,
  agentSharePaths: true,
}

const session: AgentSession = {
  id: 1,
  title: '更新建议',
  createdAt,
  updatedAt: createdAt,
}

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 0 } },
  })
}

function renderAgent(path = '/agent/1') {
  const client = makeClient()
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/agent" element={<AgentPage />} />
          <Route path="/agent/:sessionId" element={<AgentPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  resetAgentStoreForTests()
  window.localStorage.clear()
  useUiStore.setState({ settingsOpen: false })
  server.use(
    http.get('/api/settings', () => HttpResponse.json({ settings: baseSettings })),
    http.get('/api/projects', () => HttpResponse.json({ projects: [] })),
    http.get('/api/agent/sessions', () =>
      HttpResponse.json({ sessions: [{ ...session, running: false }] }),
    ),
    http.get('/api/agent/sessions/:id/messages', () =>
      HttpResponse.json({
        session: { ...session, running: false },
        messages: [],
        activeRun: null,
      }),
    ),
  )
})

afterEach(() => {
  resetAgentStoreForTests()
  window.localStorage.clear()
})

describe('Agent 页面', () => {
  it('未配置时显示引导页与「去设置」，不能发消息', async () => {
    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({
          settings: { ...baseSettings, agentBaseUrl: '', agentModel: '' },
        }),
      ),
    )
    renderAgent('/agent')
    expect(await screen.findByRole('heading', { name: 'Roost Agent' })).toBeTruthy()
    expect(screen.getByText(/只有你在 Agent 里发送消息时才会调用模型服务/)).toBeTruthy()
    expect(screen.queryByLabelText('给 Agent 发消息')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '去设置' }))
    expect(useUiStore.getState().settingsOpen).toBe(true)
  })

  it('发送消息：SSE 流式更新正文、运行中只留停止、停止后保留半截回复并可重发', async () => {
    let posted: unknown = null
    let stopped = false
    const stored: AgentMessage[] = []
    server.use(
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: stored,
          activeRun: null,
        }),
      ),
      http.post('/api/agent/sessions/:id/messages', async ({ request }) => {
        posted = await request.json()
        return HttpResponse.json({ runId: 'run-1', sessionId: 1 }, { status: 202 })
      }),
      http.post('/api/agent/runs/:runId/stop', () => {
        stopped = true
        return HttpResponse.json({ stopped: true })
      }),
    )
    renderAgent('/agent/1')
    const box = (await screen.findByLabelText('给 Agent 发消息')) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '有哪些仓库推荐更新？' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    expect(posted).toEqual({ content: '有哪些仓库推荐更新？' })
    const source = FakeEventSource.instances[0]!
    expect(source.url).toContain('/api/agent/runs/run-1/events?cursor=0')

    // 运行中：输入框禁用，只留停止按钮
    expect((screen.getByLabelText('给 Agent 发消息') as HTMLTextAreaElement).disabled).toBe(true)
    const stopButton = await screen.findByRole('button', { name: '停止' })

    const userMsg = message({ id: 10, role: 'user', content: '有哪些仓库推荐更新？' })
    const startMsg = message({ id: 11, role: 'assistant', content: '', status: 'streaming' })
    stored.push(userMsg, startMsg)
    source.emit({ type: 'user_message', message: userMsg })
    source.emit({ type: 'assistant_start', message: startMsg })
    source.emit({ type: 'assistant_delta', messageId: 11, delta: '先查一下清单' })
    expect(await screen.findByText('先查一下清单')).toBeTruthy()

    fireEvent.click(stopButton)
    await waitFor(() => expect(stopped).toBe(true))

    const endMsg = message({ id: 11, role: 'assistant', content: '先查一下清单', status: 'stopped' })
    stored[1] = endMsg
    source.emit({ type: 'assistant_end', message: endMsg })
    source.emit({ type: 'turn_end', status: 'stopped', error: null })
    source.emit({ type: 'closed' })

    expect(await screen.findByText(/已停止/)).toBeTruthy()
    expect(screen.getByText('先查一下清单')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重发' })).toBeTruthy()
    await waitFor(() =>
      expect((screen.getByLabelText('给 Agent 发消息') as HTMLTextAreaElement).disabled).toBe(false),
    )
  })

  it('用户与 Agent 消息都带悬浮时间（time 元素，今天显示 HH:mm）', async () => {
    const stamp = new Date().toISOString()
    server.use(
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [
            message({ id: 1, role: 'user', content: '问个问题', createdAt: stamp, updatedAt: stamp }),
            message({
              id: 2,
              role: 'assistant',
              content: '这是回答',
              createdAt: stamp,
              updatedAt: stamp,
            }),
          ],
          activeRun: null,
        }),
      ),
    )
    renderAgent('/agent/1')
    expect(await screen.findByText('这是回答')).toBeTruthy()
    const times = Array.from(document.querySelectorAll('time.agent-msg-time'))
    expect(times).toHaveLength(2)
    for (const el of times) {
      expect(el.getAttribute('datetime')).toBe(stamp)
      expect(el.textContent).toMatch(/^\d{2}:\d{2}$/)
    }
  })

  it('只有每轮最终回复带时间，工具调用前的过程消息不显示时间', async () => {
    const stamp = new Date().toISOString()
    server.use(
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [
            message({ id: 1, role: 'user', content: '看下更新', createdAt: stamp, updatedAt: stamp }),
            message({
              id: 2,
              role: 'assistant',
              content: '我先确认一下仓库状态',
              toolCalls: [{ id: 'c1', name: 'list_projects', arguments: '{}' }],
              createdAt: stamp,
              updatedAt: stamp,
            }),
            message({
              id: 3,
              role: 'tool',
              kind: 'tool_step',
              toolCallId: 'c1',
              toolName: 'list_projects',
              content: '[]',
              status: 'done',
              meta: { summary: '查看项目列表' },
              createdAt: stamp,
              updatedAt: stamp,
            }),
            message({
              id: 4,
              role: 'assistant',
              content: '最终更新结果',
              createdAt: stamp,
              updatedAt: stamp,
            }),
          ],
          activeRun: null,
        }),
      ),
    )
    renderAgent('/agent/1')
    expect(await screen.findByText('最终更新结果')).toBeTruthy()
    const times = Array.from(document.querySelectorAll('time.agent-msg-time'))
    expect(times).toHaveLength(2)
    const intermediate = screen.getByText('我先确认一下仓库状态').closest('.agent-msg')
    expect(intermediate?.querySelector('time')).toBeNull()
    const final = screen.getByText('最终更新结果').closest('.agent-msg')
    expect(final?.querySelector('time')).not.toBeNull()
  })

  it('会话运行中切换会话：侧栏仍显示转圈，运行结束后自动停止', async () => {
    const other = {
      ...session,
      id: 2,
      title: '另一个会话',
      updatedAt: '2026-12-28T10:00:00.000Z',
      running: false,
    }
    const list = [{ ...session, id: 1, title: '运行中的会话', running: false }, other]
    server.use(
      http.get('/api/agent/sessions', () => HttpResponse.json({ sessions: list })),
      http.get('/api/agent/sessions/:id/messages', ({ params }) => {
        const id = Number(params.id)
        const found = list.find((item) => item.id === id)!
        return HttpResponse.json({
          session: found,
          messages:
            id === 2
              ? [message({ id: 30, sessionId: 2, role: 'user', content: '在另一个会话里' })]
              : [],
          activeRun: null,
        })
      }),
      http.post('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({ runId: 'run-a', sessionId: 1 }, { status: 202 }),
      ),
    )
    renderAgent('/agent/1')
    await screen.findByRole('heading', { name: '运行中的会话' })
    const sidebar = screen.getByRole('complementary', { name: '会话列表' })
    fireEvent.change(screen.getByLabelText('给 Agent 发消息'), { target: { value: '开始处理' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    expect(within(sidebar).getByLabelText('运行中')).toBeTruthy()

    fireEvent.click(within(sidebar).getByRole('button', { name: '另一个会话' }))
    expect(await screen.findByRole('heading', { name: '另一个会话' })).toBeTruthy()
    expect(await screen.findByText('在另一个会话里')).toBeTruthy()
    expect(within(sidebar).getByLabelText('运行中')).toBeTruthy()

    FakeEventSource.instances[0]!.emit({ type: 'closed' })
    await waitFor(() => expect(within(sidebar).queryByLabelText('运行中')).toBeNull())
  })

  it('工具步骤折叠展示摘要，失败标红', async () => {
    server.use(
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [
            message({ id: 1, role: 'user', content: '找部署项目' }),
            message({
              id: 2,
              role: 'assistant',
              status: 'done',
              toolCalls: [{ id: 'call_1', name: 'search_records', arguments: '{"query":"部署"}' }],
            }),
            message({
              id: 3,
              role: 'tool',
              kind: 'tool_step',
              toolCallId: 'call_1',
              toolName: 'search_records',
              content: '工具错误：数据库忙',
              status: 'error',
              error: '数据库忙',
              meta: { summary: '搜索记录：部署' },
            }),
          ],
          activeRun: null,
        }),
      ),
    )
    renderAgent('/agent/1')
    expect(await screen.findByText('搜索记录：部署')).toBeTruthy()
    expect(screen.getByText('失败')).toBeTruthy()
    expect(screen.getByText(/"query": "部署"/)).toBeTruthy()
  })

  it('更新提议卡片：点击「更新这 N 个」调用 apply，展示四类结果并轮询回写', async () => {
    let applied = false
    let followUp: unknown = null
    const proposalMessage = (status: 'pending' | 'running' | 'done'): AgentMessage =>
      message({
        id: 3,
        role: 'tool',
        kind: 'proposal',
        toolCallId: 'call_prop',
        toolName: 'propose_update',
        content: '{"ok":true}',
        status: 'done',
        meta: {
          summary: '提议更新 1 个仓库',
          proposal: {
            items: [{ projectId: 5, name: 'demo', reason: '有 2 个新提交' }],
            skipped: [],
            status,
            results:
              status === 'done'
                ? [
                    {
                      projectId: 5,
                      name: 'demo',
                      outcome: 'updated',
                      reason: '快进 2 个提交',
                    },
                  ]
                : null,
          },
        },
      })

    server.use(
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [
            message({ id: 1, role: 'user', content: '哪些要更新？' }),
            message({ id: 2, role: 'assistant', content: '建议更新 demo。' }),
            proposalMessage('pending'),
            message({ id: 4, role: 'assistant', content: '确认后点击卡片更新。' }),
          ],
          activeRun: null,
        }),
      ),
      http.post('/api/agent/messages/:id/apply', () => {
        applied = true
        return HttpResponse.json(
          {
            task: { id: 'task-1', kind: 'apply', status: 'running' },
            message: proposalMessage('running'),
          },
          { status: 202 },
        )
      }),
      http.get('/api/agent/messages/3', () =>
        HttpResponse.json({ message: proposalMessage(applied ? 'done' : 'pending') }),
      ),
      http.post('/api/agent/sessions/:id/messages', async ({ request }) => {
        followUp = await request.json()
        return HttpResponse.json({ runId: 'run-follow', sessionId: 1 }, { status: 202 })
      }),
    )

    renderAgent('/agent/1')
    const cardTitle = await screen.findByText('更新提议')
    expect(screen.getByText('1 个仓库')).toBeTruthy()
    expect(screen.getByText('待确认')).toBeTruthy()
    expect(screen.getByText('可更新')).toBeTruthy()
    expect(screen.getAllByText('demo').length).toBeGreaterThan(0)
    // 提议卡片排在同一轮最终回复之后，避免「弹卡后又接内容」
    const finalReply = screen.getByText('确认后点击卡片更新。')
    expect(finalReply.compareDocumentPosition(cardTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText('有 2 个新提交')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '更新这 1 个' }))
    expect(await screen.findByText('正在更新…')).toBeTruthy()
    expect(applied).toBe(true)

    expect(await screen.findByText('已更新', {}, { timeout: 3000 })).toBeTruthy()
    expect(screen.getByText('快进 2 个提交')).toBeTruthy()
    expect(screen.getByText('都处理完了：1 个仓库已更新。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '更新这 1 个' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '继续分析' }))
    await waitFor(() => expect(followUp).not.toBeNull())
    const content = (followUp as { content: string }).content
    expect(content).toContain('已更新（1 个）：demo')
    expect(content).toContain('还有哪些仓库可以更新')
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    expect(FakeEventSource.instances[0]!.url).toContain('/api/agent/runs/run-follow/events?cursor=0')
  })

  it('同一轮工具调用达到 3 个时折叠成一组，失败数量在摘要上可见', async () => {
    server.use(
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [
            message({ id: 1, role: 'user', content: '查三个项目' }),
            message({
              id: 2,
              role: 'assistant',
              status: 'done',
              toolCalls: [
                { id: 'c1', name: 'get_project', arguments: '{"id":1}' },
                { id: 'c2', name: 'get_project', arguments: '{"id":2}' },
              ],
            }),
            message({
              id: 3,
              role: 'tool',
              kind: 'tool_step',
              toolCallId: 'c1',
              toolName: 'get_project',
              content: '{}',
              meta: { summary: '查看项目详情' },
            }),
            message({
              id: 4,
              role: 'tool',
              kind: 'tool_step',
              toolCallId: 'c2',
              toolName: 'get_project',
              content: '工具错误',
              status: 'error',
              error: '读失败',
              meta: { summary: '查看项目详情' },
            }),
            message({
              id: 5,
              role: 'assistant',
              status: 'done',
              toolCalls: [{ id: 'c3', name: 'get_project', arguments: '{"id":3}' }],
            }),
            message({
              id: 6,
              role: 'tool',
              kind: 'tool_step',
              toolCallId: 'c3',
              toolName: 'get_project',
              content: '{}',
              meta: { summary: '查看项目详情' },
            }),
          ],
          activeRun: null,
        }),
      ),
    )
    renderAgent('/agent/1')
    const summary = await screen.findByText('3 次工具调用')
    expect(screen.getByText('失败 1 个')).toBeTruthy()
    expect(summary.closest('details')?.hasAttribute('open')).toBe(false)
  })

  it('发送按钮左侧显示上下文圆环；达到 90% 压缩阈值时提示下一轮会省略最早对话', async () => {
    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({ settings: { ...baseSettings, agentContextChars: 10_000 } }),
      ),
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [
            message({ id: 1, role: 'user', content: '旧问题' }),
            message({
              id: 2,
              role: 'assistant',
              status: 'done',
              toolCalls: [{ id: 'call_old', name: 'get_project', arguments: '{"id":1}' }],
            }),
            message({
              id: 3,
              role: 'tool',
              kind: 'tool_step',
              toolCallId: 'call_old',
              toolName: 'get_project',
              content: 'x'.repeat(12_000),
            }),
            message({ id: 4, role: 'user', content: '新问题' }),
          ],
          activeRun: null,
        }),
      ),
    )
    renderAgent('/agent/1')
    const trigger = await screen.findByRole('button', { name: '查看上下文占用（100%）' })
    expect(screen.getByText('100%')).toBeTruthy()
    expect(trigger.getAttribute('title')).toContain('超过 90% 压缩阈值')
    expect(trigger.getAttribute('title')).toContain('下一轮会省略最早的 3 条消息')
    const sendButton = screen.getByRole('button', { name: '发送' })
    expect(
      trigger.compareDocumentPosition(sendButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    expect(screen.queryByRole('dialog', { name: '上下文占用详情' })).toBeNull()
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const panel = await screen.findByRole('dialog', { name: '上下文占用详情' })
    expect(panel.textContent).toContain('9,000 字符')
    expect(panel.textContent).toContain('下一轮会省略最早的 3 条消息')
    expect(panel.textContent).toContain('不调用模型做摘要')

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '上下文占用详情' })).toBeNull(),
    )
    fireEvent.click(trigger)
    await screen.findByRole('dialog', { name: '上下文占用详情' })
    fireEvent.mouseDown(document.body)
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '上下文占用详情' })).toBeNull(),
    )
  })

  it('上下文面板：未到压缩阈值时显示距离 90% 还剩多少字符', async () => {
    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({ settings: { ...baseSettings, agentContextChars: 1000 } }),
      ),
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [message({ id: 1, role: 'user', content: '你好' })],
          activeRun: null,
        }),
      ),
    )
    renderAgent('/agent/1')
    const trigger = await screen.findByRole('button', { name: /查看上下文占用/ })
    fireEvent.click(trigger)
    const panel = await screen.findByRole('dialog', { name: '上下文占用详情' })
    expect(panel.textContent).toContain('距离压缩阈值还有')
    expect(panel.textContent).toContain('900 字符')
    expect(panel.textContent).toContain('仅统计历史对话')
  })

  it('更新提议结果：本地汇总四类结果，失败保留原因', async () => {
    server.use(
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...session, running: false },
          messages: [
            message({ id: 1, role: 'user', content: '批量更新' }),
            message({
              id: 2,
              role: 'tool',
              kind: 'proposal',
              toolCallId: 'call_prop',
              toolName: 'propose_update',
              content: '{"ok":true}',
              status: 'done',
              meta: {
                summary: '提议更新 4 个仓库',
                proposal: {
                  items: [
                    { projectId: 5, name: 'demo', reason: '有新提交' },
                    { projectId: 6, name: 'docs', reason: '有新提交' },
                    { projectId: 7, name: 'tool', reason: '有新提交' },
                    { projectId: 8, name: 'old', reason: '有新提交' },
                  ],
                  skipped: [],
                  status: 'done',
                  results: [
                    { projectId: 5, name: 'demo', outcome: 'updated', reason: '快进 1 个提交' },
                    { projectId: 6, name: 'docs', outcome: 'already_up_to_date', reason: null },
                    { projectId: 7, name: 'tool', outcome: 'skipped', reason: '已归档' },
                    {
                      projectId: 8,
                      name: 'old',
                      outcome: 'failed',
                      reason: '工作区有未提交改动',
                    },
                  ],
                },
              },
            }),
          ],
          activeRun: null,
        }),
      ),
    )
    renderAgent('/agent/1')
    expect(
      await screen.findByText(
        '处理完成：已更新 1 个，已是最新 1 个，已跳过 1 个，更新失败 1 个。失败原因见下方。',
      ),
    ).toBeTruthy()
    expect(screen.getByText('工作区有未提交改动')).toBeTruthy()
    expect(screen.getByRole('button', { name: '继续分析' })).toBeTruthy()
  })

  it('进入 /agent 自动打开上次的会话', async () => {
    window.localStorage.setItem('roost.agent.lastSessionId', '2')
    const recent = { ...session, id: 1, title: '最近的会话', running: false }
    const remembered = {
      ...session,
      id: 2,
      title: '上次打开的会话',
      updatedAt: '2026-12-28T10:00:00.000Z',
      running: false,
    }
    server.use(
      http.get('/api/agent/sessions', () =>
        HttpResponse.json({ sessions: [recent, remembered] }),
      ),
      http.get('/api/agent/sessions/:id/messages', ({ params }) => {
        const found = [recent, remembered].find((item) => item.id === Number(params.id))!
        return HttpResponse.json({
          session: found,
          messages: [
            message({ id: 5, sessionId: found.id, role: 'user', content: '上次聊到这里' }),
          ],
          activeRun: null,
        })
      }),
    )
    renderAgent('/agent')
    expect(await screen.findByRole('heading', { name: '上次打开的会话' })).toBeTruthy()
    expect(await screen.findByText('上次聊到这里')).toBeTruthy()
  })

  it('上次的会话不在了：顶部提示并打开最近的会话', async () => {
    window.localStorage.setItem('roost.agent.lastSessionId', '999')
    renderAgent('/agent')
    expect(await screen.findByRole('heading', { name: '更新建议' })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('上次打开的会话已经不在了')
    expect(window.localStorage.getItem('roost.agent.lastSessionId')).toBe('1')
  })

  it('上次的会话不在了且没有其他会话：显示新对话区并提示', async () => {
    window.localStorage.setItem('roost.agent.lastSessionId', '999')
    server.use(http.get('/api/agent/sessions', () => HttpResponse.json({ sessions: [] })))
    renderAgent('/agent')
    expect(await screen.findByRole('heading', { name: '有什么可以帮你？' })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('上次打开的会话已经不在了')
    expect(window.localStorage.getItem('roost.agent.lastSessionId')).toBeNull()
  })

  it('没有会话时直接显示聊天区，首条消息发送后才创建会话并进入对话', async () => {
    let createdSession: AgentSession | null = null
    const posted: unknown[] = []
    const created = { ...session, id: 9, title: '新对话' }
    server.use(
      http.get('/api/agent/sessions', () =>
        HttpResponse.json({
          sessions: createdSession ? [{ ...createdSession, running: true }] : [],
        }),
      ),
      http.post('/api/agent/sessions', () => {
        createdSession = created
        return HttpResponse.json({ session: created })
      }),
      http.post('/api/agent/sessions/:id/messages', async ({ request }) => {
        posted.push(await request.json())
        return HttpResponse.json({ runId: 'run-9', sessionId: 9 }, { status: 202 })
      }),
      http.get('/api/agent/sessions/:id/messages', () =>
        HttpResponse.json({
          session: { ...created, running: true },
          messages: [message({ id: 21, sessionId: 9, role: 'user', content: '你好' })],
          activeRun: { id: 'run-9' },
        }),
      ),
    )
    renderAgent('/agent')
    expect(await screen.findByRole('heading', { name: '有什么可以帮你？' })).toBeTruthy()
    expect(screen.queryByText('开始一段新对话')).toBeNull()
    expect(screen.queryByRole('complementary', { name: '会话列表' })).toBeNull()

    fireEvent.change(screen.getByLabelText('给 Agent 发消息'), { target: { value: '你好' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(posted).toEqual([{ content: '你好' }]))
    expect(createdSession).not.toBeNull()
    expect(await screen.findByRole('heading', { name: '新对话' })).toBeTruthy()
    expect(await screen.findByText('你好')).toBeTruthy()
    expect(await screen.findByRole('complementary', { name: '会话列表' })).toBeTruthy()
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    expect(FakeEventSource.instances[0]!.url).toContain('/api/agent/runs/run-9/events?cursor=0')
  })

  it('点「新对话」先进入草稿输入区，不立即创建空会话', async () => {
    let created = false
    server.use(
      http.post('/api/agent/sessions', () => {
        created = true
        return HttpResponse.json({ session })
      }),
    )
    renderAgent('/agent/1')
    await screen.findByRole('heading', { name: '更新建议' })
    fireEvent.click(screen.getByRole('button', { name: '新对话' }))
    expect(await screen.findByRole('heading', { name: '有什么可以帮你？' })).toBeTruthy()
    expect(created).toBe(false)
    expect(screen.getByRole('complementary', { name: '会话列表' })).toBeTruthy()
  })

  it('会话侧栏：按今天/更早分组，可搜索过滤，并显示本地仓库统计', async () => {
    const now = new Date()
    const today = { ...session, updatedAt: now.toISOString(), running: false }
    const earlier = {
      ...session,
      id: 2,
      title: '部署项目梳理',
      updatedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
      running: false,
    }
    server.use(
      http.get('/api/agent/sessions', () => HttpResponse.json({ sessions: [today, earlier] })),
      http.get('/api/projects', () =>
        HttpResponse.json({
          projects: [
            { id: 1, name: 'a', attention: 'ready' },
            { id: 2, name: 'b', attention: 'synced' },
            { id: 3, name: 'c', attention: 'ready' },
          ],
        }),
      ),
    )
    renderAgent('/agent/1')
    const sidebar = await screen.findByRole('complementary', { name: '会话列表' })
    expect(await within(sidebar).findByText('今天')).toBeTruthy()
    expect(within(sidebar).getByText('更早')).toBeTruthy()
    expect(within(sidebar).getByText('更新建议')).toBeTruthy()
    expect(within(sidebar).getByText('部署项目梳理')).toBeTruthy()

    const foot = await within(sidebar).findByText(/本地仓库/)
    expect(foot.textContent?.replace(/\s+/g, ' ')).toContain('本地仓库 3')
    expect(within(sidebar).getByText(/可更新/).textContent?.replace(/\s+/g, ' ')).toContain(
      '可更新 2',
    )

    const search = screen.getByLabelText('搜索会话')
    fireEvent.change(search, { target: { value: '部署' } })
    expect(within(sidebar).queryByText('更新建议')).toBeNull()
    expect(within(sidebar).getByText('部署项目梳理')).toBeTruthy()

    fireEvent.change(search, { target: { value: '不存在' } })
    expect(within(sidebar).getByText('没有匹配的会话')).toBeTruthy()

    fireEvent.change(search, { target: { value: '' } })
    expect(within(sidebar).getByText('更新建议')).toBeTruthy()
  })

  it('会话列表：可重命名；删除需确认且永久删除', async () => {
    let renamedTo: unknown = null
    let deleted = false
    server.use(
      http.patch('/api/agent/sessions/:id', async ({ request }) => {
        const body = (await request.json()) as { title: string }
        renamedTo = body.title
        return HttpResponse.json({ session: { ...session, title: body.title } })
      }),
      http.delete('/api/agent/sessions/:id', () => {
        deleted = true
        return HttpResponse.json({ deleted: true })
      }),
    )
    renderAgent('/agent/1')
    await screen.findByRole('heading', { name: '更新建议' })

    fireEvent.click(await screen.findByRole('button', { name: '重命名会话 更新建议' }))
    const input = screen.getByLabelText('会话标题')
    fireEvent.change(input, { target: { value: '我的新标题' } })
    fireEvent.click(screen.getByRole('button', { name: '保存重命名' }))
    await waitFor(() => expect(renamedTo).toBe('我的新标题'))
    expect(await screen.findByRole('heading', { name: '我的新标题' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '删除会话 我的新标题' }))
    expect(await screen.findByRole('dialog', { name: '删除会话' })).toBeTruthy()
    expect(screen.getByText(/永久删除，无法恢复/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() => expect(deleted).toBe(true))
  })
})
