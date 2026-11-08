import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * README 图片代理：前端把网络图改写到 `/api/img?u=…`，这里去取、校验、缓存。
 *
 * ## 为什么需要这一层（而不是让 webview 直接加载图片）
 *
 * 这份软件的定位是「打开一个仓库不向外部发任何请求」（`docs/软件定位.md`）。
 * README 里嵌的图是不受信内容：几十个徽章/跟踪像素，一点开就替第三方把
 * 「这个 IP 在看仓库 X」递出去。所以默认不渲染网络图；**用户显式打开**
 * `readmeImages` 之后，请求也从这里走，而不是从 webview 直接走——
 * 这一层买到的东西要说诚实：
 *
 * - **不匿名**：目标主机照样看到本机 IP。买到的是别的——
 * - 无 Cookie、无 Referer、无浏览器指纹（服务端裸 fetch）；
 * - **主机白名单**：只看得到主流代码托管 / 徽章服务，清单之外照旧是占位；
 * - 统一限大小 / 限时 / 限 MIME，302 每一跳都重新过白名单（防跳出）；
 * - 落盘缓存：同一个徽章第二次看零联网，LRU 有上限。
 *
 * ## 为什么缓存是必要的而不是锦上添花
 *
 * 列表里十几个仓库的 README 往往带同一批徽章（CI / version / license）。
 * 不缓存 = 每次点开都重新打一遍 shields.io，慢且无谓；缓存让「开过一次的图」
 * 彻底离线可用。
 */

/** 单图与缓存盘的上限。徽章都是 KB 级，2MB / 256MB 对「图」这个用途很宽了。 */
export const IMAGE_PROXY_LIMITS = {
  timeoutMs: 5_000,
  maxBytes: 2 * 1024 * 1024,
  cacheCapBytes: 256 * 1024 * 1024,
  maxRedirects: 3,
} as const

/**
 * 放行清单：**基础域名**，子域按 `.基础域` 后缀匹配（`img.shields.io` 命中
 * `shields.io`）。清单之外一律不放行——这是「安全看图」的骨架：
 * 看得到白名单，而不是看得到一切。加新域之前想清楚它在 README 生态里的角色。
 *
 * 这是**内置**那份；用户还可以在设置里加附加主机（`Settings.imageHosts`），
 * 由调用方通过 `extraHosts` 并进来——骨架不许拆，只允许往上加。
 */
const ALLOWED_BASE_HOSTS = [
  'github.com',
  'githubusercontent.com',
  'github.io',
  'shields.io',
  'badgen.net',
  'badge.fury.io',
  'travis-ci.com',
  'travis-ci.org',
  'app.travis-ci.com',
  'codecov.io',
  'coveralls.io',
  'codeclimate.com',
  'sonarcloud.io',
  'fossa.com',
  'snyk.io',
  'dependabot.com',
]

/** SVG 在 `<img>` 上下文不执行脚本、不加载外部资源，是安全的；徽章大多是 SVG。 */
const ALLOWED_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
])

/** 测试注入用：换掉真实网络那一层（与 core 的 `FetchExecutor` 同一思路）。 */
export type ImageFetch = typeof fetch

export function isAllowedImageHost(hostname: string, extraHosts: string[] = []): boolean {
  const host = hostname.toLowerCase()
  const allowed = [...ALLOWED_BASE_HOSTS, ...extraHosts]
  return allowed.some((base) => host === base || host.endsWith(`.${base.toLowerCase()}`))
}

/**
 * 校验一个待代理的 URL。返回规范化后的 https URL，或抛 `ImageProxyError`。
 * 单独成纯函数：白名单 / 协议这两道闸要能被穷举测试钉住。
 * `extraHosts` 是设置里的用户附加清单（同样按基础域名匹配）。
 */
export function validateImageUrl(raw: string, extraHosts: string[] = []): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ImageProxyError(400, 'bad_url', '不是合法的 URL')
  }
  // 只代理 https：http 的图在如今的主流图床几乎不存在，放行它换来的
  // 只是明文流量与降级攻击面。
  if (url.protocol !== 'https:') {
    throw new ImageProxyError(400, 'bad_scheme', '只代理 https 的图片')
  }
  if (!isAllowedImageHost(url.hostname, extraHosts)) {
    throw new ImageProxyError(404, 'host_not_allowed', `主机不在图片白名单里：${url.hostname}`)
  }
  return url
}

export class ImageProxyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ImageProxyError'
  }
}

export interface ProxiedImage {
  /** 最终（重定向后）的 URL——缓存键按它算 */
  url: string
  contentType: string
  bytes: Buffer
}

/**
 * 取一张图：重定向手动跟（每一跳重新过 `validateImageUrl`），限超时、限大小、
 * 校验 Content-Type，成功后写缓存。缓存命中时完全不走网络。
 */
export async function proxyImage(
  rawUrl: string,
  options: { cacheDir: string; fetchImpl?: ImageFetch; extraHosts?: string[] },
): Promise<ProxiedImage> {
  const cacheDir = options.cacheDir
  fs.mkdirSync(cacheDir, { recursive: true })

  const initial = validateImageUrl(rawUrl, options.extraHosts)
  const cacheKey = createHash('sha256').update(initial.toString()).digest('hex')
  const cached = readCache(cacheDir, cacheKey)
  if (cached) return { url: initial.toString(), ...cached }

  /*
    同一个 URL 的并发请求合成一个在途实例：React StrictMode 会双渲染，
    同一张图的两次 <img> 请求同时进来——不合并的话，两个写缓存的
    `renameSync` 会抢同一个 tmp 文件，后到的那个 ENOENT → 500。
    合并之后上游也只被打一次。
  */
  const inflightKey = `${cacheDir}:${cacheKey}`
  const pending = inflight.get(inflightKey)
  if (pending) return pending
  const task = doProxyImage(initial, cacheKey, options).finally(() => inflight.delete(inflightKey))
  inflight.set(inflightKey, task)
  return task
}

/** 进行中的取图：key 是缓存目录 + URL 哈希，见 `proxyImage` 的合并说明。 */
const inflight = new Map<string, Promise<ProxiedImage>>()

async function doProxyImage(
  initial: URL,
  cacheKey: string,
  options: { cacheDir: string; fetchImpl?: ImageFetch; extraHosts?: string[] },
): Promise<ProxiedImage> {
  const cacheDir = options.cacheDir
  const doFetch = options.fetchImpl ?? fetch
  let url = initial
  for (let hop = 0; ; hop++) {
    let res: Response
    try {
      res = await doFetch(url.toString(), {
        redirect: 'manual',
        signal: AbortSignal.timeout(IMAGE_PROXY_LIMITS.timeoutMs),
        // 不替浏览器发身份：没有 Cookie，Referer 停在服务端自己（= 没有来源泄露）
        headers: { accept: 'image/*' },
      })
    } catch {
      throw new ImageProxyError(502, 'fetch_failed', '取图失败（网络不通或超时）')
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location || hop >= IMAGE_PROXY_LIMITS.maxRedirects) {
        throw new ImageProxyError(502, 'bad_redirect', '重定向次数过多或没有 Location')
      }
      // 关键的一跳：302 目标也必须过白名单——不然白名单等于没有
      url = validateImageUrl(new URL(location, url).toString(), options.extraHosts)
      continue
    }
    if (!res.ok) {
      throw new ImageProxyError(502, 'upstream_error', `图床返回 HTTP ${res.status}`)
    }

    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    if (!ALLOWED_MIME.has(contentType)) {
      throw new ImageProxyError(415, 'bad_type', `不是图片（Content-Type: ${contentType || '未知'}）`)
    }
    const length = Number(res.headers.get('content-length') ?? 0)
    if (length > IMAGE_PROXY_LIMITS.maxBytes) {
      throw new ImageProxyError(413, 'too_large', '图片超过 2MB 上限')
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.byteLength > IMAGE_PROXY_LIMITS.maxBytes) {
      throw new ImageProxyError(413, 'too_large', '图片超过 2MB 上限')
    }

    writeCache(cacheDir, cacheKey, contentType, bytes)
    return { url: url.toString(), contentType, bytes }
  }
}

/** 缓存 = `<hash>`（字节）+ `<hash>.type`（MIME）。命中时摸一下 mtime 当 LRU。 */
function readCache(
  cacheDir: string,
  key: string,
): { contentType: string; bytes: Buffer } | null {
  const bodyPath = path.join(cacheDir, key)
  const typePath = `${bodyPath}.type`
  try {
    const bytes = fs.readFileSync(bodyPath)
    const contentType = fs.readFileSync(typePath, 'utf8').trim()
    const now = new Date()
    fs.utimesSync(bodyPath, now, now)
    fs.utimesSync(typePath, now, now)
    return { contentType, bytes }
  } catch {
    return null
  }
}

function writeCache(cacheDir: string, key: string, contentType: string, bytes: Buffer): void {
  const bodyPath = path.join(cacheDir, key)
  // tmp 名带 uuid：就算绕过 inflight 合并的并发（将来别的调用方）也不会互相抢。
  // rename 收尾：读者永远拿到完整文件，而不是写了一半的。
  const tmp = `${bodyPath}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, bytes)
  fs.renameSync(tmp, bodyPath)
  fs.writeFileSync(`${bodyPath}.type`, contentType)
  evictIfNeeded(cacheDir)
}

/** 超限后按 mtime 从旧到新删，直到回到上限以内。 */
function evictIfNeeded(cacheDir: string): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true })
  } catch {
    return
  }
  const bodies = entries.filter((e) => e.isFile() && !e.name.includes('.'))
  let total = 0
  const statByName = new Map<string, fs.Stats>()
  for (const e of bodies) {
    const stat = fs.statSync(path.join(cacheDir, e.name))
    statByName.set(e.name, stat)
    total += stat.size
  }
  if (total <= IMAGE_PROXY_LIMITS.cacheCapBytes) return

  const oldestFirst = [...statByName.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs)
  for (const [name] of oldestFirst) {
    if (total <= IMAGE_PROXY_LIMITS.cacheCapBytes) break
    try {
      const stat = statByName.get(name)!
      fs.rmSync(path.join(cacheDir, name))
      fs.rmSync(path.join(cacheDir, `${name}.type`), { force: true })
      total -= stat.size
    } catch {
      // 删不掉（被杀软锁住之类）就不删——缓存超一点上限不是故障
    }
  }
}
