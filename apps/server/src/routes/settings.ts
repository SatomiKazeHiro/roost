import type { FastifyPluginAsync } from 'fastify'
import type { DB } from '../db/index.ts'
import { logEvent } from '../lib/app-log.ts'
import { readSettings, settingsSchema, writeSettings } from '../lib/settings.ts'

export const settingsRoutes = (db: DB): FastifyPluginAsync => async (fastify) => {
  fastify.get('/settings', async () => ({ settings: readSettings(db) }))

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
    })
    return { settings }
  })
}
