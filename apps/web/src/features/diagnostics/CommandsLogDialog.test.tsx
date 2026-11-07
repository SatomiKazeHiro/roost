import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { CommandsLogDialog } from './CommandsLogDialog'

/**
 * 命令日志弹窗：这个软件自己跑了哪些 git 命令。
 *
 * 它是排查工具不是设置（入口在左侧导航条）。这里钉三件事：
 * 开着才请求、条目渲染出来、清空要先过确认框。
 */

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <CommandsLogDialog />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  useUiStore.setState({ commandsLogOpen: false })
})

const entry = {
  at: new Date().toISOString(),
  label: 'auto-fetch',
  args: ['fetch', 'origin'],
  cwd: 'D:/Git/x',
  code: 0,
  ms: 42,
  timedOut: false,
}

describe('命令日志弹窗', () => {
  it('关着时什么都不渲染、也不发请求', () => {
    let called = false
    server.use(
      http.get('/api/commands', () => {
        called = true
        return HttpResponse.json({ entries: [], total: 0, lastAutoFetch: null })
      }),
    )
    renderDialog()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(called).toBe(false)
  })

  it('打开后列出条目；清空要先确认', async () => {
    useUiStore.setState({ commandsLogOpen: true })
    server.use(
      http.get('/api/commands', () =>
        HttpResponse.json({ entries: [entry], total: 1, lastAutoFetch: null }),
      ),
    )
    renderDialog()

    await screen.findByText(/git fetch origin/)
    expect(screen.getByText(/最近 1 条/)).toBeTruthy()

    // 清空不能直接清：先问一句（确认框弹出来了，这就是证据）
    fireEvent.click(screen.getByRole('button', { name: /清空/ }))
    await screen.findByText(/清空命令日志？/)
  })

  it('读不到时如实说，不装成「还没有记录」', async () => {
    useUiStore.setState({ commandsLogOpen: true })
    server.use(
      http.get('/api/commands', () =>
        HttpResponse.json({ message: '连不上后端' }, { status: 500 }),
      ),
    )
    renderDialog()
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toContain('连不上后端')
  })
})
