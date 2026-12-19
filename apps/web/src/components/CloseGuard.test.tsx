import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { requestAppClose } from '@/lib/appClose'
import { flushClientLogs, resetClientLog } from '@/lib/clientLog'
import { AppShell } from '@/layouts/AppShell'
import { CloseGuard, waitForServiceStop } from './CloseGuard'

/**
 * 关窗保护的完整流程（MSW mock 服务端契约 + 假 Tauri 全局）：
 *
 * - 没有活动任务：不弹确认，`POST /shutdown {cancelTasks:false}` → 等健康检查停 → 关窗；
 * - 有活动任务：**一次**确认框；取消不关、不请求关停；确认后 `{cancelTasks:true}` → 等停 → 关窗；
 * - 读不到活动（服务已停/报错）：直接允许关闭；
 * - 关停请求失败：不假装成功、不干等，直接放行（Rust 兜底）；
 * - 重复关窗（再点一次 / Alt+F4）：复用同一次决定，不叠弹窗、不重复请求；
 * - 原生关窗事件：先 `preventDefault()` 拦住，再走与标题栏关闭按钮相同的流程；
 * - 放行后 `win.close()` 触发的第二次 close-requested 不再被拦截（否则死循环）；
 * - 旧壳没有 `onCloseRequested`：不崩，自绘关闭按钮仍受保护。
 *
 * 「等待服务停」用真实的 150ms 轮询 + 200ms 收尾宽限（见 CloseGuard.tsx 文件头），
 * 所以每个走关停的用例大约 0.4–0.6s；超时上限本身用 `waitForServiceStop` 的小参数单测，
 * 不在这里真等 4s/10s。
 */

type NativeCloseHandler = (event: { preventDefault(): void }) => void | Promise<void>

let nativeHandler: NativeCloseHandler | null = null
let unlisten: ReturnType<typeof vi.fn>
let closeMock: ReturnType<typeof vi.fn>
let onCloseRequestedMock: ReturnType<typeof vi.fn>

/** 装一个带 onCloseRequested 的假 Tauri 窗口；返回窗口方法方便断言。 */
function installTauriWindow({ withCloseEvent = true } = {}) {
  nativeHandler = null
  unlisten = vi.fn()
  closeMock = vi.fn().mockResolvedValue(undefined)
  onCloseRequestedMock = vi.fn((handler: NativeCloseHandler) => {
    nativeHandler = handler
    return Promise.resolve(unlisten)
  })
  const win: Record<string, unknown> = {
    minimize: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    close: closeMock,
    startDragging: vi.fn().mockResolvedValue(undefined),
  }
  if (withCloseEvent) win.onCloseRequested = onCloseRequestedMock
  ;(globalThis as { __TAURI__?: unknown }).__TAURI__ = {
    window: { getCurrentWindow: () => win },
  }
  return win
}

/** 渲染并等原生监听注册完成（正常壳）。 */
async function renderGuard() {
  const view = render(<CloseGuard />)
  await waitFor(() => expect(nativeHandler).not.toBeNull())
  return view
}

/** 发起一次自定义按钮关闭（不等待用户决定，返回它的 promise）。 */
function startCustomClose(): Promise<void> {
  let closing!: Promise<void>
  act(() => {
    closing = requestAppClose()
  })
  return closing
}

function activity(count: number, labels: string[] = []) {
  const startedAt = Date.parse('2026-12-17T00:00:00.000Z')
  return http.get('/api/activity', () =>
    HttpResponse.json({
      active: labels.map((label, i) => ({
        id: `task-${i}`,
        kind: i === 0 ? 'check' : 'apply',
        label,
        startedAt,
        ...(i === 0 ? { total: 5, done: 1 } : {}),
      })),
      count,
    }),
  )
}

interface ReportBody {
  level?: string
  event?: string
  message?: string
  detail?: unknown
}

afterEach(async () => {
  delete (globalThis as { __TAURI__?: unknown }).__TAURI__
  // 失败 / 超时路径都会上报客户端日志：先发完再清，避免带进下一个用例
  await flushClientLogs()
  resetClientLog()
  vi.restoreAllMocks()
})

describe('CloseGuard：无活动任务', () => {
  it('不弹确认：POST /shutdown {cancelTasks:false} → 等健康检查停 → 关窗；放行后的第二次事件不拦截', async () => {
    installTauriWindow()
    const calls: string[] = []
    const secondEvent = { preventDefault: vi.fn() }
    closeMock.mockImplementation(async () => {
      calls.push('close')
      // 模拟 Tauri 的 onCloseRequested：win.close() 会再发一次 close-requested。
      // 此刻已经放行，守卫不能再 preventDefault，否则窗口永远关不掉。
      await nativeHandler?.(secondEvent)
    })
    server.use(
      http.get('/api/activity', () => {
        calls.push('activity')
        return HttpResponse.json({ active: [], count: 0 })
      }),
      http.post('/api/shutdown', async ({ request }) => {
        const body = (await request.json()) as { cancelTasks: boolean }
        calls.push(`shutdown:${String(body.cancelTasks)}`)
        return HttpResponse.json({ ok: true }, { status: 202 })
      }),
      http.get('/api/health', () => {
        calls.push('health')
        return HttpResponse.json({ ok: false }, { status: 503 })
      }),
    )

    await renderGuard()
    await act(async () => {
      await requestAppClose()
    })

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls).toEqual(['activity', 'shutdown:false', 'health', 'close'])
    expect(closeMock).toHaveBeenCalledTimes(1)
    expect(secondEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('关停请求失败（HTTP 500）：不假装成功、不再等健康检查，直接放行关窗', async () => {
    installTauriWindow()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const reports: ReportBody[] = []
    let healthCalls = 0
    server.use(
      activity(0),
      http.post('/api/client-log', async ({ request }) => {
        reports.push((await request.json()) as ReportBody)
        return HttpResponse.json({ ok: true })
      }),
      http.post('/api/shutdown', () =>
        HttpResponse.json({ code: 'boom', message: '关不掉了' }, { status: 500 }),
      ),
      http.get('/api/health', () => {
        healthCalls += 1
        return HttpResponse.json({ ok: true, database: 'ok' })
      }),
    )

    await renderGuard()
    await act(async () => {
      await requestAppClose()
    })

    expect(closeMock).toHaveBeenCalledTimes(1)
    expect(healthCalls).toBe(0)
    expect(warn).toHaveBeenCalled()

    // 失败路径留痕：API 层记一条 api.response，关窗流程再记一条 close.shutdown_failed
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flushClientLogs()
    expect(reports.map((report) => report.event)).toEqual(
      expect.arrayContaining(['api.response', 'close.shutdown_failed']),
    )
    expect(reports).toContainEqual(
      expect.objectContaining({
        level: 'error',
        event: 'close.shutdown_failed',
        message: expect.stringContaining('关不掉了'),
      }),
    )
    expect((reports.find((report) => report.event === 'close.shutdown_failed')?.detail as
      | { cancelTasks?: boolean }
      | undefined)?.cancelTasks).toBe(false)
  })
})

describe('CloseGuard：有活动任务', () => {
  it('弹一次确认（标题 / 数量 / 活动）；取消 → 不关、不请求关停', async () => {
    installTauriWindow()
    let shutdownCalls = 0
    server.use(
      activity(2, ['检查更新', '更新']),
      http.post('/api/shutdown', () => {
        shutdownCalls += 1
        return HttpResponse.json({ ok: true }, { status: 202 })
      }),
      http.get('/api/health', () => HttpResponse.json({ ok: false }, { status: 503 })),
    )

    await renderGuard()
    const closing = startCustomClose()

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeTruthy()
    expect(screen.getByText('还有任务在运行')).toBeTruthy()
    expect(screen.getByText(/还有 2 个任务在运行（检查更新、更新）/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '仍要关闭' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy()
    expect(closeMock).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '取消' }))
    })
    await act(async () => {
      await closing
    })

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(shutdownCalls).toBe(0)
    expect(closeMock).not.toHaveBeenCalled()
  })

  it('确认后：按钮转「正在关闭…」，POST /shutdown {cancelTasks:true} → 健康检查仍健康就继续等 → 停了才关窗', async () => {
    installTauriWindow()
    const calls: string[] = []
    let cancelTasks: boolean | null = null
    let healthCalls = 0
    closeMock.mockImplementation(async () => {
      calls.push('close')
    })
    server.use(
      http.get('/api/activity', () => {
        calls.push('activity')
        return HttpResponse.json({
          active: [
            {
              id: 't-apply',
              kind: 'apply',
              label: '更新',
              startedAt: Date.parse('2026-12-17T00:00:00.000Z'),
              total: 3,
              done: 1,
            },
          ],
          count: 1,
        })
      }),
      http.post('/api/shutdown', async ({ request }) => {
        const body = (await request.json()) as { cancelTasks: boolean }
        cancelTasks = body.cancelTasks
        calls.push('shutdown')
        return HttpResponse.json({ ok: true }, { status: 202 })
      }),
      http.get('/api/health', () => {
        healthCalls += 1
        calls.push('health')
        // 第一次还健康（服务端还在取消任务/等收尾），第二次已停：必须等到停才关
        return healthCalls === 1
          ? HttpResponse.json({ ok: true, database: 'ok' })
          : HttpResponse.json({ ok: false }, { status: 503 })
      }),
    )

    await renderGuard()
    const closing = startCustomClose()
    await screen.findByRole('dialog')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '仍要关闭' }))
    })
    // 关停等待期间确认框保持打开并转 loading；取消按钮即使被点也不会取消关停
    const busyButton = screen.getByRole('button', { name: /正在关闭…/ }) as HTMLButtonElement
    expect(busyButton.disabled).toBe(true)
    expect(closeMock).not.toHaveBeenCalled()

    await act(async () => {
      await closing
    })

    expect(cancelTasks).toBe(true)
    expect(healthCalls).toBeGreaterThanOrEqual(2)
    expect(calls).toEqual(['activity', 'shutdown', 'health', 'health', 'close'])
    expect(closeMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('CloseGuard：读不到活动 / 原生关窗 / 重复请求', () => {
  it('活动接口报错（服务已停或老服务）：直接允许关闭，不请求关停、不弹确认', async () => {
    installTauriWindow()
    server.use(
      http.get('/api/activity', () =>
        HttpResponse.json({ code: 'boom', message: '活动读不到' }, { status: 500 }),
      ),
    )

    await renderGuard()
    await act(async () => {
      await requestAppClose()
    })

    expect(closeMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Alt+F4：先 preventDefault，再走同一流程；确认后 cancelTasks:true 并等停再关', async () => {
    installTauriWindow()
    let cancelTasks: boolean | null = null
    let healthCalls = 0
    server.use(
      activity(1, ['自动检查']),
      http.post('/api/shutdown', async ({ request }) => {
        const body = (await request.json()) as { cancelTasks: boolean }
        cancelTasks = body.cancelTasks
        return HttpResponse.json({ ok: true }, { status: 202 })
      }),
      http.get('/api/health', () => {
        healthCalls += 1
        return HttpResponse.json({ ok: false }, { status: 503 })
      }),
    )

    await renderGuard()
    const event = { preventDefault: vi.fn() }
    await act(async () => {
      await nativeHandler?.(event)
    })

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    await screen.findByRole('dialog')
    expect(screen.getByText(/还有 1 个任务在运行（自动检查）/)).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '仍要关闭' }))
    })
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1))
    expect(cancelTasks).toBe(true)
    expect(healthCalls).toBeGreaterThanOrEqual(1)
  })

  it('重复关窗（再点一次关闭 / 边弹窗边按 Alt+F4）：复用同一次决定，不叠弹窗、不重复查活动', async () => {
    installTauriWindow()
    let activityCalls = 0
    server.use(
      http.get('/api/activity', () => {
        activityCalls += 1
        return HttpResponse.json({
          active: [
            {
              id: 't1',
              kind: 'check',
              label: '检查更新',
              startedAt: Date.parse('2026-12-17T00:00:00.000Z'),
            },
          ],
          count: 1,
        })
      }),
      http.post('/api/shutdown', () => HttpResponse.json({ ok: true }, { status: 202 })),
      http.get('/api/health', () => HttpResponse.json({ ok: false }, { status: 503 })),
    )

    await renderGuard()
    const first = startCustomClose()
    await screen.findByRole('dialog')

    // 弹窗还开着时：再点一次关闭
    const second = startCustomClose()
    // 又按了一次 Alt+F4：先拦下，但同一次确认还在，不能再弹一个
    const event = { preventDefault: vi.fn() }
    await act(async () => {
      await nativeHandler?.(event)
    })

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(activityCalls).toBe(1)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '取消' }))
    })
    await act(async () => {
      await Promise.all([first, second])
    })
    expect(closeMock).not.toHaveBeenCalled()
  })

  it('旧壳没有 onCloseRequested：不崩；自绘关闭按钮仍走优雅关闭', async () => {
    installTauriWindow({ withCloseEvent: false })
    const calls: string[] = []
    closeMock.mockImplementation(async () => {
      calls.push('close')
    })
    server.use(
      http.get('/api/activity', () => {
        calls.push('activity')
        return HttpResponse.json({ active: [], count: 0 })
      }),
      http.post('/api/shutdown', () => {
        calls.push('shutdown')
        return HttpResponse.json({ ok: true }, { status: 202 })
      }),
      http.get('/api/health', () => {
        calls.push('health')
        return HttpResponse.json({ ok: false }, { status: 503 })
      }),
    )

    render(<CloseGuard />)
    await act(async () => {
      await requestAppClose()
    })

    expect(calls).toEqual(['activity', 'shutdown', 'health', 'close'])
  })

  it('卸载：反注册守卫（不再拦截）并取消原生监听', async () => {
    installTauriWindow()
    const { unmount } = await renderGuard()

    unmount()
    await waitFor(() => expect(unlisten).toHaveBeenCalledTimes(1))

    // 守卫已摘：没有 guard 时直接关窗，不再查活动
    await act(async () => {
      await requestAppClose()
    })
    expect(closeMock).toHaveBeenCalledTimes(1)
  })
})

describe('waitForServiceStop', () => {
  it('健康检查一直 200：到上限返回 timeout（调用方照常放行，不困住用户）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const reports: ReportBody[] = []
    server.use(
      http.post('/api/client-log', async ({ request }) => {
        reports.push((await request.json()) as ReportBody)
        return HttpResponse.json({ ok: true })
      }),
    )
    let calls = 0
    server.use(
      http.get('/api/health', () => {
        calls += 1
        return HttpResponse.json({ ok: true, database: 'ok' })
      }),
    )

    const result = await waitForServiceStop({ timeoutMs: 60, pollIntervalMs: 10, settleMs: 0 })

    expect(result).toBe('timeout')
    expect(calls).toBeGreaterThan(0)

    // 超时也放行，但不能静默：控制台与客户端日志各留一条，方便诊断「为什么窗口关得慢」
    expect(warn).toHaveBeenCalled()
    await flushClientLogs()
    expect(reports).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        event: 'close.wait_timeout',
        detail: { timeoutMs: 60 },
      }),
    )
  })

  it('健康检查失败：等收尾宽限后返回 stopped', async () => {
    server.use(
      http.get('/api/health', () => HttpResponse.json({ ok: false }, { status: 503 })),
    )

    await expect(
      waitForServiceStop({ timeoutMs: 2000, pollIntervalMs: 10, settleMs: 0 }),
    ).resolves.toBe('stopped')
  })
})

describe('AppShell 接线', () => {
  it('标题栏关闭按钮 → 同一套守卫：有活动任务时弹一次确认，取消不关、不请求关停', async () => {
    installTauriWindow()
    let shutdownCalls = 0
    server.use(
      activity(1, ['更新']),
      http.post('/api/shutdown', () => {
        shutdownCalls += 1
        return HttpResponse.json({ ok: true }, { status: 202 })
      }),
      http.get('/api/health', () => HttpResponse.json({ ok: false }, { status: 503 })),
    )

    render(
      <MemoryRouter>
        <AppShell>
          <div>页面内容</div>
        </AppShell>
      </MemoryRouter>,
    )
    await waitFor(() => expect(nativeHandler).not.toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await screen.findByRole('dialog')
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(closeMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(shutdownCalls).toBe(0)
    expect(closeMock).not.toHaveBeenCalled()
  })
})
