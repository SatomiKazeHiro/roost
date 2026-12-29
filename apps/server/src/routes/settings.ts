import type { FastifyPluginAsync } from 'fastify'
import type { DB } from '../db/index.ts'
import { logEvent } from '../lib/app-log.ts'
import { readSettings, settingsSchema, toPublicSettings, writeSettings } from '../lib/settings.ts'

export const settingsRoutes = (db: DB): FastifyPluginAsync => async (fastify) => {
  // 对外永不返回 `agentApiKey` 明文，只给 `agentApiKeyConfigured` 标记
  fastify.get('/settings', async () => ({ settings: toPublicSettings(readSettings(db)) }))

  fastify.patch('/settings', async (req) => {
    const patch = settingsSchema.parse(req.body ?? {})
    const settings = writeSettings(db, patch)
    /*
      设置改了哪些项要留痕（`keys` + 几个标量值；目录/主机清单只记数量，不把整份清单
      灌进日志）。排查「为什么超时/并发变了」时，这条比翻库快。
    */
    logEvent('info', 'settings.updated', {
      keys: Object.keys(patch),
      ...(patch.gitTimeoutMs === undefined ? {} : { gitTimeoutMs: patch.gitTimeoutMs }),
      ...(patch.concurrency === undefined ? {} : { concurrency: patch.concurrency }),
      ...(patch.confirmThreshold === undefined ? {} : { confirmThreshold: patch.confirmThreshold }),
      ...(patch.readmeImages === undefined ? {} : { readmeImages: patch.readmeImages }),
      ...(patch.scanDirs === undefined ? {} : { scanDirsCount: patch.scanDirs.length }),
      ...(patch.imageHosts === undefined ? {} : { imageHostsCount: patch.imageHosts.length }),
      // Agent 设置只记「哪些项改了 / 是否已配置」，绝不把 Key 或完整 Base URL 写进日志
      ...(patch.agentBaseUrl === undefined ? {} : { agentBaseUrlSet: patch.agentBaseUrl !== '' }),
      // 字段名避开 SENSITIVE_FIELD_RE（含 apiKey / token 等会被整块打码成 ***），
      // 这里只记「是否配置」这个布尔，本身不含任何凭据
      ...(patch.agentApiKey === undefined ? {} : { agentKeyConfigured: patch.agentApiKey !== '' }),
      ...(patch.agentModel === undefined ? {} : { agentModel: patch.agentModel }),
      ...(patch.agentContextChars === undefined ? {} : { agentContextChars: patch.agentContextChars }),
      ...(patch.agentSharePaths === undefined ? {} : { agentSharePaths: patch.agentSharePaths }),
    })
    return { settings: toPublicSettings(settings) }
  })
}
