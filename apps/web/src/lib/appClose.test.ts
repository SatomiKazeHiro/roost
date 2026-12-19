import { afterEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { isCloseAllowed, registerCloseGuard, requestAppClose } from './appClose'
import { flushClientLogs, resetClientLog } from './clientLog'

/**
 * 关窗入口的语义。这里钉的是「不会把用户困在窗口里」与「重复关窗不叠流程」：
 *
 * - 没有守卫 → 直接关；
 * - 守卫拒绝 → 不关；同意 → 关；
 * - 守卫自己抛错 → **仍然关**（确认流程坏了不能连关窗都不让）；
 * - 并发/重复请求 → 守卫只跑一次、close 只发一次；
 * - 放行后（`allowClose`）→ 不再跑守卫，也不重复发 close。
 */

function installTauriWindow(close: ReturnType<typeof vi.fn>) {
  const win = {
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close,
    startDragging: vi.fn(),
  }
  ;(globalThis as { __TAURI__?: unknown }).__TAURI__ = {
    window: { getCurrentWindow: () => win },
  }
  return win
}

/** 装一个「守卫拒绝」再立刻注销：把模块级状态复位（含 allowClose / closeAttempted）。 */
function resetCloseState() {
  registerCloseGuard(async () => false)()
}

interface ReportBody {
  level?: string
  event?: string
  message?: string
  detail?: unknown
}

afterEach(async () => {
  resetCloseState()
  delete (globalThis as { __TAURI__?: unknown }).__TAURI__
  // 关窗失败会上报客户端日志：先把这一轮的发完再清掉，避免带进下一个用例
  await flushClientLogs()
  resetClientLog()
  vi.restoreAllMocks()
})

describe('requestAppClose', () => {
  it('没有守卫：直接关窗', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)

    await requestAppClose()

    expect(close).toHaveBeenCalledTimes(1)
    expect(isCloseAllowed()).toBe(false)
  })

  it('浏览器里（没有桌面窗口）且没有守卫：安静地什么都不做，不抛错', async () => {
    await expect(requestAppClose()).resolves.toBeUndefined()
  })

  it('守卫拒绝：不关窗，也不标记放行', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    const guard = vi.fn().mockResolvedValue(false)
    registerCloseGuard(guard)

    await requestAppClose()

    expect(guard).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    expect(isCloseAllowed()).toBe(false)
  })

  it('守卫同意：放行并关窗', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    const guard = vi.fn().mockResolvedValue(true)
    registerCloseGuard(guard)

    await requestAppClose()

    expect(guard).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(isCloseAllowed()).toBe(true)
  })

  it('守卫异步拒绝（抛错）：仍然允许关窗', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    registerCloseGuard(vi.fn().mockRejectedValue(new Error('确认框炸了')))

    await requestAppClose()

    expect(close).toHaveBeenCalledTimes(1)
    expect(isCloseAllowed()).toBe(true)
  })

  it('守卫同步抛错：仍然允许关窗', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    registerCloseGuard(() => {
      throw new Error('守卫自己崩了')
    })

    await requestAppClose()

    expect(close).toHaveBeenCalledTimes(1)
  })

  it('并发/重复关窗：守卫只跑一次，窗口只关一次', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    let release!: (allow: boolean) => void
    const guard = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve
        }),
    )
    registerCloseGuard(guard)

    const first = requestAppClose()
    const second = requestAppClose()
    const third = requestAppClose()

    await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(1))
    release(true)
    await Promise.all([first, second, third])

    expect(guard).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('放行后的再次请求：不再跑守卫，也不重复发 close', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    const guard = vi.fn().mockResolvedValue(true)
    registerCloseGuard(guard)

    await requestAppClose()
    await requestAppClose()

    expect(guard).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('取消后再次请求：重新跑守卫（用户下一回想关时还要再问一次）', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    const guard = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    registerCloseGuard(guard)

    await requestAppClose()
    expect(close).not.toHaveBeenCalled()

    await requestAppClose()
    expect(guard).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('close 失败：不抛给调用方；下次请求还能重试，且不再重问守卫', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const reports: ReportBody[] = []
    server.use(
      http.post('/api/client-log', async ({ request }) => {
        reports.push((await request.json()) as ReportBody)
        return HttpResponse.json({ ok: true })
      }),
    )
    const close = vi
      .fn()
      .mockRejectedValueOnce(new Error('窗口不存在'))
      .mockResolvedValueOnce(undefined)
    installTauriWindow(close)
    const guard = vi.fn().mockResolvedValue(true)
    registerCloseGuard(guard)

    await expect(requestAppClose()).resolves.toBeUndefined()
    expect(error).toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)

    // 失败只记录、不抛，但要留一条客户端日志（诊断包能看到「关窗失败：窗口不存在」）
    await flushClientLogs()
    expect(reports).toContainEqual(
      expect.objectContaining({
        level: 'error',
        event: 'close.window_failed',
        message: expect.stringContaining('窗口不存在'),
      }),
    )
    expect((reports[0]?.detail as { cause?: string } | undefined)?.cause).toContain('窗口不存在')

    await requestAppClose()
    expect(close).toHaveBeenCalledTimes(2)
    expect(guard).toHaveBeenCalledTimes(1)
  })

  it('winOverride：不依赖桌面壳，也能把关闭命令交给指定窗口', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    const win = {
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      close,
      startDragging: vi.fn(),
    }

    await requestAppClose(win)

    expect(close).toHaveBeenCalledTimes(1)
  })

  it('反注册守卫后：不再拦截，直接关窗', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    const guard = vi.fn().mockResolvedValue(false)
    const unregister = registerCloseGuard(guard)
    unregister()

    await requestAppClose()

    expect(guard).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('晚到的旧反注册不会摘掉新守卫', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)

    const oldUnregister = registerCloseGuard(async () => false)
    const newGuard = vi.fn().mockResolvedValue(true)
    registerCloseGuard(newGuard)
    oldUnregister() // 旧清理迟到：不能把新守卫摘掉

    await requestAppClose()
    expect(newGuard).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('守卫在运行期间被注销：迟到的「同意」作废，不能绕过新状态关窗', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    installTauriWindow(close)
    let release!: (allow: boolean) => void
    const unregister = registerCloseGuard(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve
        }),
    )

    const pending = requestAppClose()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    unregister()
    release(true)
    await pending

    expect(close).not.toHaveBeenCalled()
  })
})
