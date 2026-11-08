import path from 'node:path'
import type { FastifyPluginAsync } from 'fastify'
import type { DB } from '../db/index.ts'
import { config } from '../config.ts'
import { readSettings } from '../lib/settings.ts'
import {
  ImageProxyError,
  proxyImage,
  type ImageFetch,
} from '../lib/image-proxy.ts'

export interface ImageRouteOptions {
  /** 测试注入：换掉真实网络那一层 */
  fetchImpl?: ImageFetch
  /** 测试注入：缓存目录（默认数据根下的 image-cache/） */
  cacheDir?: string
}

/**
 * README 图片代理：`GET /api/img?u=<https URL>`。
 *
 * 三道闸（缺一道这个端点就是个开放的 SSRF 中继）：
 *
 * 1. **总开关**：设置 `readmeImages` 关着的时候 404，前端那个时刻也根本不会来
 *    （它渲染的是占位）——这条是兜底，防绕过前端直接打 API；
 * 2. **白名单 + https only**：`validateImageUrl` / 重定向每一跳都重验；
 * 3. **只回图片**：MIME / 大小校验，缓存键是 URL 的 sha256，与文件系统内容无关。
 *
 * 不校验 Origin：这是 GET，无副作用，而图片本来就要允许 `<img>` 直接引用——
 * 跨站写入闸（`app.ts` 那个 onRequest）只管写方法，这里天然不在它的范围。
 */
export const imageRoutes = (
  db: DB,
  options: ImageRouteOptions = {},
): FastifyPluginAsync => async (fastify) => {
  const cacheDir = options.cacheDir ?? path.join(path.dirname(config.dbFile), 'image-cache')

  fastify.get('/img', async (req, reply) => {
    const settings = readSettings(db)
    if (!settings.readmeImages) {
      return reply.code(404).send({
        code: 'image_proxy_off',
        message: 'README 图片代理没开（设置里打开「README 图片」后才会取图）',
      })
    }

    const raw = (req.query as { u?: string }).u
    if (typeof raw !== 'string' || raw.trim() === '') {
      return reply.code(400).send({ code: 'missing_url', message: '缺少 u 参数' })
    }

    try {
      // 用户附加白名单（只加不减）：内置那份在 image-proxy 里，这里并上设置里的
      const image = await proxyImage(raw, {
        cacheDir,
        fetchImpl: options.fetchImpl,
        extraHosts: settings.imageHosts,
      })
      return reply
        .header('cache-control', 'private, max-age=86400')
        .type(image.contentType)
        .send(image.bytes)
    } catch (e) {
      if (e instanceof ImageProxyError) {
        return reply.code(e.status).send({ code: e.code, message: e.message })
      }
      throw e
    }
  })
}
