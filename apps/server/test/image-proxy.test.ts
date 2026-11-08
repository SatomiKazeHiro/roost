import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { validateImageUrl, isAllowedImageHost, ImageProxyError } from '../src/lib/image-proxy.ts'

vi.setConfig({ testTimeout: 30_000 })

/**
 * README 图片代理的闸门。
 *
 * 这个端点一旦失守就是个开放 SSRF 中继（本机服务替任何人打任何 URL），
 * 所以每一道闸都要有用例钉着：总开关、主机白名单、重定向每一跳重验、
 * https only、MIME / 大小、缓存命中不再走网络。
 */

let db: DB
let cacheDir: string
let app: ReturnType<typeof buildApp>['app']

/** 记录调用并回放编排好的响应。值一律用工厂：Response 的 body 只能消费一次。 */
let fetchLog: string[]
let fetchScript: Map<string, () => Response | Promise<Response>>

function mockFetch(url: string | URL): Promise<Response> {
  fetchLog.push(String(url))
  const make = fetchScript.get(String(url))
  const made = make ? make() : new Response('not found', { status: 404 })
  return Promise.resolve(made)
}

const GOOD = 'https://img.shields.io/badge/ci-passing-green'
const png = () =>
  new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })

beforeAll(() => {
  cacheDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-imgcache-')))
  db = openDatabase(':memory:')
  app = buildApp({
    db,
    logger: false,
    imageFetch: mockFetch as typeof fetch,
    imageCacheDir: cacheDir,
  }).app
  fetchLog = []
  fetchScript = new Map([[GOOD, png]])
})

afterAll(() => {
  db.close()
  fs.rmSync(cacheDir, { recursive: true, force: true })
})

async function enableImages() {
  await app.inject({
    method: 'PATCH',
    url: '/api/settings',
    payload: { readmeImages: true },
  })
}

function getImg(u: string) {
  return app.inject({ method: 'GET', url: `/api/img?u=${encodeURIComponent(u)}` })
}

describe('白名单（纯函数穷举）', () => {
  it.each([
    'img.shields.io',
    'shields.io',
    'github.com',
    'raw.githubusercontent.com',
    'camo.githubusercontent.com',
    'user-images.githubusercontent.com',
  ])('放行 %s', (host) => {
    expect(isAllowedImageHost(host)).toBe(true)
  })

  it.each(['evil.com', 'shields.io.evil.com', 'notgithub.com', 'github.com.evil.com', ''])(
    '拦下 %s',
    (host) => {
      expect(isAllowedImageHost(host)).toBe(false)
    },
  )

  it('http 与非 URL 在 validateImageUrl 这层就拒绝', () => {
    expect(() => validateImageUrl('http://img.shields.io/a.png')).toThrow(ImageProxyError)
    expect(() => validateImageUrl('not a url')).toThrow(ImageProxyError)
    expect(validateImageUrl(GOOD).toString()).toBe(GOOD)
  })
})

describe('GET /api/img', () => {
  it('总开关关着：404，且网络层一次都不该被调', async () => {
    const before = fetchLog.length
    const res = await getImg(GOOD)
    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('image_proxy_off')
    expect(fetchLog.length).toBe(before)
  })

  it('开关开 + 白名单内：回图片字节与 Content-Type', async () => {
    await enableImages()
    const res = await getImg(GOOD)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('image/png')
    expect(res.rawPayload.length).toBeGreaterThan(0)
    expect(fetchLog).toContain(GOOD)
  })

  it('白名单外的主机：404，不发请求', async () => {
    const before = fetchLog.length
    const res = await getImg('https://evil.com/track.png')
    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('host_not_allowed')
    expect(fetchLog.length).toBe(before)
  })

  it('302 跟到白名单外：拦（重定向每一跳都要重验）', async () => {
    const hop = 'https://img.shields.io/redirect'
    const evil = 'https://evil.com/track.png'
    fetchScript.set(hop, () => new Response(null, { status: 302, headers: { location: evil } }))
    const before = fetchLog.length
    const res = await getImg(hop)
    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('host_not_allowed')
    // 只发了第一跳，evil.com 那一跳不该发生
    expect(fetchLog.length).toBe(before + 1)
  })

  it('302 跟到白名单内：正常取回', async () => {
    const hop = 'https://img.shields.io/redirect-ok'
    fetchScript.set(hop, () => new Response(null, { status: 302, headers: { location: GOOD } }))
    const res = await getImg(hop)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('image/png')
  })

  it('Content-Type 不是图片：415', async () => {
    const u = 'https://img.shields.io/html'
    fetchScript.set(
      u,
      () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    )
    const res = await getImg(u)
    expect(res.statusCode).toBe(415)
  })

  it('content-length 超上限：413（不等读完就拒）', async () => {
    const u = 'https://img.shields.io/huge'
    fetchScript.set(
      u,
      () =>
        new Response(Buffer.alloc(1024), {
          headers: { 'content-type': 'image/png', 'content-length': String(3 * 1024 * 1024) },
        }),
    )
    const res = await getImg(u)
    expect(res.statusCode).toBe(413)
  })

  it('同一个 URL 并发打进来：合成一次上游请求，两个都 200（tmp 改名不互抢）', async () => {
    const u = 'https://img.shields.io/concurrent-once'
    let releases: (() => void) | null = null
    const gate = new Promise<void>((r) => {
      releases = r
    })
    fetchScript.set(u, async () => {
      await gate
      return png()
    })
    const first = getImg(u)
    const second = getImg(u)
    releases!()
    const [a, b] = await Promise.all([first, second])
    expect(a.statusCode).toBe(200)
    expect(b.statusCode).toBe(200)
    expect(fetchLog.filter((x) => x === u)).toHaveLength(1)
  })

  it('第二次请求同一个 URL：走缓存，网络层只被调一次', async () => {
    // 这个用例要钉「恰好一次网络」，URL 必须只用在这里（别的用例已经缓存过 GOOD）
    const u = 'https://img.shields.io/cache-once'
    fetchLog.length = 0
    fetchScript.set(u, png)
    const first = await getImg(u)
    expect(first.statusCode).toBe(200)
    const second = await getImg(u)
    expect(second.statusCode).toBe(200)
    expect(second.rawPayload).toEqual(first.rawPayload)
    expect(fetchLog.filter((x) => x === u)).toHaveLength(1)
  })
})

/**
 * 用户附加白名单：设置里的 `imageHosts` 在**内置清单之上**加放行项。
 * 「只加不减」是刻意的——内置那份是安全骨架，用户配置扩它、不拆它。
 * （这个 describe 放在最后：它会打开总开关并改设置，「总开关关着」那条
 *   用例要靠**先跑**才能保证开关还是关的。）
 */
describe('用户附加白名单（设置 imageHosts）', () => {
  const EXTRA = 'https://img.foo.dev/badge.svg'

  it('纯函数：附加清单只加不减，内置不受影响', () => {
    expect(isAllowedImageHost('img.foo.dev', ['foo.dev'])).toBe(true)
    expect(isAllowedImageHost('img.foo.dev')).toBe(false)
    expect(isAllowedImageHost('img.shields.io', [])).toBe(true)
    expect(validateImageUrl(EXTRA, ['foo.dev']).hostname).toBe('img.foo.dev')
    expect(() => validateImageUrl(EXTRA)).toThrow(ImageProxyError)
  })

  it('设置里加了主机：代理放行；没加的照旧 404 且不发请求', async () => {
    await enableImages()
    fetchScript.set(EXTRA, png)

    // 加进设置之前：不放行
    const before = fetchLog.length
    expect((await getImg(EXTRA)).json().code).toBe('host_not_allowed')
    expect(fetchLog.length).toBe(before)

    await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { imageHosts: ['foo.dev'] },
    })

    const res = await getImg(EXTRA)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('image/png')
  })

  it('写设置时校验格式：带协议 / 路径的条目被 422 拒掉', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { imageHosts: ['https://a.com/x.png'] },
    })
    expect(res.statusCode).toBe(422)
  })
})
