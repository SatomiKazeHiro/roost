import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { openExternal } from '@/lib/platform'
import { ExternalLink } from './ExternalLink'

vi.mock('@/lib/platform', () => ({ openExternal: vi.fn() }))

const open = vi.mocked(openExternal)

beforeEach(() => {
  open.mockReset()
  open.mockResolvedValue(undefined)
})

/**
 * 外链的**交互合同**，不是样式：
 *
 * 1. 点文字、点尾随图标，都只是**弹确认**，不直接开；
 * 2. 确认之后才交给平台层（`openExternal` 自己决定系统浏览器还是新标签页）；
 * 3. 打不开时错误留在弹窗里——用户能看见、能重试，而不是点完没反应。
 */
describe('ExternalLink', () => {
  it('点文字先弹确认，确认后才交给平台打开', async () => {
    render(<ExternalLink href="https://example.com/a">项目主页</ExternalLink>)

    fireEvent.click(screen.getByRole('link', { name: '项目主页' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(open).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '继续访问' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.com/a'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('点链接后面的图标也弹同一个确认；取消不打开', () => {
    render(<ExternalLink href="https://example.com/a">项目主页</ExternalLink>)

    fireEvent.click(screen.getByRole('button', { name: /打开外部链接/ }))
    expect(screen.getByRole('dialog')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('中键也走确认，不让 webview 自己开新窗口', () => {
    render(<ExternalLink href="https://example.com/a">项目主页</ExternalLink>)

    // testing-library 这版没有 fireEvent.auxClick，直接派发原生事件
    fireEvent(
      screen.getByRole('link', { name: '项目主页' }),
      new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }),
    )
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(open).not.toHaveBeenCalled()
  })

  it('打开失败时把错误留在弹窗里，不假装成功', async () => {
    open.mockRejectedValue(new Error('系统里没有可用的浏览器'))
    render(<ExternalLink href="https://example.com/a">项目主页</ExternalLink>)

    fireEvent.click(screen.getByRole('link', { name: '项目主页' }))
    fireEvent.click(screen.getByRole('button', { name: '继续访问' }))

    await waitFor(() => expect(screen.getByText(/系统里没有可用的浏览器/)).toBeTruthy())
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('正文行内链接可以关掉尾随图标，确认流程不变', () => {
    render(
      <ExternalLink href="https://example.com/a" withIcon={false}>
        项目主页
      </ExternalLink>,
    )

    expect(screen.queryByRole('button', { name: /打开外部链接/ })).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: '项目主页' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
})
