import { beforeEach, describe, expect, it } from 'vitest'
import { useUiStore } from './ui'

/**
 * 任务中心的打开状态。
 *
 * 它必须住在 store（而不是某个页面）里：任务中心是全局弹窗，入口在工具条，
 * 顶部「检查更新」之后也会自动打开它；另一个 agent 的清单页代码按
 * `tasksOpen` / `openTasks` / `closeTasks` 这几个名字读写，名字就是契约。
 */
describe('任务中心打开状态', () => {
  beforeEach(() => {
    useUiStore.setState({ tasksOpen: false })
  })

  it('默认关着；openTasks / closeTasks 切换它，且不打扰别的弹窗', () => {
    expect(useUiStore.getState().tasksOpen).toBe(false)

    useUiStore.getState().openTasks()
    expect(useUiStore.getState().tasksOpen).toBe(true)

    // 打开任务中心不该顺手关掉设置 / 命令日志 / 扫描这些各自的开关
    useUiStore.setState({ settingsOpen: true, commandsLogOpen: true, scanOpen: true })
    useUiStore.getState().closeTasks()
    expect(useUiStore.getState().tasksOpen).toBe(false)
    expect(useUiStore.getState().settingsOpen).toBe(true)
    expect(useUiStore.getState().commandsLogOpen).toBe(true)
    expect(useUiStore.getState().scanOpen).toBe(true)
  })
})
