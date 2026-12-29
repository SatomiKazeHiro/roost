import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { Sider } from './Sider'
import { useUiStore } from '@/store/ui'

/**
 * 左侧窄导航条（Sider）的接线。
 *
 * 它只有两类东西：页面菜单（现在只有「仓库」）、底部全局动作
 * （命令日志、设置）。过滤器**不在这里**——它是仓库页自己的控件，
 * 住在 `Workspace` 的 split 里（那条边界写在组件注释里，这里钉行为）。
 *
 * 原来底部还有一枚禁用的「主题切换」占位按钮，已经删掉；下面钉住它不再出现，
 * 以及原来靠 `/preview` 验证的「非仓库路由没有激活项」改用不存在的路径。
 */

function renderSider(initialPath = '/') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Sider />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  useUiStore.setState({ settingsOpen: false })
})

describe('Sider', () => {
  it('页面菜单里有「仓库」，在清单路由上处于激活态', () => {
    renderSider('/projects/2')
    const item = screen.getByRole('button', { name: '仓库' })
    expect(item.getAttribute('aria-current')).toBe('page')
  })

  it('非仓库路由没有激活项', () => {
    renderSider('/nope')
    expect(screen.getByRole('button', { name: '仓库' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('button', { name: 'Agent' }).getAttribute('aria-current')).toBeNull()
  })

  it('页面菜单里有「Agent」，在 Agent 路由上处于激活态', () => {
    renderSider('/agent/3')
    expect(screen.getByRole('button', { name: 'Agent' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('button', { name: '仓库' }).getAttribute('aria-current')).toBeNull()
  })

  it('设置按钮打开设置弹窗', () => {
    renderSider()
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(useUiStore.getState().settingsOpen).toBe(true)
  })

  it('命令日志按钮打开日志弹窗（与设置解耦的排查入口）', () => {
    renderSider()
    fireEvent.click(screen.getByRole('button', { name: '命令日志' }))
    expect(useUiStore.getState().commandsLogOpen).toBe(true)
  })

  it('主题占位按钮已删：不再有那枚点了没反应的禁用按钮', () => {
    renderSider()
    expect(screen.queryByRole('button', { name: /主题/ })).toBeNull()
  })
})
