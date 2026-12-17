import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RemoteRow } from './RemoteRow'

/**
 * 远程地址那一行（第 2 批：SSH 仓库也能确认来源）。
 *
 * 两条底线：
 * 1. https 才做成外链（点开走确认弹窗）；SSH 地址**绝不能**变成链接——
 *    浏览器会把 `git@host:repo` 当相对路径，点一下跳到本应用里不存在的地址；
 * 2. SSH / 本地 remote 不能整行藏掉：用户要能核对「这是哪一份、从哪来」，
 *    并可以一键复制去终端里排查认证。
 */
describe('RemoteRow', () => {
  it('https 地址仍是一枚外链（不出现只读文本与复制按钮）', () => {
    render(<RemoteRow url="https://github.com/owner/repo" />)
    const link = screen.getByRole('link')
    expect(link.getAttribute('href')).toBe('https://github.com/owner/repo')
    expect(screen.queryByTestId('remote-readonly')).toBeNull()
    expect(screen.queryByRole('button', { name: '复制远程地址' })).toBeNull()
  })

  it('SSH scp 形式：只读文本 + 复制，不做成链接', () => {
    render(<RemoteRow url="git@github.com:owner/repo.git" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByTestId('remote-readonly').textContent).toBe('git@github.com:owner/repo.git')
    expect(screen.getByText('远程（SSH）')).toBeTruthy()
    expect(screen.getByRole('button', { name: '复制远程地址' })).toBeTruthy()
  })

  it('ssh:// 形式也识别为 SSH 只读文本', () => {
    render(<RemoteRow url="ssh://git@example.com:2222/owner/repo.git" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('远程（SSH）')).toBeTruthy()
    expect(screen.getByTestId('remote-readonly').textContent).toBe(
      'ssh://git@example.com:2222/owner/repo.git',
    )
  })

  it('本地路径 / file 形式：显示为只读文本，不猜网页地址', () => {
    render(<RemoteRow url="D:/Git/local-remote.git" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByTestId('remote-readonly').textContent).toBe('D:/Git/local-remote.git')
    expect(screen.getByText('远程')).toBeTruthy()
  })

  it('复制成功给可见反馈；剪贴板不可用时如实说失败（不假装复制了）', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const original = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    try {
      render(<RemoteRow url="git@github.com:owner/repo.git" />)
      fireEvent.click(screen.getByRole('button', { name: '复制远程地址' }))
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('git@github.com:owner/repo.git'))
      await waitFor(() => expect(screen.getByText('已复制')).toBeTruthy())
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: original })
    }

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    try {
      render(<RemoteRow url="git@github.com:other/repo.git" />)
      fireEvent.click(screen.getAllByRole('button', { name: '复制远程地址' })[0]!)
      await waitFor(() => expect(screen.getByText('复制失败，请手动选中')).toBeTruthy())
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: original })
    }
  })

  it('没有 remote 时整行不出', () => {
    const { container } = render(<RemoteRow url={null} />)
    expect(container.textContent).toBe('')
  })
})
