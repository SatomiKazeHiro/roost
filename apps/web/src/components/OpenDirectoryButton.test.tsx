import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { canOpenDirectory, openDirectory } from '@/lib/platform'
import { OpenDirectoryButton } from './OpenDirectoryButton'

vi.mock('@/lib/platform', () => ({
  canOpenDirectory: vi.fn(),
  openDirectory: vi.fn(),
}))

const can = vi.mocked(canOpenDirectory)
const open = vi.mocked(openDirectory)

beforeEach(() => {
  can.mockReset()
  open.mockReset()
  can.mockReturnValue(true)
  open.mockResolvedValue(undefined)
})

/**
 * 打开本地目录的交互合同：
 *
 * - 桌面壳里给出图标，点了直接调平台层（不弹确认——它不动数据、也不离开应用）；
 * - 浏览器里不画（没有系统文件管理器）；
 * - 目录不在了就禁用，别让用户点了才看到错误；
 * - 真的失败时错误留在原地，不静默。
 */
describe('OpenDirectoryButton', () => {
  it('点了把路径交给平台层', async () => {
    render(<OpenDirectoryButton path="D:/repos/canvas-editor" />)

    fireEvent.click(screen.getByRole('button', { name: '在文件资源管理器中打开' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('D:/repos/canvas-editor'))
  })

  it('浏览器里不画这枚按钮', () => {
    can.mockReturnValue(false)
    render(<OpenDirectoryButton path="D:/repos/canvas-editor" />)

    expect(screen.queryByRole('button')).toBeNull()
  })

  it('目录不在了：按钮禁用，点了也不调平台层', () => {
    render(<OpenDirectoryButton path="D:/repos/gone" disabled />)

    const button = screen.getByRole('button', { name: '目录不在了，打不开' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(open).not.toHaveBeenCalled()
  })

  it('打开失败时把错误留在原地', async () => {
    open.mockRejectedValue(new Error('目录不存在，或者不是一个目录：D:/repos/gone'))
    render(<OpenDirectoryButton path="D:/repos/gone" />)

    fireEvent.click(screen.getByRole('button', { name: '在文件资源管理器中打开' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('目录不存在'),
    )
  })
})
