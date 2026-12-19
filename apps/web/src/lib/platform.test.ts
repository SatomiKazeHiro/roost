import { afterEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import {
  PlatformError,
  canOpenDirectory,
  canPickDirectory,
  capabilities,
  desktopWindow,
  onWindowCloseRequested,
  openDirectory,
  openExternal,
  pickDirectory,
} from './platform'
import { flushClientLogs, resetClientLog } from './clientLog'

/**
 * 平台模块的语义。这里钉的是**两种环境下的返回值含义**，尤其这一条：
 *
 * - `null` = 用户点了取消；
 * - 能力不可用 / 打开失败 = **抛 `PlatformError`**。
 *
 * 把「不可用」也做成 `null` 是最容易犯的那种错：界面会把一次故障显示成
 * 「用户取消了」，于是排查时什么都看不到（这是"不静默兜底"在这块的具体落点）。
 */

/** 装一个假的 `__TAURI__`；传 undefined = 拆掉，模拟浏览器。 */
function installTauri(value: unknown) {
  const g = globalThis as { __TAURI__?: unknown }
  if (value === undefined) delete g.__TAURI__
  else g.__TAURI__ = value
}

afterEach(async () => {
  installTauri(undefined)
  // 原生关窗监听失败会上报一条 warn：先发完再清，避免带进下一个用例
  await flushClientLogs()
  resetClientLog()
  vi.restoreAllMocks()
})

describe('桌面壳能力检测', () => {
  it('浏览器里：两项能力都没有，窗口控件返回 null', () => {
    expect(desktopWindow()).toBeNull()
    expect(capabilities()).toEqual({ windowControls: false, nativeFolderPicker: false })
    expect(canPickDirectory()).toBe(false)
  })

  it('v2 形态（模块命名空间 + getCurrentWindow）也认', () => {
    const win = { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn() }
    installTauri({ window: { getCurrentWindow: () => win } })
    expect(desktopWindow()).toBe(win)
    expect(capabilities().windowControls).toBe(true)
  })

  it('方法没挂齐就说没有（只判对象在不在会得到假的肯定）', () => {
    installTauri({ window: { getCurrentWindow: () => ({ minimize: () => Promise.resolve() }) } })
    expect(desktopWindow()).toBeNull()
    expect(capabilities().windowControls).toBe(false)
  })

  it('桌面壳缺 dialog 插件：窗口控件在、选目录不在（这正是漏配置的样子）', () => {
    installTauri({
      window: { close: () => Promise.resolve(), minimize: () => Promise.resolve(), toggleMaximize: () => Promise.resolve() },
    })
    expect(capabilities()).toEqual({ windowControls: true, nativeFolderPicker: false })
  })
})

describe('选目录', () => {
  it('只有核心 API（withGlobalTauri 的常见形态）：走 invoke 那条兜底路', async () => {
    const invoke = vi.fn().mockResolvedValue('D:/Git/git-nest')
    installTauri({ core: { invoke } })

    expect(canPickDirectory()).toBe(true)
    await expect(pickDirectory()).resolves.toBe('D:/Git/git-nest')
    // 插件命令的底层通道；options 原样带过去（参数名必须是 options）
    expect(invoke).toHaveBeenCalledWith('plugin:dialog|open', {
      options: { directory: true, multiple: false },
    })
  })

  it('两条路都在时，优先用插件自己的 JS API', async () => {
    const open = vi.fn().mockResolvedValue('D:/a')
    const invoke = vi.fn().mockResolvedValue('D:/b')
    installTauri({ dialog: { open }, core: { invoke } })

    await expect(pickDirectory()).resolves.toBe('D:/a')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('不可用时抛 PlatformError，不是返回 null', async () => {
    await expect(pickDirectory()).rejects.toBeInstanceOf(PlatformError)
    // 浏览器与「壳里漏了插件」要说清是哪一种：排查方向完全不同
    await expect(pickDirectory()).rejects.toThrow(/浏览器/)
    installTauri({ window: {} })
    await expect(pickDirectory()).rejects.toThrow(/dialog 插件/)
  })

  it('选中目录就返回那个绝对路径，选项按「选目录、单选」传下去', async () => {
    const open = vi.fn().mockResolvedValue('D:\\Git\\canvas-editor')
    installTauri({ dialog: { open } })

    await expect(pickDirectory('选一个仓库目录')).resolves.toBe('D:\\Git\\canvas-editor')
    expect(open).toHaveBeenCalledWith({ directory: true, multiple: false, title: '选一个仓库目录' })
  })

  it('用户取消 → null（这是唯一一个 null 的含义）', async () => {
    installTauri({ dialog: { open: vi.fn().mockResolvedValue(null) } })
    await expect(pickDirectory()).resolves.toBeNull()
  })

  it('回了数组（多选）也取第一个，不当错误', async () => {
    installTauri({ dialog: { open: vi.fn().mockResolvedValue(['D:/a', 'D:/b']) } })
    await expect(pickDirectory()).resolves.toBe('D:/a')
  })

  it('底层抛错 → 包成 PlatformError，原始错误留在 message 与 cause 里', async () => {
    const boom = new Error('OS error 1223')
    installTauri({ dialog: { open: vi.fn().mockRejectedValue(boom) } })

    const err = await pickDirectory().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlatformError)
    expect((err as PlatformError).capability).toBe('native-folder-picker')
    expect((err as PlatformError).message).toContain('OS error 1223')
    expect((err as PlatformError).cause).toBe(boom)
  })
})

describe('打开外部链接', () => {
  it('浏览器里交给新标签页，带 noopener/noreferrer', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)

    await expect(openExternal('https://example.com/a')).resolves.toBeUndefined()
    expect(open).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer')
  })

  it('桌面壳里走 shell 插件的 open，交给系统默认程序', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    installTauri({ core: { invoke } })

    await expect(openExternal('https://example.com/a')).resolves.toBeUndefined()
    // 参数名必须是 path：shell 插件的命令签名是 open(path, with?)
    expect(invoke).toHaveBeenCalledWith('plugin:shell|open', { path: 'https://example.com/a' })
  })

  it('不是 http(s)/mailto 的地址在平台层就拒绝，不交给 shell', async () => {
    const invoke = vi.fn()
    installTauri({ core: { invoke } })

    await expect(openExternal('javascript:alert(1)')).rejects.toBeInstanceOf(PlatformError)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('shell 抛错 → 包成 PlatformError，原始错误留在 cause 里', async () => {
    const boom = new Error('not allowed')
    installTauri({ core: { invoke: vi.fn().mockRejectedValue(boom) } })

    const err = await openExternal('https://example.com/a').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlatformError)
    expect((err as PlatformError).capability).toBe('open-external')
    expect((err as PlatformError).message).toContain('not allowed')
    expect((err as PlatformError).cause).toBe(boom)
  })
})

describe('打开本地目录', () => {
  it('浏览器里没有系统文件管理器', async () => {
    expect(canOpenDirectory()).toBe(false)
    await expect(openDirectory('D:/repos/canvas-editor')).rejects.toThrow(/浏览器/)
  })

  it('桌面壳里走 open_directory 自定义命令', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    installTauri({ core: { invoke } })

    expect(canOpenDirectory()).toBe(true)
    await expect(openDirectory('D:/repos/canvas-editor')).resolves.toBeUndefined()
    // 参数名必须是 path：Rust 侧签名是 open_directory(path: String)
    expect(invoke).toHaveBeenCalledWith('open_directory', { path: 'D:/repos/canvas-editor' })
  })

  it('命令抛错 → 包成 PlatformError，原始错误留在 cause 里', async () => {
    const boom = new Error('目录不存在')
    installTauri({ core: { invoke: vi.fn().mockRejectedValue(boom) } })

    const err = await openDirectory('D:/repos/gone').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlatformError)
    expect((err as PlatformError).capability).toBe('open-directory')
    expect((err as PlatformError).message).toContain('目录不存在')
    expect((err as PlatformError).cause).toBe(boom)
  })
})

describe('原生关窗事件（关窗保护用）', () => {
  /** 造一个带三枚控件 + 可选 onCloseRequested 的窗口。 */
  function tauriWindow(extra: Record<string, unknown> = {}) {
    return {
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      close: vi.fn(),
      ...extra,
    }
  }

  it('浏览器里没有窗口：返回 null（自绘关闭按钮仍可用）', async () => {
    await expect(onWindowCloseRequested(() => {})).resolves.toBeNull()
  })

  it('旧壳没有 onCloseRequested：返回 null，但标题栏的三枚控件照常判定为可用', async () => {
    const win = tauriWindow()
    installTauri({ window: { getCurrentWindow: () => win } })

    // 这一条是回归：onCloseRequested 不能被塞进 currentWindow() 的必需清单，
    // 否则旧壳里整条标题栏（含关闭按钮）都会消失。
    expect(desktopWindow()).toBe(win)
    expect(capabilities().windowControls).toBe(true)
    await expect(onWindowCloseRequested(() => {})).resolves.toBeNull()
  })

  it('v2 形态：onCloseRequested 返回 Promise<取消函数>，事件原样交给守卫', async () => {
    const unlisten = vi.fn()
    const captured: {
      handler: ((event: { preventDefault(): void }) => void | Promise<void>) | null
    } = { handler: null }
    const onCloseRequested = vi.fn(
      (handler: (event: { preventDefault(): void }) => void | Promise<void>) => {
        captured.handler = handler
        return Promise.resolve(unlisten)
      },
    )
    const win = tauriWindow({ onCloseRequested })
    installTauri({ window: { getCurrentWindow: () => win } })

    const handler = vi.fn()
    const off = await onWindowCloseRequested(handler)
    expect(off).toBe(unlisten)
    expect(onCloseRequested).toHaveBeenCalledTimes(1)

    const event = { preventDefault: vi.fn() }
    captured.handler?.(event)
    expect(handler).toHaveBeenCalledWith(event)

    off?.()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('兼容直接返回取消函数的旧实现（不是 Promise）', async () => {
    const unlisten = vi.fn()
    const win = tauriWindow({ onCloseRequested: vi.fn(() => unlisten) })
    installTauri({ window: { getCurrentWindow: () => win } })

    await expect(onWindowCloseRequested(() => {})).resolves.toBe(unlisten)
  })

  it('订阅成功却没返回取消函数：给一个空操作，卸载时照常调用不出错', async () => {
    const win = tauriWindow({ onCloseRequested: vi.fn(() => undefined) })
    installTauri({ window: { getCurrentWindow: () => win } })

    const off = await onWindowCloseRequested(() => {})
    expect(typeof off).toBe('function')
    expect(() => off?.()).not.toThrow()
  })

  it('订阅失败（如漏了 core:event:default）：优雅返回 null 并留一条日志，不把界面搞挂', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const reports: Record<string, unknown>[] = []
    server.use(
      http.post('/api/client-log', async ({ request }) => {
        reports.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json({ ok: true })
      }),
    )
    const win = tauriWindow({
      onCloseRequested: vi.fn().mockRejectedValue(new Error('event.listen not allowed')),
    })
    installTauri({ window: { getCurrentWindow: () => win } })

    await expect(onWindowCloseRequested(() => {})).resolves.toBeNull()
    expect(warn).toHaveBeenCalled()

    // 控制台之外再留一条客户端日志（warn），诊断包里能看到是原生关窗监听失效
    await flushClientLogs()
    expect(reports).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        event: 'close.native_listen_failed',
        message: expect.stringContaining('event.listen not allowed'),
      }),
    )
  })
})
