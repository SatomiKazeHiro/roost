import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { ApiError, api, waitForApiReady } from './api'
import { flushClientLogs, resetClientLog } from './clientLog'

/**
 * `api.request` 的失败上报规则。
 *
 * 这一层最怕两件事：
 * 1. 上报把原来的 `ApiError` 路径改了 / 吞了——界面就会从「显示服务端原因」变成
 *    静默失败，或者错误提示变成 `clientLog` 自己的错误；
 * 2. 什么都上报——4xx 是用户输入 / 业务拒绝，服务端已经记过，再报一遍只会重复；
 *    而 `/client-log` 自己失败再上报就会递归。
 *
 * 所以这里逐条钉住：网络异常 → `api.network`；坏响应 / 5xx → `api.response`；
 * 4xx 与成功请求不报；`/client-log` 自身不递归。
 */

interface ReportBody {
  level?: string
  event?: string
  message?: string
  detail?: unknown
}

let reports: ReportBody[] = []

/**
 * 等上报落地再断言。`api.ts` 对 `clientLog` 是动态 import（避免静态环）：常规情况下
 * 模块加载时就预热好了、上报是同步入队；这里多等一个宏任务，保证「预热还没完成」的
 * 极早期路径也被覆盖到时不会偶发漏断言。
 */
async function flushReported(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushClientLogs()
}

beforeEach(() => {
  reports = []
  resetClientLog()
  server.use(
    http.post('/api/client-log', async ({ request }) => {
      reports.push((await request.json()) as ReportBody)
      return HttpResponse.json({ ok: true })
    }),
  )
})

afterEach(() => {
  resetClientLog()
})

describe('waitForApiReady', () => {
  it('后端未就绪时轮询 /health，就绪后返回 true（启动竞态不产生 api.network 上报）', async () => {
    let calls = 0
    server.use(
      http.get('/api/health', () => {
        calls += 1
        return calls < 3 ? HttpResponse.error() : HttpResponse.json({ ok: true, database: 'ok' })
      }),
    )
    const ok = await waitForApiReady({ timeoutMs: 1_000, intervalMs: 15 })
    expect(ok).toBe(true)
    expect(calls).toBe(3)
    await flushReported()
    expect(reports).toHaveLength(0)
  })

  it('超时返回 false，不无限阻塞（调用方仍会挂载界面）', async () => {
    server.use(http.get('/api/health', () => HttpResponse.error()))
    const ok = await waitForApiReady({ timeoutMs: 60, intervalMs: 15 })
    expect(ok).toBe(false)
    await flushReported()
    expect(reports).toHaveLength(0)
  })
})

describe('api.request 的失败上报', () => {
  it('网络异常：仍然抛原来的 ApiError；上报 api.network（method/path）', async () => {
    server.use(http.get('/api/projects', () => HttpResponse.error()))

    const error = await api.get('/projects').catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      status: 0,
      code: 'network',
      message: '连不上后端，确认 apps/server 还在跑',
    })

    await flushReported()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      level: 'error',
      event: 'api.network',
      message: '连不上后端，确认 apps/server 还在跑',
    })
    expect(reports[0]?.detail).toEqual({ method: 'GET', path: '/projects' })
  })

  it('HTTP 5xx：仍然抛 ApiError；上报 api.response（method/path/status/code）', async () => {
    server.use(
      http.post('/api/data/diagnostics', () =>
        HttpResponse.json(
          { code: 'diagnostics_failed', message: '写不进诊断包：磁盘满了' },
          { status: 500 },
        ),
      ),
    )

    const error = await api.post('/data/diagnostics', { note: '现象' }).catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      status: 500,
      code: 'diagnostics_failed',
      message: '写不进诊断包：磁盘满了',
    })

    await flushReported()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      level: 'error',
      event: 'api.response',
      message: '写不进诊断包：磁盘满了',
    })
    expect(reports[0]?.detail).toEqual({
      method: 'POST',
      path: '/data/diagnostics',
      status: 500,
      code: 'diagnostics_failed',
    })
  })

  it('坏响应（非 JSON，哪怕 HTTP 200）：仍然抛 bad_response；上报 api.response', async () => {
    server.use(
      http.get('/api/projects', () =>
        HttpResponse.text('<html><body>vite 正在重启</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    )

    const error = await api.get('/projects').catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 200, code: 'bad_response' })
    expect((error as ApiError).message).toContain('后端返回的不是 JSON（HTTP 200）')

    await flushReported()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ level: 'error', event: 'api.response' })
    expect(reports[0]?.detail).toEqual({
      method: 'GET',
      path: '/projects',
      status: 200,
      code: 'bad_response',
    })
  })

  it('4xx 用户错误不上报（服务端已记），ApiError 原样抛出', async () => {
    server.use(
      http.get('/api/projects', () =>
        HttpResponse.json(
          { code: 'validation_failed', message: '参数有误' },
          { status: 422 },
        ),
      ),
    )

    await expect(api.get('/projects')).rejects.toMatchObject({
      status: 422,
      code: 'validation_failed',
      message: '参数有误',
    })

    await flushReported()
    expect(reports).toHaveLength(0)
  })

  it('成功请求不上报', async () => {
    server.use(http.get('/api/projects', () => HttpResponse.json({ projects: [] })))

    await expect(api.get('/projects')).resolves.toEqual({ projects: [] })

    await flushReported()
    expect(reports).toHaveLength(0)
  })

  it('/client-log 自身失败不递归上报（显式调 api 走这条路也不报）', async () => {
    let hits = 0
    server.use(
      http.post('/api/client-log', () => {
        hits += 1
        return HttpResponse.json(
          { code: 'internal', message: '上报接口也坏了' },
          { status: 500 },
        )
      }),
    )

    await expect(api.post('/client-log', { event: 'x', message: 'y' })).rejects.toMatchObject({
      status: 500,
      code: 'internal',
    })

    await flushReported()
    // 只有测试自己发的那一条；若递归上报，这里会是 2+
    expect(hits).toBe(1)
    expect(reports).toHaveLength(0)
  })
})
