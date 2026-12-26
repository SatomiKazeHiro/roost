import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { APP_VERSION } from '@git-nest/core'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { StatusBar } from './StatusBar'

/**
 * 底部状态栏（VSCode 式）：只放被动信息——自动检查状态 / 项目计数 / 版本号。
 *
 * 自动检查状态的用例是从 `ListToolbar.test.tsx` 搬来的（它现在住在状态栏里）：
 * 必须把「正在检查 / 上次自动检查 / 等待首轮」说清楚，失败数用告警色，
 * 计数与下次时间（HH:mm）收在 `title` 里。
 *
 * 项目计数：无筛选时「共 N 个项目」；有筛选时「显示 M / 共 N 个项目」，
 * 避免把「表里只有 M 行」误读成清单只剩 M 个项目。
 */

beforeEach(() => {
  useUiStore.getState().clearFilters()
  useUiStore.setState({ showArchived: false })
  server.use(
    http.get('/api/auto-fetch', () =>
      HttpResponse.json({ last: null, running: false, nextAt: null }),
    ),
    http.get('/api/projects', () => HttpResponse.json({ projects: [{}, {}, {}] })),
  )
})

function renderStatusBar() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <StatusBar />
    </QueryClientProvider>,
  )
}

describe('状态栏 · 自动检查状态', () => {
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

    renderStatusBar()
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

    renderStatusBar()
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

    renderStatusBar()
    const status = await screen.findByText(/上次自动检查/)

    expect(status.querySelector('.text-signal-bad')).toBeNull()
    expect(status.textContent).not.toContain('失败')
  })

  it('读不到自动检查状态时明说，而不是悄悄空着', async () => {
    server.use(
      http.get('/api/auto-fetch', () => HttpResponse.json({ error: 'boom' }, { status: 500 })),
    )

    renderStatusBar()
    expect(await screen.findByText('自动检查状态读不到')).toBeTruthy()
  })
})

describe('状态栏 · 项目计数与版本', () => {
  it('没有筛选时显示「共 N 个项目」', async () => {
    renderStatusBar()
    expect(await screen.findByText('共 3 个项目')).toBeTruthy()
  })

  it('有筛选时同时给出「显示 M / 共 N 个项目」，两处是同一份筛选结果', async () => {
    server.use(
      http.get('/api/projects', ({ request }) => {
        const url = new URL(request.url)
        const filtered = url.searchParams.has('attention')
        return HttpResponse.json({ projects: filtered ? [{}] : [{}, {}, {}] })
      }),
    )

    useUiStore.getState().setAttention('ready')
    renderStatusBar()

    expect(await screen.findByText('显示 1 / 共 3 个项目')).toBeTruthy()
  })

  it('右下角显示版本号（来自 core 的 APP_VERSION）', () => {
    renderStatusBar()
    expect(screen.getByText(`v${APP_VERSION}`)).toBeTruthy()
  })
})
