import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { requestAppClose } from '@/lib/appClose'
import { TitleBar } from './TitleBar'

vi.mock('@/lib/appClose', () => ({ requestAppClose: vi.fn() }))

/**
 * 标题栏关闭按钮的接线：
 *
 * - 关闭**必须**走 `requestAppClose()`（关窗守卫/优雅停服的唯一入口），
 *   不能像以前那样直接 `win.close()`——否则有任务时会被硬杀 sidecar；
 * - 最小化 / 最大化保持原样；
 * - 旧壳没有 `onCloseRequested` 时三枚按钮照样画（标题栏不能因此消失）。
 */

const closeRequest = vi.mocked(requestAppClose)

function installTauriWindow(extra: Record<string, unknown> = {}) {
  const win = {
    minimize: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    startDragging: vi.fn().mockResolvedValue(undefined),
    ...extra,
  }
  ;(globalThis as { __TAURI__?: unknown }).__TAURI__ = {
    window: { getCurrentWindow: () => win },
  }
  return win
}

afterEach(() => {
  delete (globalThis as { __TAURI__?: unknown }).__TAURI__
  vi.clearAllMocks()
})

describe('TitleBar', () => {
  it('浏览器里不画窗口控件（没有真窗口可控制）', () => {
    render(<TitleBar />)

    expect(screen.getByText('Roost')).toBeTruthy()
    expect(screen.getByText('栖栈 · 本地仓库清单')).toBeTruthy()
    expect(document.querySelector('img[src="/brand/roost-small.svg"]')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
    expect(screen.queryByRole('button', { name: '最小化' })).toBeNull()
  })

  it('桌面壳里关闭按钮走 requestAppClose，不直接调 win.close；最小化/最大化保持原样', () => {
    const win = installTauriWindow()
    render(<TitleBar />)

    fireEvent.click(screen.getByRole('button', { name: '最小化' }))
    expect(win.minimize).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '最大化 / 还原' }))
    expect(win.toggleMaximize).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(closeRequest).toHaveBeenCalledTimes(1)
    // 关键：不能绕过守卫直接关
    expect(win.close).not.toHaveBeenCalled()
  })

  it('旧壳没有 onCloseRequested：标题栏与关闭按钮仍然在（能力是可选的）', () => {
    installTauriWindow()
    render(<TitleBar />)

    expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy()
  })
})
