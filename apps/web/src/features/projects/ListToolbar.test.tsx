import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { Toolbar } from './ListToolbar'

/**
 * 工具条上的接线：
 *
 * - 「刷新」必须真的打 `POST /api/auto-fetch`，并把结果说出来（成功几个、跳过几个）。
 *   **失败时不许沉默**：刷新失败却显示「好了」是最坏的一种反馈。
 * - 常驻的自动检查状态必须把「正在检查 / 上次自动检查 / 等待首轮」说清楚，
 *   失败数用告警色，计数与下次时间（HH:mm）收在 `title` 里。
 * - 批量更新汇总必须把四种结局（已更新 / 已是最新 / 跳过 / 失败）都摆出来，
 *   跳过用琥珀、失败用红；0 个失败不许涂红。
 *
 * 自动状态会打 `GET /api/auto-fetch`；这里 `onUnhandledFrame: 'error'`，所以每条
 * 用例之前先给一条默认 handler（空状态），需要别的状态再 `server.use` 覆盖。
 */

beforeEach(() => {
  server.use(
    http.get('/api/auto-fetch', () =>
      HttpResponse.json({ last: null, running: false, nextAt: null }),
    ),
  )
})

type Selection = NonNullable<Parameters<typeof Toolbar>[0]['selection']>

/** 刷新按钮与自动状态用了 react-query，所以要给它一个 client */
function renderToolbar(selection?: Selection) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <Toolbar total={3} onScan={() => {}} selection={selection ?? null} />
    </QueryClientProvider>,
  )
}

function selectionOf(summary: Record<string, number>): Selection {
  return {
    count: 4,
    busy: false,
    done: 4,
    total: 4,
    summary,
    onRun: () => {},
    onClear: () => {},
  }
}

describe('工具条', () => {
  it('「刷新」联网跑一轮，并把结果说出来', async () => {
    let calls = 0
    let statusGets = 0
    server.use(
      // 刷新成功后共享动作会失效自动状态 → 这里第二次 GET 才带上「上一轮」，
      // 于是工具栏状态会从「等待首轮」变成「上次自动检查 刚刚」。
      http.get('/api/auto-fetch', () => {
        statusGets += 1
        return HttpResponse.json({
          last:
            statusGets >= 2
              ? {
                  at: new Date().toISOString(),
                  projects: 3,
                  checked: 2,
                  skipped: 1,
                  failed: 0,
                }
              : null,
          running: false,
          nextAt: null,
        })
      }),
      http.post('/api/auto-fetch', () => {
        calls += 1
        return HttpResponse.json({
          summary: { at: new Date().toISOString(), projects: 3, checked: 2, skipped: 1, failed: 0 },
        })
      }),
    )

    renderToolbar()
    // 自动状态是常驻的（还没有自动轮次时也要说清楚在等什么）
    await screen.findByText(/等待首轮自动检查/)
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))

    await waitFor(() => expect(screen.getByText(/已刷新 2 个/)).toBeTruthy())
    // 跳过的那几个也说清楚（自己的项目默认不联网，不说用户会以为漏了）
    expect(screen.getByText(/跳过 1 个/)).toBeTruthy()
    expect(calls).toBe(1)
    // 刷新不只是刷新了列表：常驻的自动状态也立刻对齐成刚跑完的那一轮
    await waitFor(() => expect(screen.getByText(/上次自动检查/)).toBeTruthy())
    expect(statusGets).toBeGreaterThanOrEqual(2)
  })

  it('刷新失败时不沉默（把后端那句话摆出来）', async () => {
    server.use(
      http.post('/api/auto-fetch', () =>
        HttpResponse.json({ message: '连不上后端，确认 apps/server 还在跑' }, { status: 500 }),
      ),
    )

    renderToolbar()
    await screen.findByText(/等待首轮自动检查/)
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toContain('连不上后端')
  })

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

describe('批量更新汇总', () => {
  it('四种结局都摆出来：已更新（含提交数）/ 已是最新 / 跳过（琥珀）/ 失败（告警色）', async () => {
    renderToolbar(
      selectionOf({ updated: 1, commits: 2, upToDate: 1, skipped: 1, failed: 1 }),
    )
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
    renderToolbar(selectionOf({ updated: 0, commits: 0, upToDate: 0, skipped: 2, failed: 0 }))
    await screen.findByText(/等待首轮自动检查/)

    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 0 个')
    const skipped = screen.getByText('跳过 2 个')
    expect(skipped.className).toContain('text-signal-ahead')
    expect(summary.querySelector('.text-signal-bad')).toBeNull()
  })

  it('全部成功：不显示失败/跳过，汇总保持中性色', async () => {
    renderToolbar(selectionOf({ updated: 2, commits: 3, upToDate: 1, skipped: 0, failed: 0 }))
    await screen.findByText(/等待首轮自动检查/)

    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 2 个，共 3 个提交')
    expect(summary.textContent).toContain('已是最新 1 个')
    expect(summary.textContent).not.toContain('失败')
    expect(summary.textContent).not.toContain('跳过')
    expect(summary.querySelector('.text-signal-bad')).toBeNull()
    expect(summary.querySelector('.text-signal-ahead')).toBeNull()
  })
})
