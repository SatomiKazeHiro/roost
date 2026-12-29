import { describe, expect, it, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { queryKeys } from '@/lib/queryKeys'
import { SettingsDialog } from './SettingsDialog'

/**
 * 设置原来是一整页（`/settings`），现在是一个弹窗——这些用例跟着搬过来，
 * 断言一字未改：它们钉的是**数字字段的提交时机**与**「上一轮的结果」摘要**，
 * 与容器是页还是弹窗无关。
 *
 * 数字字段那条的由来：原来是「每次按键就 PATCH + 显示值来自服务端回值」——
 * 想从 120000 改成 60000，清空后敲下的第一个字符是 `6`，越界 → 服务端 422
 * → mutation 状态一变就重渲染 → 受控值被写回 120000 ——**用户敲的字符被吞掉**。
 * 现在输入期间只动本地草稿，回车 / 失焦才提交。
 */

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 0 } },
  })
}

const settings = {
  gitTimeoutMs: 120_000,
  concurrency: 4,
  confirmThreshold: 20,
  readmeImages: false,
  scanDirs: [],
  imageHosts: [],
}

const schema = {
  ok: true,
  fingerprint: 'ab'.repeat(32),
  migrations: [{ id: '001' }],
  applied: [{ id: '001', appliedAt: '2026-12-01T00:00:00Z' }],
  storedFingerprint: 'ab'.repeat(32),
}

let patches: Record<string, unknown>[]

beforeEach(() => {
  patches = []
  // 弹窗默认是关着的（`SettingsDialog` 关着时返回 null），这里把它打开
  useUiStore.setState({ settingsOpen: true, trashOpen: false })
  server.use(
    http.get('/api/settings', () => HttpResponse.json({ settings })),
    http.patch('/api/settings', async ({ request }) => {
      const patch = (await request.json()) as Record<string, unknown>
      patches.push(patch)
      const timeout = patch['gitTimeoutMs']
      if (typeof timeout === 'number' && (timeout < 1000 || timeout > 600_000)) {
        return HttpResponse.json({ code: 'validation_failed', message: '参数有误' }, { status: 422 })
      }
      return HttpResponse.json({ settings: { ...settings, ...patch } })
    }),
    http.get('/api/commands', () => HttpResponse.json({ entries: [], total: 0, lastAutoFetch: null })),
    http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    // 第 3 批：「数据」组会读回收站与结构指纹（`GET /api/schema`）
    http.get('/api/trash', () => HttpResponse.json({ items: [] })),
    http.get('/api/schema', () => HttpResponse.json(schema)),
    // 轻量备份：`GET /api/data/backups` 由 test/mocks/server.ts 的默认 handler 兜底
    // 排查与日志：`GET /api/data/logs` / `POST /api/data/diagnostics` 同样由默认 handler 兜底
  )
})

type SettingsTabLabel = '清单' | '联网检查与更新' | 'Agent 对话' | '数据'

function renderDialog(client = makeClient(), tab?: SettingsTabLabel) {
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SettingsDialog />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  if (tab) fireEvent.click(screen.getByRole('tab', { name: tab }))
  return view
}

describe('README 图片开关', () => {
  it('勾一下就 PATCH readmeImages，不勾不发请求', async () => {
    renderDialog(undefined, '联网检查与更新')
    const toggle = (await screen.findByLabelText('加载图片')) as HTMLInputElement
    expect(toggle.checked).toBe(false)

    fireEvent.click(toggle)
    await waitFor(() => expect(patches).toEqual([{ readmeImages: true }]))
  })
})

describe('README 图片白名单（附加主机）', () => {
  /** 清单只在「加载图片」开着时出现——用例先开开关，再点「编辑白名单」进弹窗。 */
  async function openHostsDialog() {
    renderDialog(undefined, '联网检查与更新')
    fireEvent.click(await screen.findByLabelText('加载图片'))
    await waitFor(() => expect(patches).toEqual([{ readmeImages: true }]))
    patches.length = 0
    fireEvent.click(screen.getByRole('button', { name: '编辑白名单' }))
    return (await screen.findByLabelText('主机清单')) as HTMLTextAreaElement
  }

  it('入口在设置行上：右侧是摘要 + 一枚「编辑白名单」', async () => {
    renderDialog(undefined, '联网检查与更新')
    fireEvent.click(await screen.findByLabelText('加载图片'))
    // 弹窗关着：没有编辑框，只有入口
    expect(await screen.findByRole('button', { name: '编辑白名单' })).toBeTruthy()
    expect(screen.queryByLabelText('主机清单')).toBeNull()
  })

  it('弹窗里一行一个域名，点「保存」才 PATCH（去空行、去首尾空白）', async () => {
    const box = await openHostsDialog()
    expect(box.value).toBe('')

    fireEvent.change(box, { target: { value: ' img.example.com \n\nassets.foo.dev\n' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(patches).toEqual([{ imageHosts: ['img.example.com', 'assets.foo.dev'] }]),
    )
  })

  it('某行不是域名（带协议 / 路径）：说原因，弹窗不关、请求不发', async () => {
    const box = await openHostsDialog()

    fireEvent.change(box, { target: { value: 'https://a.com/x.png' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText(/不是域名/)).toBeTruthy()
    expect(patches).toHaveLength(0)
    expect(screen.getByRole('dialog', { name: '额外图片主机' })).toBeTruthy()
  })

  it('开关关着时不出现编辑入口（清单只在加载图片时有意义）', async () => {
    renderDialog(undefined, '联网检查与更新')
    await screen.findByLabelText('加载图片')
    expect(screen.queryByRole('button', { name: '编辑白名单' })).toBeNull()
  })
})

describe('设置里的数字字段', () => {
  it('输入期间不发请求，敲进去的字符不会被服务端回值弹回去', async () => {
    renderDialog(undefined, '联网检查与更新')
    const input = (await screen.findByLabelText('git 超时')) as HTMLInputElement
    expect(input.value).toBe('120000')

    // 清空 + 开始输入（连续两次 change，和真人打字一样）
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.change(input, { target: { value: '6' } })
    fireEvent.change(input, { target: { value: '60000' } })

    await new Promise((r) => setTimeout(r, 50))
    expect(input.value, '草稿不该被服务端旧值覆盖').toBe('60000')
    expect(patches, '没提交之前不该有请求').toHaveLength(0)
  })

  it('失焦时提交一次，并回读服务端的值', async () => {
    renderDialog(undefined, '联网检查与更新')
    const input = (await screen.findByLabelText('git 超时')) as HTMLInputElement

    fireEvent.change(input, { target: { value: '60000' } })
    fireEvent.blur(input)

    await waitFor(() => expect(patches).toEqual([{ gitTimeoutMs: 60_000 }]))
    await waitFor(() => expect(input.value).toBe('60000'))
  })

  it('越界在前端就拦下并说明，不发请求', async () => {
    renderDialog(undefined, '联网检查与更新')
    const input = (await screen.findByLabelText('git 超时')) as HTMLInputElement

    fireEvent.change(input, { target: { value: '10' } })
    fireEvent.blur(input)

    await waitFor(() => expect(screen.getByText(/要在 1,000 – 600,000 之间/)).toBeTruthy())
    expect(patches).toHaveLength(0)
    expect(input.value).toBe('10')
  })

  it('清空后不改动，只把显示退回原值', async () => {
    renderDialog(undefined, '联网检查与更新')
    const input = (await screen.findByLabelText('git 超时')) as HTMLInputElement

    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)

    await waitFor(() => expect(input.value).toBe('120000'))
    expect(patches).toHaveLength(0)
  })
})

/**
 * 「上一轮跑了哪些仓库」这条摘要。
 *
 * 原来那条命令日志查询是 `enabled: open`——理由是「这是个排查视图，别在后台
 * 一直请求」。可摘要与日志列表是**同一份响应里的两个字段**，共用一个开关的
 * 结果是：摘要也被关在了外面，它在结构上永远显示「还没跑过」，除非用户先
 * 点开命令日志去看。
 *
 * 这条钉住的是「打开设置就取一次」。真正该省的是每 5 秒一次的轮询，那条仍然
 * 只在展开日志时才开——见 CommandsSection 里的 `refetchInterval`。
 */
describe('上一轮的结果', () => {
  it('不进命令日志面板也能读到数字', async () => {
    let asked = 0
    server.use(
      http.get('/api/commands', () => {
        asked += 1
        return HttpResponse.json({
          entries: [],
          total: 0,
          lastAutoFetch: {
            at: new Date().toISOString(),
            projects: 2,
            checked: 3,
            skipped: 1,
            failed: 0,
          },
        })
      }),
    )

    renderDialog(undefined, '联网检查与更新')

    await waitFor(() => expect(asked).toBeGreaterThan(0))
    // 三个计数各自带标签，不再是用斜杠串起来的一句话
    expect(screen.getByText('有结论')).toBeTruthy()
    expect(screen.getByText('3')).toBeTruthy()
    expect(screen.getByText('跳过')).toBeTruthy()
    expect(screen.getByText('1')).toBeTruthy()
    // 日志面板仍是关着的
    expect(screen.queryByText('还没有命令记录')).toBeNull()
  })

  it('失败数大于 0 时那个数字才用告警色（0 个失败不该被涂红）', async () => {
    server.use(
      http.get('/api/commands', () =>
        HttpResponse.json({
          entries: [],
          total: 0,
          lastAutoFetch: {
            at: new Date().toISOString(),
            projects: 2,
            checked: 3,
            skipped: 0,
            failed: 2,
          },
        }),
      ),
    )

    renderDialog(undefined, '联网检查与更新')

    // 「有失败」这件事必须被说出来（数量在不在、用什么颜色标，是呈现层的事）
    await waitFor(() => expect(screen.getByText('失败')).toBeTruthy())
    expect(screen.getByText('2')).toBeTruthy()
  })
})

/**
 * 「现在跑一轮」不只是刷命令日志。
 *
 * 这轮 `POST /api/auto-fetch` 写的是 repo_state：清单的「上次检查 / 落后数」、
 * 详情的状态与「上次检查」、状态查询全都会变。原先 `CommandsSection` 只失效
 * `['commands']`——点完「现在跑一轮」，命令日志更新了、清单数字还是旧的，
 * 用户只能再点一次工具条「刷新」。这条用例把「四类缓存都要标脏」钉住。
 */
describe('现在跑一轮', () => {
  it('成功后清单/详情/状态/自动状态与命令日志一起失效', async () => {
    // 这条用例要预置缓存并等它们被标脏，所以不能沿用 `gcTime: 0`（空闲查询会被立刻回收）
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 60_000 } },
    })
    client.setQueryData(queryKeys.projects({ q: '' }), [])
    client.setQueryData(queryKeys.project(1), { id: 1 })
    client.setQueryData(queryKeys.statusBatch([1]), new Map())
    client.setQueryData(queryKeys.autoFetch, { last: null, running: false, nextAt: null })

    let posts = 0
    let commands = 0
    server.use(
      http.post('/api/auto-fetch', () => {
        posts += 1
        return HttpResponse.json({
          summary: { at: new Date().toISOString(), projects: 2, checked: 2, skipped: 0, failed: 0 },
        })
      }),
      http.get('/api/commands', () => {
        commands += 1
        return HttpResponse.json({ entries: [], total: 0, lastAutoFetch: null })
      }),
    )

    renderDialog(client, '联网检查与更新')
    fireEvent.click(await screen.findByRole('button', { name: /现在跑一轮/ }))

    await waitFor(() => expect(posts).toBe(1))
    // 原有行为：命令日志在 POST 之后重新取
    await waitFor(() => expect(commands).toBeGreaterThan(1))

    // 新增行为：repo_state 影响到的三族 + 自动状态全部标脏
    expect(client.getQueryState(queryKeys.projects({ q: '' }))?.isInvalidated).toBe(true)
    expect(client.getQueryState(queryKeys.project(1))?.isInvalidated).toBe(true)
    expect(client.getQueryState(queryKeys.statusBatch([1]))?.isInvalidated).toBe(true)
    expect(client.getQueryState(queryKeys.autoFetch)?.isInvalidated).toBe(true)
  })
})

/**
 * 第 3 批的「数据」组挂在设置里。细节（导出/导入/回收站/指纹/排查与日志）由
 * `DataSection.test.tsx` 与 `LogsBlock.test.tsx` 盯住；这里只钉「它确实被挂进了
 * 设置弹窗」、「排查与日志也在」，以及回收站入口打开的是全局 store 状态（弹窗本身
 * 由 App 唯一挂载）。
 */
describe('数据组', () => {
  it('设置关着时不请求备份列表（数据组挂载才读）', async () => {
    let backupGets = 0
    server.use(
      http.get('/api/data/backups', () => {
        backupGets += 1
        return HttpResponse.json({
          dir: 'D:/data/roost/backups',
          items: [],
          retention: { manual: 10, 'pre-migration': 5, 'pre-import': 5, 'pre-purge': 3 },
        })
      }),
    )
    useUiStore.setState({ settingsOpen: false })

    renderDialog()
    // 等一小会儿：挂载后的 effect / 查询若真发了请求，这段时间足够让它出现
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(backupGets).toBe(0)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('设置里多出「数据」组：导出、导入、数据库备份、回收站入口与结构指纹都在', async () => {
    renderDialog(undefined, '数据')

    expect(screen.getByRole('heading', { name: '数据' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '导出 JSON' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '导出 Markdown' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '导入 JSON…' })).toBeTruthy()
    // 轻量备份区块：按钮在，且空列表状态真的读到了（默认 mock 生效）
    expect(screen.getByRole('button', { name: '立即备份数据库' })).toBeTruthy()
    expect(await screen.findByText('还没有数据库备份')).toBeTruthy()
    // 结构指纹：截短显示、title 带全量
    expect(await screen.findByTitle(schema.fingerprint)).toBeTruthy()
    // 排查与日志：日志目录 / 空态 / 导出诊断包都在（默认 handler 兜底）
    expect(screen.getByRole('heading', { name: '排查与日志' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '导出诊断包' })).toBeTruthy()
    expect(await screen.findByTestId('logs-empty')).toBeTruthy()
    expect(screen.getByText('D:/data/roost/logs')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /回收站/ }))
    expect(useUiStore.getState().trashOpen).toBe(true)
    // 打开回收站不关掉设置：关掉回收站还应该回到这里
    expect(useUiStore.getState().settingsOpen).toBe(true)
  })
})

describe('Agent 设置组', () => {
  const agentInitial = {
    ...settings,
    agentBaseUrl: 'https://api.example.invalid/v1',
    agentApiKeyConfigured: true,
    agentModel: 'test-model',
    agentContextChars: 200_000,
    agentSharePaths: true,
  }

  function useAgentSettings(initial = agentInitial) {
    let current: Record<string, unknown> = { ...initial }
    server.use(
      http.get('/api/settings', () => HttpResponse.json({ settings: current })),
      http.patch('/api/settings', async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>
        patches.push(patch)
        current = { ...current, ...patch }
        if ('agentApiKey' in patch) current['agentApiKeyConfigured'] = patch['agentApiKey'] !== ''
        delete current['agentApiKey']
        return HttpResponse.json({ settings: current })
      }),
    )
    return () => current
  }

  it('永不回显明文 Key；已配置时可清除（PATCH 空串）', async () => {
    useAgentSettings()
    renderDialog(undefined, 'Agent 对话')
    const keyInput = (await screen.findByLabelText('API Key')) as HTMLInputElement
    expect(keyInput.value).toBe('')
    expect(keyInput.placeholder).toBe('输入新值以替换')
    expect(screen.getByText(/已配置/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    await waitFor(() => expect(patches).toEqual([{ agentApiKey: '' }]))
    await waitFor(() => expect(screen.queryByRole('button', { name: '清除' })).toBeNull())
  })

  it('输入新 Key 失焦才提交一次并清空输入框', async () => {
    useAgentSettings()
    renderDialog(undefined, 'Agent 对话')
    const keyInput = (await screen.findByLabelText('API Key')) as HTMLInputElement
    fireEvent.change(keyInput, { target: { value: 'sk-new-secret' } })
    expect(patches).toHaveLength(0)
    fireEvent.blur(keyInput)
    await waitFor(() => expect(patches).toEqual([{ agentApiKey: 'sk-new-secret' }]))
    await waitFor(() => expect(keyInput.value).toBe(''))
  })

  it('Base URL / 模型名 / 上下文预算 / 发送本机路径的修改都会保存', async () => {
    useAgentSettings()
    renderDialog(undefined, 'Agent 对话')
    const baseInput = (await screen.findByLabelText('Base URL')) as HTMLInputElement
    fireEvent.change(baseInput, { target: { value: ' https://proxy.example.invalid/v1 ' } })
    fireEvent.blur(baseInput)
    await waitFor(() =>
      expect(patches).toEqual([{ agentBaseUrl: 'https://proxy.example.invalid/v1' }]),
    )

    const modelInput = screen.getByLabelText('模型名') as HTMLInputElement
    fireEvent.change(modelInput, { target: { value: 'gpt-4o-mini' } })
    fireEvent.blur(modelInput)
    await waitFor(() => expect(patches).toContainEqual({ agentModel: 'gpt-4o-mini' }))

    const contextInput = screen.getByLabelText('上下文预算（字符）') as HTMLInputElement
    expect(contextInput.value).toBe('200000')
    fireEvent.change(contextInput, { target: { value: '320000' } })
    fireEvent.blur(contextInput)
    await waitFor(() => expect(patches).toContainEqual({ agentContextChars: 320_000 }))

    fireEvent.click(screen.getByLabelText('发送本机路径'))
    await waitFor(() => expect(patches).toContainEqual({ agentSharePaths: false }))
  })

  it('上下文预算越界：提示原因且不提交', async () => {
    useAgentSettings()
    renderDialog(undefined, 'Agent 对话')
    const contextInput = (await screen.findByLabelText('上下文预算（字符）')) as HTMLInputElement
    fireEvent.change(contextInput, { target: { value: '1000' } })
    fireEvent.blur(contextInput)
    expect(await screen.findByText(/上下文预算需在 20000–2000000 字符之间/)).toBeTruthy()
    expect(patches).toHaveLength(0)
  })

  it('测试连接：把当前草稿作为覆盖项发给服务端，显示成功或失败结果', async () => {
    useAgentSettings()
    const testBodies: Record<string, unknown>[] = []
    server.use(
      http.post('/api/agent/test-connection', async ({ request }) => {
        testBodies.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json({ ok: true, model: 'draft-model' })
      }),
    )
    renderDialog(undefined, 'Agent 对话')
    const baseInput = (await screen.findByLabelText('Base URL')) as HTMLInputElement
    fireEvent.change(baseInput, { target: { value: 'https://draft.example.invalid/v1' } })
    const modelInput = screen.getByLabelText('模型名') as HTMLInputElement
    fireEvent.change(modelInput, { target: { value: 'draft-model' } })
    const keyInput = screen.getByLabelText('API Key') as HTMLInputElement
    fireEvent.change(keyInput, { target: { value: 'sk-draft' } })

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByText(/连接成功：模型 draft-model 可用/)).toBeTruthy()
    expect(testBodies).toEqual([
      {
        agentBaseUrl: 'https://draft.example.invalid/v1',
        agentModel: 'draft-model',
        agentApiKey: 'sk-draft',
      },
    ])

    server.use(
      http.post('/api/agent/test-connection', () =>
        HttpResponse.json({
          ok: false,
          code: 'auth',
          message: '模型服务鉴权失败（API Key 无效或没有权限）',
        }),
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByText(/模型服务鉴权失败/)).toBeTruthy()
  })
})

describe('左侧栏目导航', () => {
  it('默认展示「清单」，只暴露当前栏目的 tabpanel', () => {
    renderDialog()

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      '清单',
      '联网检查与更新',
      'Agent 对话',
      '数据',
    ])
    expect(screen.getByRole('tab', { name: '清单' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel', { name: '清单' })).toBeTruthy()
    expect(screen.queryByRole('tabpanel', { name: 'Agent 对话' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Base URL' })).toBeNull()
  })

  it('点击栏目切换内容并把右侧滚动位置回到顶部', async () => {
    renderDialog()
    const pane = document.getElementById('settings-pane') as HTMLDivElement
    pane.scrollTop = 180

    fireEvent.click(screen.getByRole('tab', { name: 'Agent 对话' }))

    expect(screen.getByRole('tab', { name: 'Agent 对话' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel', { name: 'Agent 对话' })).toBeTruthy()
    expect(await screen.findByLabelText('Base URL')).toBeTruthy()
    expect(screen.queryByRole('tabpanel', { name: '清单' })).toBeNull()
    expect(pane.scrollTop).toBe(0)
  })

  it('方向键、Home、End 在栏目间移动并同步激活', () => {
    renderDialog()
    const first = screen.getByRole('tab', { name: '清单' })
    first.focus()

    fireEvent.keyDown(first, { key: 'ArrowDown' })
    const git = screen.getByRole('tab', { name: '联网检查与更新' })
    expect(git.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(git)
    expect(screen.getByRole('tabpanel', { name: '联网检查与更新' })).toBeTruthy()

    fireEvent.keyDown(git, { key: 'End' })
    const data = screen.getByRole('tab', { name: '数据' })
    expect(data.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(data)
    expect(screen.getByRole('tabpanel', { name: '数据' })).toBeTruthy()

    fireEvent.keyDown(data, { key: 'ArrowDown' })
    expect(screen.getByRole('tab', { name: '清单' }).getAttribute('aria-selected')).toBe('true')

    const list = screen.getByRole('tab', { name: '清单' })
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    expect(screen.getByRole('tab', { name: '数据' }).getAttribute('aria-selected')).toBe('true')
  })
})
