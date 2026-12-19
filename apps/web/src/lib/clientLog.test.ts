import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CLIENT_LOG_BATCH_DELAY_MS,
  CLIENT_LOG_BATCH_SIZE,
  CLIENT_LOG_DEDUPE_MS,
  CLIENT_LOG_RATE_LIMIT,
  CLIENT_LOG_RATE_WINDOW_MS,
  clientLog,
  flushClientLogs,
  getClientLogStats,
  installGlobalErrorLogging,
  resetClientLog,
  type ClientLogPayload,
} from './clientLog'

/**
 * 浏览器端排障日志上报的规则。
 *
 * 这里钉的都是「上报出问题时不能反过来咬业务」的边界：
 * 1. 短延迟合并（1 秒 / 满 10 条），请求带 keepalive，卸载时同步发起；
 * 2. 同一 event+message 5 秒内去重；
 * 3. 每分钟最多 100 条，超出丢弃并计数；
 * 4. 发送失败静默、不抛、不重试；
 * 5. detail 序列化失败降级成字符串，凭据脱敏；
 * 6. 全局 error / unhandledrejection 与 pagehide / visibilitychange 接线。
 *
 * 这里用 fetch spy 而不是 MSW：这些用例要断言「请求发了几次、载荷长什么样」，
 * 而客户端上报本身是裸 fetch；MSW 的默认兜底在 server.ts 里，供其它测试文件使用。
 */

interface FetchCall {
  url: string
  init: RequestInit | undefined
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

/** 装一个可控 fetch；默认 200 `{ok:true}`，测试可按需 mockRejected / mockResolved 一次性。 */
function installFetchSpy() {
  const calls: FetchCall[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: urlOf(input), init })
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as unknown as typeof fetch)
  return { calls, fetchMock }
}

function bodiesOf(calls: FetchCall[]): ClientLogPayload[] {
  return calls.map((call) => JSON.parse(String(call.init?.body)) as ClientLogPayload)
}

/**
 * 派发一次 `window` 的 error 事件。
 *
 * 用普通 Event 挂上 message / error 属性，而不是 `new ErrorEvent(...)`：jsdom 会把
 * 真实的 ErrorEvent 当成未捕获异常报给测试运行器（即使监听器存在），于是测试本身
 * 会因为「制造了一个错误」而失败。监听器读的属性与真实事件一致，测的是同一段代码。
 */
function dispatchWindowError(message: string, error?: unknown): void {
  const event = new Event('error')
  Object.defineProperty(event, 'message', { value: message })
  if (error !== undefined) Object.defineProperty(event, 'error', { value: error })
  window.dispatchEvent(event)
}

let uninstallGlobal: (() => void) | null = null

beforeEach(() => {
  vi.useFakeTimers()
  resetClientLog()
})

afterEach(() => {
  uninstallGlobal?.()
  uninstallGlobal = null
  resetClientLog()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('批量发送', () => {
  it('1 秒内的错误合成一批发：到点前不发，到点后逐条 POST（带 keepalive 与 JSON 头）', async () => {
    const { calls } = installFetchSpy()

    clientLog('error', 'api.network', '连不上')
    clientLog('warn', 'close.wait_timeout', '等待服务停止超时')
    clientLog('info', 'test.info', '一条信息')

    // 还在延迟窗口里：一条请求都不该发
    expect(calls).toHaveLength(0)
    expect(getClientLogStats().queued).toBe(3)

    await vi.advanceTimersByTimeAsync(CLIENT_LOG_BATCH_DELAY_MS)
    await flushClientLogs()

    expect(calls).toHaveLength(3)
    expect(bodiesOf(calls).map((body) => body.event)).toEqual([
      'api.network',
      'close.wait_timeout',
      'test.info',
    ])
    expect(bodiesOf(calls)[0]).toMatchObject({
      level: 'error',
      event: 'api.network',
      message: '连不上',
      at: expect.any(String),
    })
    // 地址仍走 apiUrl 收口；请求保留 keepalive，页面卸载后也能送达
    expect(calls[0]?.url).toBe('/api/client-log')
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
    })
    expect(getClientLogStats()).toMatchObject({ queued: 0, sent: 3, failed: 0 })
  })

  it('队列满 10 条立刻发，不等延迟到点', async () => {
    const { calls } = installFetchSpy()

    for (let i = 0; i < CLIENT_LOG_BATCH_SIZE - 1; i += 1) {
      clientLog('error', 'test.batch', `错误 ${i}`)
    }
    expect(calls).toHaveLength(0)
    expect(getClientLogStats().queued).toBe(CLIENT_LOG_BATCH_SIZE - 1)

    clientLog('error', 'test.batch', `错误 ${CLIENT_LOG_BATCH_SIZE - 1}`)
    // 满 10 条同步触发 flush：队列立刻清空、这一批的 fetch 已经发出去
    expect(getClientLogStats().queued).toBe(0)
    expect(calls).toHaveLength(CLIENT_LOG_BATCH_SIZE)

    await flushClientLogs()
    expect(getClientLogStats()).toMatchObject({ sent: CLIENT_LOG_BATCH_SIZE, failed: 0 })

    // 原来的 1 秒定时器被取消，不会再把同一批发第二遍
    await vi.advanceTimersByTimeAsync(CLIENT_LOG_BATCH_DELAY_MS * 2)
    expect(calls).toHaveLength(CLIENT_LOG_BATCH_SIZE)
  })

  it('重置会清空队列与计数，并取消待发的定时器', async () => {
    const { calls } = installFetchSpy()

    clientLog('error', 'test.reset', '还没发')
    expect(getClientLogStats().queued).toBe(1)

    resetClientLog()
    expect(getClientLogStats()).toEqual({
      queued: 0,
      sent: 0,
      failed: 0,
      droppedByRate: 0,
      droppedByDedupe: 0,
      droppedInvalid: 0,
    })

    await vi.advanceTimersByTimeAsync(CLIENT_LOG_BATCH_DELAY_MS * 2)
    expect(calls).toHaveLength(0)
  })
})

describe('去重与限流', () => {
  it('同一 event+message 5 秒内只报一次；不同 message 或过了窗口仍会报', async () => {
    const { calls } = installFetchSpy()

    clientLog('error', 'api.network', '连不上')
    clientLog('error', 'api.network', '连不上')
    clientLog('error', 'api.network', '连不上')
    // 同一个 event 但消息不同：不是重复
    clientLog('error', 'api.network', '另一个错')

    expect(getClientLogStats()).toMatchObject({ queued: 2, droppedByDedupe: 2 })
    await flushClientLogs()
    expect(bodiesOf(calls).map((body) => body.message)).toEqual(['连不上', '另一个错'])

    // 第一次接受发生在 t=0：4.999 秒后仍算窗口内
    await vi.advanceTimersByTimeAsync(CLIENT_LOG_DEDUPE_MS - 1)
    clientLog('error', 'api.network', '连不上')
    expect(getClientLogStats().droppedByDedupe).toBe(3)

    // 正好满 5 秒：放行
    await vi.advanceTimersByTimeAsync(1)
    clientLog('error', 'api.network', '连不上')
    expect(getClientLogStats().queued).toBe(1)
    await flushClientLogs()
    expect(calls).toHaveLength(3)
  })

  it('每分钟最多 100 条：超出丢弃并计数，窗口滑过后恢复', async () => {
    const { calls } = installFetchSpy()

    const overflow = 5
    for (let i = 0; i < CLIENT_LOG_RATE_LIMIT + overflow; i += 1) {
      clientLog('error', 'test.rate', `错误 ${i}`)
    }

    expect(getClientLogStats().droppedByRate).toBe(overflow)
    await flushClientLogs()
    expect(calls).toHaveLength(CLIENT_LOG_RATE_LIMIT)
    expect(getClientLogStats()).toMatchObject({
      queued: 0,
      sent: CLIENT_LOG_RATE_LIMIT,
      failed: 0,
      droppedByRate: overflow,
    })

    // 窗口过去：新的一条正常入队
    await vi.advanceTimersByTimeAsync(CLIENT_LOG_RATE_WINDOW_MS)
    clientLog('error', 'test.rate', '窗口之后')
    expect(getClientLogStats()).toMatchObject({ queued: 1, droppedByRate: overflow })
    await flushClientLogs()
    expect(calls).toHaveLength(CLIENT_LOG_RATE_LIMIT + 1)
  })

  it('event 为空 / 超长：非法丢弃、超长截断到服务端上限', async () => {
    const { calls } = installFetchSpy()

    clientLog('error', '', '没有事件名')
    expect(getClientLogStats()).toMatchObject({ droppedInvalid: 1, queued: 0 })

    clientLog('error', 'e'.repeat(120), 'x'.repeat(3000))
    await flushClientLogs()

    const body = bodiesOf(calls)[0]
    expect(body).toBeDefined()
    expect(body?.event.length).toBeLessThanOrEqual(80)
    expect(body?.message.length).toBeLessThanOrEqual(2000)
    expect(body?.event.startsWith('e')).toBe(true)
  })
})

describe('失败静默', () => {
  it('网络失败与非 2xx 都只计数、不抛、不重试；之后仍能上报', async () => {
    const { calls, fetchMock } = installFetchSpy()

    fetchMock.mockImplementationOnce(async (input, init) => {
      calls.push({ url: urlOf(input), init })
      throw new Error('offline')
    })
    clientLog('error', 'test.fail', '第一次失败')
    await expect(flushClientLogs()).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getClientLogStats()).toMatchObject({ sent: 0, failed: 1, queued: 0 })

    fetchMock.mockImplementationOnce(async (input, init) => {
      calls.push({ url: urlOf(input), init })
      return new Response('nope', { status: 500 })
    })
    clientLog('error', 'test.fail', '第二次 500')
    await expect(flushClientLogs()).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getClientLogStats()).toMatchObject({ sent: 0, failed: 2, queued: 0 })

    clientLog('error', 'test.fail', '第三次成功')
    await flushClientLogs()
    expect(calls).toHaveLength(3)
    expect(getClientLogStats()).toMatchObject({ sent: 1, failed: 2 })
  })

  it('clientLog 自身永不抛：即便 detail 序列化路径炸了也能继续', async () => {
    const { calls } = installFetchSpy()

    const evil = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('ownKeys 炸了')
        },
      },
    )

    expect(() => clientLog('error', 'test.evil', 'detail 读不了', evil)).not.toThrow()
    await expect(flushClientLogs()).resolves.toBeUndefined()

    const body = bodiesOf(calls)[0]
    expect(calls).toHaveLength(1)
    // 整段 detail 退化成字符串，载荷仍可 JSON.stringify
    expect(typeof body?.detail).toBe('string')
    expect(body?.detail).toBe('[object Object]')
  })
})

describe('detail 序列化与脱敏', () => {
  it('循环引用、BigInt、Error、Date 都会变成可序列化的安全结构', async () => {
    const { calls } = installFetchSpy()

    const circular: Record<string, unknown> = { name: '节点' }
    circular['self'] = circular
    const withGetter = {
      ok: 1,
      get bad(): string {
        throw new Error('getter 炸了')
      },
    }

    clientLog('error', 'test.detail', '详情', {
      circular,
      big: 10n,
      error: new Error('底层炸了'),
      when: new Date('2026-12-19T00:00:00.000Z'),
      list: [1, 2],
      withGetter,
    })
    await flushClientLogs()

    const detail = bodiesOf(calls)[0]?.detail as Record<string, unknown>
    expect(detail).toMatchObject({
      circular: { name: '节点', self: '[循环引用]' },
      big: '10',
      error: { name: 'Error', message: '底层炸了' },
      when: '2026-12-19T00:00:00.000Z',
      list: [1, 2],
      withGetter: { ok: 1, bad: '[读取失败]' },
    })
    // Error 的栈保留（排查时最有用的一行）
    expect(String((detail['error'] as { stack?: unknown }).stack)).toContain('底层炸了')
  })

  it('消息、URL、detail 里的凭据会被脱敏', async () => {
    const { calls } = installFetchSpy()

    clientLog(
      'error',
      'api.network',
      '连不上 https://alice:s3cret@example.com/api?token=tok123&x=1 Bearer abc.def.ghi',
      {
        password: 'p@ss',
        nested: { accessToken: 'at-1', safe: '保留' },
        headers: { Authorization: 'Bearer zzz.yyy' },
        url: 'https://bob:pw@host.local/path?api_key=key123&ok=1',
      },
    )
    await flushClientLogs()

    const body = bodiesOf(calls)[0]
    expect(body?.message).not.toContain('s3cret')
    expect(body?.message).not.toContain('tok123')
    expect(body?.message).not.toContain('abc.def.ghi')
    expect(body?.message).toContain('https://***@example.com')
    expect(body?.message).toContain('token=***')
    expect(body?.message).toContain('Bearer ***')

    const detail = body?.detail as Record<string, unknown>
    expect(detail['password']).toBe('[已脱敏]')
    expect(detail['headers']).toEqual({ Authorization: '[已脱敏]' })
    expect(detail['nested']).toEqual({ accessToken: '[已脱敏]', safe: '保留' })
    expect(detail['url']).toBe('https://***@host.local/path?api_key=***&ok=1')
  })
})

describe('全局错误与页面生命周期', () => {
  it('window.error 与 unhandledrejection 都上报事件名、消息和 stack；重复安装幂等', async () => {
    const { calls } = installFetchSpy()
    uninstallGlobal = installGlobalErrorLogging()
    // 幂等：第二次安装不挂第二套监听，返回同一个卸载函数
    expect(installGlobalErrorLogging()).toBe(uninstallGlobal)

    dispatchWindowError('Uncaught Error: 脚本炸了', new Error('脚本炸了'))
    const rejection = new Event('unhandledrejection')
    Object.defineProperty(rejection, 'reason', { value: new Error('Promise 炸了') })
    window.dispatchEvent(rejection)

    // 若挂了两次监听，同一事件会被入队两遍、第二遍进 dedupe
    expect(getClientLogStats()).toMatchObject({ queued: 2, droppedByDedupe: 0 })

    await flushClientLogs()
    const bodies = bodiesOf(calls)
    expect(bodies.map((body) => body.event)).toEqual(['window.error', 'window.unhandledrejection'])
    expect(bodies[0]).toMatchObject({ level: 'error', message: '脚本炸了' })
    expect(bodies[1]).toMatchObject({ level: 'error', message: 'Promise 炸了' })
    expect((bodies[0]?.detail as { stack?: unknown }).stack).toEqual(expect.any(String))
    expect((bodies[1]?.detail as { stack?: unknown }).stack).toEqual(expect.any(String))
  })

  it('卸载后不再监听全局错误', async () => {
    const { calls } = installFetchSpy()
    const uninstall = installGlobalErrorLogging()
    uninstall()

    // 不带 error 对象：卸载后没有监听器，vitest 的 jsdom 环境会把「带 error 的 error 事件」
    // 当成未捕获异常报出来；这里只要证明卸载后不会再入队即可
    dispatchWindowError('不该上报')
    await flushClientLogs()

    expect(calls).toHaveLength(0)
    expect(getClientLogStats().queued).toBe(0)
  })

  it('pagehide / visibilitychange(hidden) 立刻把队列发出去，不等 1 秒延迟', async () => {
    const { calls } = installFetchSpy()
    uninstallGlobal = installGlobalErrorLogging()

    clientLog('error', 'test.pagehide', '页面要走了')
    expect(calls).toHaveLength(0)

    // 页面卸载：请求必须在事件回调里同步发起（keepalive 才能可靠送达），不能等定时器
    window.dispatchEvent(new Event('pagehide'))
    expect(calls).toHaveLength(1)
    await flushClientLogs()

    // 切到后台：visibilityState 变成 hidden 时同样立刻 flush
    const original = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      clientLog('error', 'test.visibility', '页面隐藏了')
      expect(calls).toHaveLength(1)
      document.dispatchEvent(new Event('visibilitychange'))
      expect(calls).toHaveLength(2)
      await flushClientLogs()
    } finally {
      if (original) Object.defineProperty(document, 'visibilityState', original)
      else delete (document as unknown as Record<string, unknown>)['visibilityState']
    }
  })
})
