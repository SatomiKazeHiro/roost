import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import type { PullResult, UpdateReport } from '@git-nest/core'
import { server } from '@/test/mocks/server'
import { FakeEventSource } from '@/test/setup'
import { useUiStore } from '@/store/ui'
import {
  TASK_POLL_MS,
  TaskCenter,
  unsuccessfulItemIds,
} from './TaskCenter'
import {
  TASK_QUERY_KEY,
  useUpdateTask,
  type TaskItem,
  type TaskSnapshot,
} from './taskStream'

/**
 * 任务中心的行为用例。
 *
 * 这一层钉的是「界面有没有说真话」：
 * - 空态不能装成失败，失败也不能装成空态；
 * - 取消是协作式的：点了 → 「正在取消…」且按钮禁用 → 任务收尾后是「已取消」，
 *   不能显示成「已完成」或「更新失败」；
 * - 四类结果 + 取消在汇总里都看得见，跳过 / 失败的原因逐项可见；
 * - 「重试未成功 (N)」只重跑未成功的项（apply 跳过/失败/取消、check 失败/取消/带 error），
 *   调对端点、带对 ids，并失效清单 / 详情 / 状态 / 任务查询；
 * - 只有任务从运行中变结束（或运行中任务从列表消失）才失效 repo 三族，
 *   后续轮询不重复失效；
 * - 任务流（`useUpdateTask`）收到 `finished { cancelled: true }` 时任务状态是 cancelled。
 */

const pull = (over: Partial<PullResult> = {}): PullResult => ({
  outcome: 'updated',
  newCommits: 1,
  status: 'up_to_date',
  reason: null,
  error: null,
  summary: '已更新 1 个提交',
  ...over,
})

const report = (over: Partial<UpdateReport> = {}): UpdateReport => ({
  status: 'up_to_date',
  ahead: 0,
  behind: 0,
  incoming: [],
  outgoing: [],
  tags: [],
  recommendation: null,
  upstreamSha: null,
  error: null,
  ...over,
})

/** 固定一个较早的 createdAt，让「创建于」显示成稳定日期而不是随测试运行时间变。 */
const CREATED_AT = 1_700_000_000_000

function task(over: Partial<TaskSnapshot>): TaskSnapshot {
  return {
    id: 'task-1',
    kind: 'check',
    status: 'running',
    total: 0,
    done: 0,
    cancelRequested: false,
    items: [],
    createdAt: CREATED_AT,
    ...over,
  }
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
}

/**
 * 渲染任务中心。
 *
 * 默认给一个很长的轮询间隔：**不测轮询本身的用例不该被后台定时器打扰**（真实轮询会
 * 在断言之外触发 state 更新，既产生 act 警告也可能让断言撞上「刚好又取了一次」）。
 * 需要等下一轮轮询的用例显式传一个小值。
 */
function renderCenter(client: QueryClient, pollMs = 60_000) {
  return render(
    <QueryClientProvider client={client}>
      <TaskCenter pollMs={pollMs} />
    </QueryClientProvider>,
  )
}

const TASKS_KEY = JSON.stringify(TASK_QUERY_KEY)

/** 只依赖 `vi.spyOn(client, 'invalidateQueries')` 返回对象的 `mock.calls`（不绑死 Vitest 的 Mock 泛型）。 */
type InvalidateSpy = { mock: { calls: ReadonlyArray<readonly unknown[]> } }

/** 把 `invalidateQueries` 的调用整理成 queryKey 字符串数组（真实调用是 `{ queryKey }`）。 */
function invalidatedKeys(spy: InvalidateSpy): string[] {
  return spy.mock.calls.map((call) => {
    const filters = call[0] as { queryKey?: unknown } | undefined
    return JSON.stringify(filters?.queryKey ?? null)
  })
}

/** 某一次失效动作只调用一次 `invalidateQueries({ queryKey: ['projects'] })`。 */
function invalidationCount(spy: InvalidateSpy, key = '["projects"]'): number {
  return invalidatedKeys(spy).filter((k) => k === key).length
}

beforeEach(() => {
  useUiStore.setState({ tasksOpen: false })
})

afterEach(() => {
  vi.restoreAllMocks()
  /*
    这里**不要**再改 store：RTL 的 cleanup 是在 setup.ts 的 afterEach 里注册的（先注册、
    后执行），此时组件还挂着，`setState` 会触发一次 act 之外的渲染。每个用例的
    beforeEach 会把 tasksOpen 复位。
  */
})

describe('任务中心的打开 / 空态 / 读取失败', () => {
  it('关着时不渲染、也不请求任务列表', async () => {
    let calls = 0
    server.use(
      http.get('/api/tasks', () => {
        calls += 1
        return HttpResponse.json({ tasks: [] })
      }),
    )
    renderCenter(makeClient())
    expect(screen.queryByRole('dialog')).toBeNull()
    await new Promise((r) => setTimeout(r, 80))
    expect(calls).toBe(0)
  })

  it('空态：明说「还没有任务」', async () => {
    server.use(http.get('/api/tasks', () => HttpResponse.json({ tasks: [] })))
    useUiStore.setState({ tasksOpen: true })
    renderCenter(makeClient())

    expect(await screen.findByText(/还没有任务/)).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('关掉面板后停止轮询（任务本身继续跑，不因为关窗而取消）', async () => {
    let calls = 0
    server.use(
      http.get('/api/tasks', () => {
        calls += 1
        return HttpResponse.json({ tasks: [] })
      }),
    )
    useUiStore.setState({ tasksOpen: true })
    renderCenter(makeClient(), 20)
    await screen.findByText(/还没有任务/)
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2))

    act(() => {
      useUiStore.getState().closeTasks()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    // 让关面板时可能已在途的那一次落地，再观察一段足够跑好几轮间隔的时间
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
    })
    const settled = calls
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120))
    })
    expect(calls).toBe(settled)
  })

  it('读不到任务列表时如实报错并可重试，不假装空态', async () => {
    let fail = true
    const finished = task({
      id: 'task-ok',
      kind: 'check',
      status: 'done',
      total: 1,
      done: 1,
      finishedAt: CREATED_AT + 10_000,
      summary: { behind: 0, upToDate: 1, ahead: 0, diverged: 0, skipped: 0, failed: 0 },
      items: [{ projectId: 1, name: 'alpha', state: 'done', result: report() }],
    })
    server.use(
      http.get('/api/tasks', () =>
        fail
          ? HttpResponse.json({ message: '任务服务挂了' }, { status: 500 })
          : HttpResponse.json({ tasks: [finished] }),
      ),
    )
    useUiStore.setState({ tasksOpen: true })
    renderCenter(makeClient())

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('读不到任务列表')
    expect(alert.textContent).toContain('任务服务挂了')
    // 读取失败时不能显示成「还没有任务」
    expect(screen.queryByText(/还没有任务/)).toBeNull()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await screen.findByTestId('task-task-ok')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})

describe('任务中心 · 运行中、取消与取消态', () => {
  it('运行中显示进度；取消 → 正在取消…且禁用 → 收尾为已取消，保留已成功项并触发一次失效', async () => {
    const updatedItem: TaskItem = {
      projectId: 1,
      name: 'alpha',
      state: 'done',
      result: pull(),
    }
    let cancelRequested = false
    let finished = false
    let cancelPosts = 0

    const snapshot = (): TaskSnapshot =>
      finished
        ? task({
            id: 'task-run',
            kind: 'apply',
            status: 'cancelled',
            total: 2,
            done: 2,
            cancelRequested: true,
            finishedAt: CREATED_AT + 20_000,
            summary: { updated: 1, upToDate: 0, skipped: 0, failed: 0, cancelled: 1, commits: 1 },
            items: [updatedItem, { projectId: 2, name: 'beta', state: 'cancelled' }],
          })
        : task({
            id: 'task-run',
            kind: 'apply',
            status: 'running',
            total: 2,
            done: 1,
            cancelRequested,
            items: [
              updatedItem,
              { projectId: 2, name: 'beta', state: cancelRequested ? 'cancelled' : 'pending' },
            ],
          })

    server.use(
      http.get('/api/tasks', () => HttpResponse.json({ tasks: [snapshot()] })),
      http.post('/api/tasks/:taskId/cancel', () => {
        cancelPosts += 1
        cancelRequested = true
        return HttpResponse.json({ task: snapshot() })
      }),
    )

    useUiStore.setState({ tasksOpen: true })
    const client = makeClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    // 取消流程要靠下一轮轮询看到任务收尾（cancelled），所以用短间隔
    renderCenter(client, 20)

    const row = await screen.findByTestId('task-task-run')
    expect(within(row).getByText('更新')).toBeTruthy()
    expect(within(row).getByTestId('task-status').textContent).toBe('进行中')
    expect(within(row).getByTestId('task-progress').textContent).toContain('1/2')
    // 汇总：更新任务的四类结果 + 取消都可见（0 也成桶显示，不藏）
    const summary = within(row).getByTestId('task-summary')
    for (const piece of [
      '已更新 1 个',
      '已是最新 0 个',
      '跳过 0 个',
      '失败 0 个',
      '已取消 0 个',
      '共 1 个提交',
    ]) {
      expect(summary.textContent).toContain(piece)
    }
    // 逐项：已完成的 alpha 有结果，beta 还在排队
    const beforeItems = within(row).getAllByTestId('task-item')
    expect(within(beforeItems[0]!).getByTestId('item-state').textContent).toBe('已更新')
    expect(within(beforeItems[1]!).getByTestId('item-state').textContent).toBe('排队中')

    fireEvent.click(within(row).getByRole('button', { name: /取消/ }))

    await waitFor(() => expect(cancelPosts).toBe(1))
    // cancelRequested 之后：状态显示「正在取消…」，取消按钮禁用（不能重复点）
    await waitFor(() =>
      expect(within(row).getByTestId('task-status').textContent).toBe('正在取消…'),
    )
    expect(
      (within(row).getByRole('button', { name: /取消/ }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // 服务端收尾：任务变 cancelled；未轮到的 beta 标 cancelled，已完成的 alpha 保留已更新
    finished = true
    await waitFor(() =>
      expect(within(row).getByTestId('task-status').textContent).toBe('已取消'),
    )
    expect(within(row).queryByRole('button', { name: /取消/ })).toBeNull()
    const afterItems = within(row).getAllByTestId('task-item')
    expect(within(afterItems[0]!).getByTestId('item-state').textContent).toBe('已更新')
    expect(within(afterItems[1]!).getByTestId('item-state').textContent).toBe('已取消')
    expect(within(row).getByTestId('task-summary').textContent).toContain('已取消 1 个')
    // 1 个已成功 + 1 个被取消 → 只有被取消的那个需要重试
    expect(within(row).getByRole('button', { name: '重试未成功 (1)' })).toBeTruthy()

    // 任务从 running 变结束：失效清单 / 详情 / 状态三族，且不碰标签 / 设置 / README
    await waitFor(() => expect(invalidationCount(spy)).toBe(1))
    const keys = invalidatedKeys(spy)
    expect(keys).toContain('["project"]')
    expect(keys).toContain('["status"]')
    expect(keys).not.toContain('["tags"]')
    expect(keys).not.toContain('["settings"]')
    expect(keys).not.toContain('["readme"]')
  })

  it('取消失败时把服务端原因显示出来，按钮恢复可点（不卡在「正在取消…」）', async () => {
    const running = task({
      id: 'task-cancel-fail',
      kind: 'apply',
      total: 1,
      items: [{ projectId: 1, name: 'alpha', state: 'pending' }],
    })
    server.use(
      http.get('/api/tasks', () => HttpResponse.json({ tasks: [running] })),
      http.post('/api/tasks/:taskId/cancel', () =>
        HttpResponse.json({ message: '任务已经结束了' }, { status: 409 }),
      ),
    )
    useUiStore.setState({ tasksOpen: true })
    renderCenter(makeClient())

    const row = await screen.findByTestId('task-task-cancel-fail')
    fireEvent.click(within(row).getByRole('button', { name: /取消/ }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('取消失败：任务已经结束了')
    await waitFor(() =>
      expect(within(row).getByTestId('task-status').textContent).toBe('进行中'),
    )
    expect(
      (within(row).getByRole('button', { name: /取消/ }) as HTMLButtonElement).disabled,
    ).toBe(false)
  })
})

describe('任务中心 · 汇总、逐项原因与重试', () => {
  it('apply：四类+取消汇总可见、失败/跳过原因逐项可见；重试未成功只提交未成功项', async () => {
    const applyDone = task({
      id: 'task-apply',
      kind: 'apply',
      status: 'done',
      total: 6,
      done: 6,
      finishedAt: CREATED_AT + 30_000,
      summary: { updated: 1, upToDate: 1, skipped: 1, failed: 2, cancelled: 1, commits: 2 },
      items: [
        {
          projectId: 1,
          name: 'repo-a',
          state: 'done',
          result: pull({ newCommits: 2, summary: '已更新 2 个提交' }),
        },
        {
          projectId: 2,
          name: 'repo-b',
          state: 'done',
          result: pull({ outcome: 'already_up_to_date', newCommits: 0, summary: '已是最新' }),
        },
        {
          projectId: 3,
          name: 'repo-c',
          state: 'done',
          result: pull({
            outcome: 'skipped',
            status: 'dirty',
            newCommits: 0,
            reason: '有 1 个已跟踪文件被改过，更新可能覆盖它们',
            summary: '跳过：有 1 个已跟踪文件被改过，更新可能覆盖它们',
          }),
        },
        {
          projectId: 4,
          name: 'repo-d',
          state: 'done',
          result: pull({
            outcome: 'failed',
            status: 'error',
            newCommits: 0,
            error: { kind: 'network', message: '连不上远程。检查网络、代理或 DNS' },
            summary: '失败：连不上远程。检查网络、代理或 DNS',
          }),
        },
        { projectId: 5, name: 'repo-e', state: 'cancelled' },
        { projectId: 6, name: 'repo-f', state: 'failed', error: 'git 进程被杀了' },
      ],
    })
    const retryTask = task({
      id: 'task-apply-retry',
      kind: 'apply',
      status: 'running',
      total: 4,
      items: [3, 4, 5, 6].map((projectId) => ({
        projectId,
        name: `repo-${projectId}`,
        state: 'pending' as const,
      })),
    })

    let tasks: TaskSnapshot[] = [applyDone]
    let postedBody: unknown = null
    server.use(
      http.get('/api/tasks', () => HttpResponse.json({ tasks })),
      http.post('/api/updates/apply', async ({ request }) => {
        postedBody = await request.json()
        tasks = [retryTask, ...tasks]
        return HttpResponse.json(retryTask, { status: 202 })
      }),
    )

    useUiStore.setState({ tasksOpen: true })
    const client = makeClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    renderCenter(client)

    const row = await screen.findByTestId('task-task-apply')
    expect(within(row).getByTestId('task-status').textContent).toBe('已完成')

    // 汇总：已更新 / 已是最新 / 跳过 / 失败 / 已取消 五桶都可见
    const summary = within(row).getByTestId('task-summary')
    for (const piece of [
      '已更新 1 个',
      '已是最新 1 个',
      '跳过 1 个',
      '失败 2 个',
      '已取消 1 个',
      '共 2 个提交',
    ]) {
      expect(summary.textContent).toContain(piece)
    }

    // 逐项：状态 / outcome + 失败/跳过原因
    const items = within(row).getAllByTestId('task-item')
    const itemStates = items.map((li) => within(li).getByTestId('item-state').textContent)
    expect(itemStates).toEqual(['已更新', '已是最新', '已跳过', '更新失败', '已取消', '更新失败'])
    const reasons = items.map((li) => {
      const reason = within(li).queryByTestId('item-reason')
      return reason?.textContent ?? null
    })
    expect(reasons[0]).toBeNull()
    expect(reasons[1]).toBeNull()
    expect(reasons[2]).toContain('有 1 个已跟踪文件被改过，更新可能覆盖它们')
    expect(reasons[3]).toContain('连不上远程。检查网络、代理或 DNS')
    expect(reasons[4]).toBeNull()
    expect(reasons[5]).toContain('git 进程被杀了')

    // 只重试未成功项：skipped(repo-c)、failed(repo-d)、cancelled(repo-e)、抛异常(repo-f)
    const retryButton = within(row).getByRole('button', { name: '重试未成功 (4)' })

    /*
      首次看到一条已结束的任务会失效一次 repo 三族（它可能是在面板没开时结束的）；
      这里先等那次失效发生并清掉 spy，下面单独验「重试动作」造成的那一次。
    */
    await waitFor(() => expect(invalidationCount(spy)).toBe(1))
    spy.mockClear()

    fireEvent.click(retryButton)

    await waitFor(() => expect(postedBody).not.toBeNull())
    expect(postedBody).toEqual({ ids: [3, 4, 5, 6] })

    // 新任务立刻出现（新的在前），旧任务的按钮变为「已重试」并禁用
    const newRow = await screen.findByTestId('task-task-apply-retry')
    expect(within(newRow).getByTestId('task-progress').textContent).toContain('0/4')
    await waitFor(() =>
      expect(
        (within(row).getByRole('button', { name: '已重试' }) as HTMLButtonElement).disabled,
      ).toBe(true),
    )

    // 重试后：清单/详情/状态 + 任务查询一起失效（且只失效这一次）
    await waitFor(() => expect(invalidationCount(spy)).toBe(1))
    expect(invalidatedKeys(spy)).toContain('["project"]')
    expect(invalidatedKeys(spy)).toContain('["status"]')
    expect(invalidationCount(spy, TASKS_KEY)).toBeGreaterThanOrEqual(1)
    expect(invalidatedKeys(spy)).not.toContain('["tags"]')
    expect(invalidatedKeys(spy)).not.toContain('["readme"]')
  })

  it('check：汇总七桶可见、失败/跳过原因可见；重试走 /updates/check 并带上未成功的 ids', async () => {
    const checkFailed = task({
      id: 'task-check',
      kind: 'check',
      status: 'failed',
      total: 5,
      done: 5,
      error: '检查任务异常中断（部分仓库没有结果）',
      finishedAt: CREATED_AT + 40_000,
      summary: { behind: 2, upToDate: 0, ahead: 0, diverged: 0, skipped: 1, failed: 2, cancelled: 1 },
      items: [
        {
          projectId: 10,
          name: 'c-behind',
          state: 'done',
          result: report({ status: 'behind', behind: 2 }),
        },
        {
          projectId: 11,
          name: 'c-skip',
          state: 'done',
          result: report({ status: 'no_remote' }),
        },
        {
          // 读到了落后状态，但 fetch 失败：逐项是「失败」，原因必须可见
          projectId: 12,
          name: 'c-fail',
          state: 'done',
          result: report({
            status: 'behind',
            behind: 2,
            error: { kind: 'network', message: 'fetch 失败：连不上远程' },
          }),
        },
        { projectId: 13, name: 'c-throw', state: 'failed', error: 'git 崩了' },
        { projectId: 14, name: 'c-cancel', state: 'cancelled' },
      ],
    })
    const retryTask = task({
      id: 'task-check-retry',
      kind: 'check',
      status: 'running',
      total: 3,
      items: [12, 13, 14].map((projectId) => ({
        projectId,
        name: `c-${projectId}`,
        state: 'pending' as const,
      })),
    })

    let tasks: TaskSnapshot[] = [checkFailed]
    let postedBody: unknown = null
    server.use(
      http.get('/api/tasks', () => HttpResponse.json({ tasks })),
      http.post('/api/updates/check', async ({ request }) => {
        postedBody = await request.json()
        tasks = [retryTask, ...tasks]
        return HttpResponse.json(retryTask, { status: 202 })
      }),
    )

    useUiStore.setState({ tasksOpen: true })
    renderCenter(makeClient())

    const row = await screen.findByTestId('task-task-check')
    expect(within(row).getByTestId('task-status').textContent).toBe('失败')
    expect(within(row).getByTestId('task-error').textContent).toContain(
      '检查任务异常中断（部分仓库没有结果）',
    )

    const summary = within(row).getByTestId('task-summary')
    for (const piece of [
      '落后 2 个',
      '已是最新 0 个',
      '领先 0 个',
      '分叉 0 个',
      '跳过 1 个',
      '失败 2 个',
      '已取消 1 个',
    ]) {
      expect(summary.textContent).toContain(piece)
    }

    const items = within(row).getAllByTestId('task-item')
    const states = items.map((li) => within(li).getByTestId('item-state').textContent)
    expect(states).toEqual(['落后', '跳过', '失败', '失败', '已取消'])
    const reasons = items.map((li) => within(li).queryByTestId('item-reason')?.textContent ?? null)
    expect(reasons[0]).toBeNull()
    expect(reasons[1]).toContain('没有远程')
    expect(reasons[2]).toContain('fetch 失败：连不上远程')
    expect(reasons[3]).toContain('git 崩了')
    expect(reasons[4]).toBeNull()

    // 只重试：带 error 的报告(12)、抛异常(13)、已取消(14)。
    // 落后(10) 是有效结论、没有远程(11) 是跳过结论（无 error），都不该重查。
    fireEvent.click(within(row).getByRole('button', { name: '重试未成功 (3)' }))
    await waitFor(() => expect(postedBody).not.toBeNull())
    expect(postedBody).toEqual({ ids: [12, 13, 14] })
    await screen.findByTestId('task-task-check-retry')
  })

  it('重试失败时把原因显示出来，不静默吞掉', async () => {
    const failed = task({
      id: 'task-retry-fail',
      kind: 'apply',
      status: 'done',
      total: 1,
      done: 1,
      finishedAt: CREATED_AT + 50_000,
      summary: { updated: 0, upToDate: 0, skipped: 0, failed: 1, cancelled: 0 },
      items: [{ projectId: 7, name: 'repo-g', state: 'failed', error: '磁盘满了' }],
    })
    server.use(
      http.get('/api/tasks', () => HttpResponse.json({ tasks: [failed] })),
      http.post('/api/updates/apply', () =>
        HttpResponse.json({ message: '服务端正在关闭' }, { status: 503 }),
      ),
    )
    useUiStore.setState({ tasksOpen: true })
    renderCenter(makeClient())

    const row = await screen.findByTestId('task-task-retry-fail')
    fireEvent.click(within(row).getByRole('button', { name: '重试未成功 (1)' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('重试失败：服务端正在关闭')
    // 失败后按钮恢复可点，可以再试
    await waitFor(() =>
      expect(
        (within(row).getByRole('button', { name: '重试未成功 (1)' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    )
  })
})

describe('任务中心 · 轮询只在任务结束时失效', () => {
  it('running → 结束时失效 repo 三族一次；后续轮询不重复失效', async () => {
    const running = task({
      id: 'task-watch',
      kind: 'check',
      total: 1,
      items: [{ projectId: 1, name: 'alpha', state: 'pending' }],
    })
    const done = task({
      id: 'task-watch',
      kind: 'check',
      status: 'done',
      total: 1,
      done: 1,
      // finishedAt 固定：真实服务端也是「任务结束时写一次」，不是每轮变化
      finishedAt: CREATED_AT + 60_000,
      summary: { behind: 1, upToDate: 0, ahead: 0, diverged: 0, skipped: 0, failed: 0 },
      items: [
        {
          projectId: 1,
          name: 'alpha',
          state: 'done',
          result: report({ status: 'behind', behind: 1 }),
        },
      ],
    })
    let current: TaskSnapshot = running
    server.use(http.get('/api/tasks', () => HttpResponse.json({ tasks: [current] })))

    useUiStore.setState({ tasksOpen: true })
    const client = makeClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    renderCenter(client, 15)

    await screen.findByTestId('task-task-watch')
    // 运行中还在轮询，但任务没结束 → 不失效（否则列表会被反复重取）
    await act(async () => {
      await new Promise((r) => setTimeout(r, 70))
    })
    expect(invalidationCount(spy)).toBe(0)

    current = done
    await waitFor(
      () =>
        expect(
          within(screen.getByTestId('task-task-watch')).getByTestId('task-status').textContent,
        ).toBe('已完成'),
    )
    expect(invalidationCount(spy)).toBe(1)
    const keys = invalidatedKeys(spy)
    expect(keys).toContain('["project"]')
    expect(keys).toContain('["status"]')
    expect(keys).not.toContain('["tags"]')
    expect(keys).not.toContain('["settings"]')
    expect(keys).not.toContain('["readme"]')

    // 再跑几轮轮询：同样的 id + finishedAt 不该重复失效
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120))
    })
    expect(invalidationCount(spy)).toBe(1)
  })

  it('运行中的任务从列表里消失（服务重启 / 被清理）也失效一次，然后不再重复', async () => {
    const running = task({
      id: 'task-gone',
      kind: 'apply',
      total: 1,
      items: [{ projectId: 1, name: 'alpha', state: 'pending' }],
    })
    let tasks: TaskSnapshot[] = [running]
    server.use(http.get('/api/tasks', () => HttpResponse.json({ tasks })))

    useUiStore.setState({ tasksOpen: true })
    const client = makeClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    renderCenter(client, 15)

    await screen.findByTestId('task-task-gone')
    tasks = []
    await waitFor(() => expect(invalidationCount(spy)).toBe(1))
    await screen.findByText(/还没有任务/)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 90))
    })
    expect(invalidationCount(spy)).toBe(1)
  })

  it('默认每 1.2 秒轮询一次（打开状态下）', async () => {
    expect(TASK_POLL_MS).toBe(1_200)
    let calls = 0
    server.use(
      http.get('/api/tasks', () => {
        calls += 1
        return HttpResponse.json({ tasks: [] })
      }),
    )
    useUiStore.setState({ tasksOpen: true })
    render(
      <QueryClientProvider client={makeClient()}>
        <TaskCenter />
      </QueryClientProvider>,
    )
    await screen.findByText(/还没有任务/)
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2), { timeout: 4_000 })
  })
})

describe('未成功项口径（重试按钮上的 N）', () => {
  it('apply：跳过 / 失败 / 取消 / 缺结果都算未成功；已更新与已是最新不算', () => {
    const applyDone = task({
      id: 'task-unsuccessful',
      kind: 'apply',
      status: 'done',
      items: [
        { projectId: 1, name: 'a', state: 'done', result: pull() },
        {
          projectId: 2,
          name: 'b',
          state: 'done',
          result: pull({ outcome: 'already_up_to_date', newCommits: 0, summary: '已是最新' }),
        },
        {
          projectId: 3,
          name: 'c',
          state: 'done',
          result: pull({ outcome: 'skipped', status: 'dirty', newCommits: 0, reason: '脏工作区' }),
        },
        {
          projectId: 4,
          name: 'd',
          state: 'done',
          result: pull({
            outcome: 'failed',
            status: 'error',
            newCommits: 0,
            error: { kind: 'network', message: '断网' },
          }),
        },
        { projectId: 5, name: 'e', state: 'done' },
        { projectId: 6, name: 'f', state: 'cancelled' },
        { projectId: 7, name: 'g', state: 'failed', error: '被杀了' },
      ],
    })
    expect(unsuccessfulItemIds(applyDone)).toEqual([3, 4, 5, 6, 7])
  })

  it('check：失败 / 取消 / 无报告 / 带 error 的报告算未成功；落后、跳过（无 error）不算', () => {
    const checkDone = task({
      id: 'task-unsuccessful-check',
      kind: 'check',
      status: 'done',
      items: [
        { projectId: 1, name: 'a', state: 'done', result: report({ status: 'behind' }) },
        { projectId: 2, name: 'b', state: 'done', result: report({ status: 'no_remote' }) },
        { projectId: 3, name: 'c', state: 'done', result: report({ status: 'diverged' }) },
        {
          projectId: 4,
          name: 'd',
          state: 'done',
          result: report({ status: 'behind', error: { kind: 'network', message: '断网' } }),
        },
        { projectId: 5, name: 'e', state: 'done' },
        { projectId: 6, name: 'f', state: 'cancelled' },
        { projectId: 7, name: 'g', state: 'failed', error: '被杀了' },
      ],
    })
    expect(unsuccessfulItemIds(checkDone)).toEqual([4, 5, 6, 7])
  })

  it('运行中的任务不给重试（等它收尾）', () => {
    const running = task({
      id: 'task-running',
      kind: 'apply',
      total: 2,
      items: [
        { projectId: 1, name: 'a', state: 'failed', error: '已经失败了' },
        { projectId: 2, name: 'b', state: 'cancelled' },
      ],
    })
    expect(unsuccessfulItemIds(running)).toEqual([])
  })
})

describe('任务流的取消态（useUpdateTask）', () => {
  it('finished 带 cancelled 时任务状态是 cancelled；closed 收尾后 busy=false', async () => {
    server.use(
      http.post('/api/updates/apply', () =>
        HttpResponse.json(
          task({
            id: 'task-stream',
            kind: 'apply',
            total: 2,
            items: [
              { projectId: 1, name: 'a', state: 'pending' },
              { projectId: 2, name: 'b', state: 'pending' },
            ],
          }),
          { status: 202 },
        ),
      ),
    )
    const { result } = renderHook(() => useUpdateTask())
    act(() => {
      void result.current.startApply([1, 2])
    })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const source = FakeEventSource.instances[0]!

    source.emit({
      type: 'item',
      item: { projectId: 1, name: 'a', state: 'done', result: pull() },
      done: 1,
      total: 2,
    })
    source.emit({
      type: 'item',
      item: { projectId: 2, name: 'b', state: 'cancelled' },
      done: 2,
      total: 2,
    })
    source.emit({
      type: 'finished',
      summary: { updated: 1, upToDate: 0, skipped: 0, failed: 0, cancelled: 1, commits: 1 },
      total: 2,
      cancelled: true,
    })
    source.emit({ type: 'closed' })

    await waitFor(() => expect(result.current.busy).toBe(false))
    expect(result.current.error).toBeNull()
    expect(result.current.task?.status).toBe('cancelled')
    expect(result.current.task?.items.map((i) => i.state)).toEqual(['done', 'cancelled'])
    expect(result.current.task?.done).toBe(2)
    expect(result.current.task?.summary?.cancelled).toBe(1)
  })

  it('旧服务端 finished 不带 cancelled 时仍按「已完成」处理（不误报已取消）', async () => {
    server.use(
      http.post('/api/updates/check', () =>
        HttpResponse.json(
          task({
            id: 'task-stream-done',
            kind: 'check',
            total: 1,
            items: [{ projectId: 1, name: 'a', state: 'pending' }],
          }),
          { status: 202 },
        ),
      ),
    )
    const { result } = renderHook(() => useUpdateTask())
    act(() => {
      void result.current.startCheck([1])
    })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const source = FakeEventSource.instances[0]!

    source.emit({
      type: 'item',
      item: { projectId: 1, name: 'a', state: 'done', result: report() },
      done: 1,
      total: 1,
    })
    source.emit({ type: 'finished', summary: { upToDate: 1 }, total: 1 })
    source.emit({ type: 'closed' })

    await waitFor(() => expect(result.current.busy).toBe(false))
    expect(result.current.task?.status).toBe('done')
  })
})
