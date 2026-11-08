import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { ScanDialog } from './ScanDialog'

/**
 * 扫描从设置里搬出来之后的两条接线。
 *
 * 它钉的是**入口与容器**：开关是 store 上一个独立的标志（`scanOpen`，不再借用
 * `settingsOpen`），内容仍然是原来那一段 `ScanSection`（所以这里用一个只有它才有的
 * 字段当证据——「往下扫几层」）。
 */
function renderDialog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ScanDialog />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  useUiStore.setState({ scanOpen: false, settingsOpen: false })
})

/** 装一个假的桌面壳：`dialog.open` 的返回值由用例定（null = 用户取消）。 */
function installTauriOpen(result: string | null) {
  const g = globalThis as { __TAURI__?: unknown }
  g.__TAURI__ = { dialog: { open: vi.fn().mockResolvedValue(result) } }
}

afterEach(() => {
  delete (globalThis as { __TAURI__?: unknown }).__TAURI__
})

/** 接住扫描请求；设置接口给一个最简的可用响应。 */
function serveScan(scanned: Record<string, unknown>[]) {
  server.use(
    http.get('/api/settings', () => HttpResponse.json({ scanDirs: [], confirmThreshold: 20 })),
    http.post('/api/scan', async ({ request }) => {
      scanned.push((await request.json()) as Record<string, unknown>)
      return HttpResponse.json({ dir: 'D:/Git', candidates: 0, truncated: false, found: [] })
    }),
  )
}

describe('扫描目录弹窗', () => {
  it('关着的时候什么都不渲染', () => {
    const { container } = renderDialog()
    expect(container.firstChild).toBeNull()
  })

  it('打开时是一个叫「扫描目录」的弹窗，里面就是原来那段扫描', () => {
    useUiStore.setState({ scanOpen: true })
    renderDialog()

    expect(screen.getByRole('dialog', { name: '扫描目录' })).toBeTruthy()
    // 「往下扫几层」只有扫描那一段有——用它证明装的确实是 ScanSection，而不是空壳
    expect(screen.getByLabelText('往下扫几层')).toBeTruthy()
  })

  it('它和设置是**两个独立的开关**：开扫描不会顺手把设置也打开', () => {
    useUiStore.setState({ scanOpen: true })
    renderDialog()

    expect(useUiStore.getState().settingsOpen).toBe(false)
  })
})

/**
 * 路径这一行的**两种环境**。平台差异只允许出现在 `lib/platform.ts`，这里只钉
 * 组件层的两种结局（判定本身有 `platform.test.ts` 管）：
 *
 * - 浏览器：没有系统目录选择框，手输是正常状态——**不画**那枚按钮；
 * - 桌面壳：「选择目录」出现，选完路径自动进输入框，点扫描发的就是它。
 */
describe('扫描目录弹窗 · 路径输入', () => {
  it('浏览器里：手输照旧——「扫描」在，「选择目录」不在', () => {
    useUiStore.setState({ scanOpen: true })
    renderDialog()

    expect(screen.getByLabelText('要扫描的目录')).toBeTruthy()
    expect(screen.getByRole('button', { name: '扫描' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '选择目录' })).toBeNull()
  })

  it('桌面壳里：**不画输入框**——整行就是一枚「选择目录」，选完直接开扫', async () => {
    installTauriOpen('D:/Git/knowledge-base')
    const scanned: Record<string, unknown>[] = []
    serveScan(scanned)

    useUiStore.setState({ scanOpen: true })
    renderDialog()

    // 「选择目录」≈ web 那边的「输入框 + 扫描」：一个控件承担整行，不并排
    expect(screen.queryByLabelText('要扫描的目录')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '选择目录' }))

    await waitFor(() => expect(scanned).toHaveLength(1))
    expect(scanned[0]).toMatchObject({ dir: 'D:/Git/knowledge-base' })
  })

  it('回车直接扫（换 PathField 之后这条路不能丢）', async () => {
    const scanned: Record<string, unknown>[] = []
    serveScan(scanned)

    useUiStore.setState({ scanOpen: true })
    renderDialog()

    fireEvent.change(screen.getByLabelText('要扫描的目录'), { target: { value: 'D:/Git' } })
    fireEvent.keyDown(screen.getByLabelText('要扫描的目录'), { key: 'Enter' })

    await waitFor(() => expect(scanned).toHaveLength(1))
    expect(scanned[0]).toMatchObject({ dir: 'D:/Git', remember: true })
  })
})
