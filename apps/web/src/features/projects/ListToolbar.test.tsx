import { describe, expect, it } from 'vitest'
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
 */

/** 刷新按钮用了 react-query（mutation），所以要给它一个 client */
function renderToolbar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <Toolbar total={3} onScan={() => {}} />
    </QueryClientProvider>,
  )
}

describe('工具条', () => {
  it('「添加项目」在动作组里、刷新左边', () => {
    renderToolbar()
    const add = screen.getByRole('button', { name: /添加项目/ })
    const refresh = screen.getByRole('button', { name: /^刷新$/ })
    // 纯图标按钮没有文字，这里钉的是**位置**：添加 → … → 刷新
    expect(add.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('「刷新」联网跑一轮，并把结果说出来', async () => {
    let calls = 0
    server.use(
      http.post('/api/auto-fetch', () => {
        calls += 1
        return HttpResponse.json({
          summary: { at: new Date().toISOString(), projects: 3, checked: 2, skipped: 1, failed: 0 },
        })
      }),
    )

    renderToolbar()
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))

    await waitFor(() => expect(screen.getByText(/已刷新 2 个/)).toBeTruthy())
    // 跳过的那几个也说清楚（自己的项目默认不联网，不说用户会以为漏了）
    expect(screen.getByText(/跳过 1 个/)).toBeTruthy()
    expect(calls).toBe(1)
  })

  it('刷新失败时不沉默（把后端那句话摆出来）', async () => {
    server.use(
      http.post('/api/auto-fetch', () =>
        HttpResponse.json({ message: '连不上后端，确认 apps/server 还在跑' }, { status: 500 }),
      ),
    )

    renderToolbar()
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toContain('连不上后端')
  })
})
