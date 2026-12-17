import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { Toolbar } from './ListToolbar'

/**
 * 工具条上的接线：
 *
 * - 顶部「检查更新」走**任务式检查**：点击把动作交出去、进行中转圈并禁用、启动失败
 *   的原因摆在按钮旁可见。它取代了原来那枚调 auto-fetch 的图标「刷新」——
 *   那个名字容易和「更新全部」混淆，而且没有进度与逐仓结果（docs/BUSINESS-REVIEW.md
 *   §4.1）。「任务」按钮是任务中心的入口。
 * - 常驻的自动检查状态必须把「正在检查 / 上次自动检查 / 等待首轮」说清楚，
 *   失败数用告警色，计数与下次时间（HH:mm）收在 `title` 里。
 * - 批量更新区：有可更新项时「更新全部可更新（N）」一键可达（不必逐行勾选）；
 *   有勾选时显示「已选 N 个」、筛选外提示与「清掉筛选外」；两枚更新按钮的主次
 *   跟着上下文走，忙碌时都禁用。
 * - 批量更新汇总必须把四种结局（已更新 / 已是最新 / 跳过 / 失败）都摆出来，
 *   跳过用琥珀、失败用红；0 个失败不许涂红；取消项如实报数但不涂红。
 *
 * 自动状态会打 `GET /api/auto-fetch`；这里 `onUnhandledFrame: 'error'`，所以每条
 * 用例之前先给一条默认 handler（空状态），需要别的状态再 `server.use` 覆盖。
 */

beforeEach(() => {
  useUiStore.getState().clearFilters()
  server.use(
    http.get('/api/auto-fetch', () =>
      HttpResponse.json({ last: null, running: false, nextAt: null }),
    ),
  )
})

type ToolbarProps = Parameters<typeof Toolbar>[0]
type Selection = NonNullable<ToolbarProps['selection']>

/** 自动状态用了 react-query，所以要给它一个 client；未传的 props 用中性默认值兜住 */
function renderToolbar(overrides: Partial<ToolbarProps> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <Toolbar
        total={3}
        onScan={() => {}}
        onCheckUpdates={() => {}}
        checking={false}
        onOpenTasks={() => {}}
        updatableCount={0}
        onUpdateAll={() => {}}
        busy={false}
        onBatchEdit={() => {}}
        {...overrides}
      />
    </QueryClientProvider>,
  )
}

function selectionOf(
  summary: Record<string, number>,
  overrides: Partial<Selection> = {},
): Selection {
  return {
    count: 4,
    hiddenCount: 0,
    selectedUpdatableCount: 4,
    done: 4,
    total: 4,
    summary,
    onRun: () => {},
    onClear: () => {},
    onClearHidden: () => {},
    ...overrides,
  }
}

describe('工具条 · 顶部动作', () => {
  it('「检查更新」：点击交给回调；进行中按钮转圈并禁用（避免连点造任务）', async () => {
    const onCheckUpdates = vi.fn()
    const first = renderToolbar({ onCheckUpdates })
    await screen.findByText(/等待首轮自动检查/)

    const idle = screen.getByRole('button', { name: '检查更新' }) as HTMLButtonElement
    expect(idle.disabled).toBe(false)
    expect(idle.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('animate-spin')
    fireEvent.click(idle)
    expect(onCheckUpdates).toHaveBeenCalledTimes(1)
    first.unmount()

    renderToolbar({ checking: true })
    await screen.findByText(/等待首轮自动检查/)
    const busy = screen.getByRole('button', { name: '检查更新' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(busy.querySelector('svg')?.getAttribute('class') ?? '').toContain('animate-spin')
  })

  it('检查启动失败不沉默：原因摆在按钮旁（role=alert）', async () => {
    renderToolbar({ checkError: '连不上后端，确认 apps/server 还在跑' })
    await screen.findByText(/等待首轮自动检查/)

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('连不上后端')
  })

  it('「任务」按钮打开任务中心', async () => {
    const onOpenTasks = vi.fn()
    renderToolbar({ onOpenTasks })
    await screen.findByText(/等待首轮自动检查/)

    fireEvent.click(screen.getByRole('button', { name: '任务' }))
    expect(onOpenTasks).toHaveBeenCalledTimes(1)
  })

  it('旧的「刷新」按钮不再出现（已被「检查更新」取代）', async () => {
    renderToolbar()
    await screen.findByText(/等待首轮自动检查/)
    expect(screen.queryByRole('button', { name: '刷新' })).toBeNull()
  })
})

describe('工具条 · 自动检查状态', () => {
  it('显示下次检查与上次计数：相对时间 + 失败数告警色，title 里有计数与 HH:mm', async () => {
    const lastAt = new Date(Date.now() - 5 * 60_000 - 5_000).toISOString()
    const nextAt = new Date(2026, 11, 16, 11, 0, 0).toISOString()
    server.use(
      http.get('/api/auto-fetch', () =>
        HttpResponse.json({
          last: { at: lastAt, projects: 4, checked: 3, skipped: 1, failed: 2 },
          running: false,
          nextAt,
        }),
      ),
    )

    renderToolbar()
    const status = await screen.findByText(/上次自动检查/)

    expect(status.textContent).toContain('5 分钟前')
    // 失败数用告警色；0 个失败时不该出现这段（见下一条）
    const failed = screen.getByText(/失败 2 个/)
    expect(failed.className).toContain('text-signal-bad')

    // title 里放完整计数与下次时间（HH:mm，本地时区）
    const title = status.getAttribute('title') ?? ''
    expect(title).toContain('4 个参与')
    expect(title).toContain('3 个有结论')
    expect(title).toContain('1 个跳过')
    expect(title).toContain('2 个失败')
    expect(title).toContain('下次自动检查：11:00')
  })

  it('正在检查时显示「正在检查」，title 里仍有上次计数与下次时间', async () => {
    const nextAt = new Date(2026, 11, 16, 11, 0, 0).toISOString()
    server.use(
      http.get('/api/auto-fetch', () =>
        HttpResponse.json({
          last: {
            at: new Date(Date.now() - 60_000).toISOString(),
            projects: 2,
            checked: 2,
            skipped: 0,
            failed: 0,
          },
          running: true,
          nextAt,
        }),
      ),
    )

    renderToolbar()
    const status = await screen.findByText(/正在检查/)

    const title = status.getAttribute('title') ?? ''
    expect(title).toContain('2 个有结论')
    expect(title).toContain('下次自动检查：11:00')
  })

  it('0 个失败时不出现告警色', async () => {
    server.use(
      http.get('/api/auto-fetch', () =>
        HttpResponse.json({
          last: {
            at: new Date().toISOString(),
            projects: 2,
            checked: 2,
            skipped: 0,
            failed: 0,
          },
          running: false,
          nextAt: null,
        }),
      ),
    )

    renderToolbar()
    const status = await screen.findByText(/上次自动检查/)

    expect(status.querySelector('.text-signal-bad')).toBeNull()
    expect(status.textContent).not.toContain('失败')
  })
})

describe('工具条 · 批量更新入口', () => {
  it('没有勾选时：有可更新项就显示「更新全部可更新（N）」，它是主按钮且说明只动当前筛选里可更新的', async () => {
    const onUpdateAll = vi.fn()
    renderToolbar({ updatableCount: 5, onUpdateAll })
    await screen.findByText(/等待首轮自动检查/)

    const all = screen.getByRole('button', { name: '更新全部可更新（5）' }) as HTMLButtonElement
    // 没有勾选时它就是当前上下文的主按钮
    expect(all.className).toContain('bg-accent')
    const title = all.getAttribute('title') ?? ''
    expect(title).toContain('当前筛选里全部 5 个可更新')
    expect(title).toContain('fast-forward')
    expect(title).toContain('不碰其它')
    fireEvent.click(all)
    expect(onUpdateAll).toHaveBeenCalledTimes(1)
  })

  it('有勾选时同时提供两个入口：更新选中是主按钮、更新全部是次按钮；隐藏提示与清掉筛选外可用', async () => {
    const onRun = vi.fn()
    const onUpdateAll = vi.fn()
    const onClearHidden = vi.fn()
    renderToolbar({
      updatableCount: 3,
      onUpdateAll,
      selection: selectionOf(
        { updated: 0, commits: 0, upToDate: 0, skipped: 0, failed: 0 },
        { count: 2, hiddenCount: 1, selectedUpdatableCount: 2, onRun, onClearHidden },
      ),
    })
    await screen.findByText(/等待首轮自动检查/)

    expect(screen.getByText('已选 2 个')).toBeTruthy()
    expect(screen.getByText('其中 1 个在当前筛选外')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清掉筛选外' }))
    expect(onClearHidden).toHaveBeenCalledTimes(1)

    const run = screen.getByRole('button', { name: '更新选中的 2 个' }) as HTMLButtonElement
    const all = screen.getByRole('button', { name: '更新全部可更新（3）' }) as HTMLButtonElement
    expect(run.className).toContain('bg-accent')
    expect(all.className).not.toContain('bg-accent')
    // 已选里全是当前筛选里可更新的：title 直接说明会逐个 fast-forward
    expect(run.getAttribute('title')).toContain('fast-forward')
    fireEvent.click(run)
    expect(onRun).toHaveBeenCalledTimes(1)
    fireEvent.click(all)
    expect(onUpdateAll).toHaveBeenCalledTimes(1)
  })

  it('已选里混有不可更新项时，title 说明「更新选中的」包含它们、不可更新的会被跳过', async () => {
    renderToolbar({
      updatableCount: 1,
      selection: selectionOf(
        { updated: 0, commits: 0, upToDate: 0, skipped: 0, failed: 0 },
        { count: 3, hiddenCount: 2, selectedUpdatableCount: 1 },
      ),
    })
    await screen.findByText(/等待首轮自动检查/)

    const run = screen.getByRole('button', { name: '更新选中的 3 个' })
    const title = run.getAttribute('title') ?? ''
    expect(title).toContain('其中当前筛选里可更新 1 个')
    expect(title).toContain('不可更新的会被跳过')
  })

  it('没有隐藏项时不出现筛选外提示与「清掉筛选外」', async () => {
    renderToolbar({
      updatableCount: 3,
      selection: selectionOf({ updated: 1, commits: 1, upToDate: 0, skipped: 0, failed: 0 }),
    })
    await screen.findByText(/等待首轮自动检查/)

    expect(screen.queryByText(/在当前筛选外/)).toBeNull()
    expect(screen.queryByRole('button', { name: '清掉筛选外' })).toBeNull()
  })

  it('忙碌时两个更新按钮都禁用并显示进度；清空勾选仍可点', async () => {
    const onClear = vi.fn()
    renderToolbar({
      updatableCount: 3,
      busy: true,
      selection: selectionOf(
        { updated: 0, commits: 0, upToDate: 0, skipped: 0, failed: 0 },
        { count: 3, selectedUpdatableCount: 3, done: 1, total: 3, onClear },
      ),
    })
    await screen.findByText(/等待首轮自动检查/)

    expect(screen.getByText('更新中 1/3…')).toBeTruthy()
    expect((screen.getByRole('button', { name: '更新中…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(
      (screen.getByRole('button', { name: '更新全部可更新（3）' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    // 更新进行中也不许再起一个检查任务：同一页只有一条进度流
    expect((screen.getByRole('button', { name: '检查更新' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: '清空勾选' }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('检查进行中时两枚更新按钮禁用（新任务会顶掉进度流），并说明在等检查跑完', async () => {
    renderToolbar({
      checking: true,
      updatableCount: 3,
      selection: selectionOf(
        { updated: 0, commits: 0, upToDate: 0, skipped: 0, failed: 0 },
        { count: 3, selectedUpdatableCount: 3 },
      ),
    })
    await screen.findByText(/等待首轮自动检查/)

    expect(
      (screen.getByRole('button', { name: '更新全部可更新（3）' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '更新选中的 3 个' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      screen.getByRole('button', { name: '更新全部可更新（3）' }).getAttribute('title'),
    ).toContain('正在检查更新')
  })

  it('没有可更新项且没有勾选：两枚更新按钮都不出现', async () => {
    renderToolbar({ updatableCount: 0 })
    await screen.findByText(/等待首轮自动检查/)

    expect(screen.queryByRole('button', { name: /更新全部可更新/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /更新选中的/ })).toBeNull()
  })
})

describe('批量更新汇总', () => {
  it('四种结局都摆出来：已更新（含提交数）/ 已是最新 / 跳过（琥珀）/ 失败（告警色）', async () => {
    renderToolbar({
      selection: selectionOf({ updated: 1, commits: 2, upToDate: 1, skipped: 1, failed: 1 }),
    })
    await screen.findByText(/等待首轮自动检查/)

    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 1 个，共 2 个提交')
    expect(summary.textContent).toContain('已是最新 1 个')

    const skipped = screen.getByText('跳过 1 个')
    expect(skipped.className).toContain('text-signal-ahead')
    const failed = screen.getByText('失败 1 个')
    expect(failed.className).toContain('text-signal-bad')
    // 「跳过」不能用失败色；两个桶各自上色，不会整句一个颜色
    expect(skipped.className).not.toContain('text-signal-bad')
  })

  it('只有跳过、没有失败：琥珀色如实显示，不出现红色', async () => {
    renderToolbar({
      selection: selectionOf({ updated: 0, commits: 0, upToDate: 0, skipped: 2, failed: 0 }),
    })
    await screen.findByText(/等待首轮自动检查/)

    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 0 个')
    const skipped = screen.getByText('跳过 2 个')
    expect(skipped.className).toContain('text-signal-ahead')
    expect(summary.querySelector('.text-signal-bad')).toBeNull()
  })

  it('全部成功：不显示失败/跳过，汇总保持中性色', async () => {
    renderToolbar({
      selection: selectionOf({ updated: 2, commits: 3, upToDate: 1, skipped: 0, failed: 0 }),
    })
    await screen.findByText(/等待首轮自动检查/)

    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 2 个，共 3 个提交')
    expect(summary.textContent).toContain('已是最新 1 个')
    expect(summary.textContent).not.toContain('失败')
    expect(summary.textContent).not.toContain('跳过')
    expect(summary.querySelector('.text-signal-bad')).toBeNull()
    expect(summary.querySelector('.text-signal-ahead')).toBeNull()
  })

  it('有取消项时如实显示「已取消 N 个」：不涂红（取消不是失败）', async () => {
    renderToolbar({
      selection: selectionOf({
        updated: 1,
        commits: 1,
        upToDate: 0,
        skipped: 0,
        failed: 0,
        cancelled: 2,
      }),
    })
    await screen.findByText(/等待首轮自动检查/)

    const cancelled = screen.getByText('已取消 2 个')
    expect(cancelled.className).not.toContain('text-signal-bad')
    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 1 个，共 1 个提交')
    expect(summary.querySelector('.text-signal-bad')).toBeNull()
  })
})
