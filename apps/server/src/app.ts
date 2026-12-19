import cors from '@fastify/cors'
import Fastify from 'fastify'
import { ZodError, z } from 'zod'
import type { Scheduler } from '@git-nest/core/git'
import { config } from './config.ts'
import { openDatabase, type DB } from './db/index.ts'
import { listActivities } from './lib/activity.ts'
import { resolveBackupsDir } from './lib/backups.ts'
import { HttpError, toErrorBody } from './lib/errors.ts'
import { bindSettings, useScheduler } from './lib/git.ts'
import { allowedOrigins } from './lib/origins.ts'
import { categoryRoutes, projectRoutes, tagRoutes } from './routes/index.ts'
import { gitRoutes } from './routes/git.ts'
import { logoRoutes } from './routes/logo.ts'
import { updateRoutes } from './routes/updates.ts'
import { settingsRoutes } from './routes/settings.ts'
import { scanRoutes } from './routes/scan.ts'
import { diagnosticsRoutes } from './routes/diagnostics.ts'
import { dataRoutes } from './routes/data.ts'
import { imageRoutes } from './routes/image.ts'

 interface AppOptions {
  db?: DB
  logger?: boolean
  /** 换掉 `lib/git.ts` 里那个全局 scheduler（测试注入用） */
  scheduler?: Scheduler
  /** 图片代理的网络层（测试注入用：不让用例真去联网） */
  imageFetch?: typeof fetch
  /** 图片代理的缓存目录（测试注入用） */
  imageCacheDir?: string
  /**
   * 导出文件目录（测试注入临时目录用；默认 `config.exportsDir`，即数据库同目录的
   * `exports/`）。测试**必须**注入临时目录，绝不能把用例的导出写进仓库的 `data/`。
   */
  exportsDir?: string
  /**
   * 数据库备份目录（测试注入临时目录用；默认 `resolveBackupsDir(db.name, undefined)`：
   * 数据库同目录的 `backups/`，或环境变量 `GIT_NEST_BACKUPS_DIR`）。传 `null` 可显式
   * 禁用；**内存库默认就是 null**，所以测试不会把备份写进仓库的 `data/`。要测备份时
   * 注入临时目录，或用临时文件库。
   */
  backupsDir?: string | null
  /** 进度流的心跳间隔（测试注入用：默认 25 秒没法在用例里等） */
  sseHeartbeatMs?: number
  /**
   * 关停钩子：`POST /api/shutdown` 收到后**异步**调用（不能在请求处理里 await，
   * 否则会等自己去关掉正在处理的这个请求）。index.ts 用它接上真正的关停流程；
   * 不传时接口只回 202，不执行任何动作（测试 / 嵌入场景）。
   */
  onShutdown?: (opts: { cancelTasks: boolean }) => void | Promise<void>
}

export function buildApp(options: AppOptions = {}) {
  const db = options.db ?? openDatabase()
  bindSettings(db)
  // 必须在 bindSettings 之后：注入的实例要接上设置里的并发上限
  if (options.scheduler) useScheduler(options.scheduler)
  /*
    这里就解析好备份目录（而不是让每个路由自己算）：`GET /data/backups` 要如实告诉
    前端「备份在哪 / 是不是不可用」，手动备份与两个自动备份（导入前、清空回收站前）
    也都写同一个位置。内存库在没显式注入时解析为 null。
  */
  const backupsDir = resolveBackupsDir(db.name, options.backupsDir)
  // forceCloseConnections：SSE 是永不主动结束的「活跃请求」，默认设置下
  // `app.close()` 会一直等它结束（实测等了 9 秒 = 任务自己跑完的时间），
  // Ctrl-C 之后进程退不掉。关服务时直接断开连接。
  const app = Fastify({ logger: options.logger ?? true, forceCloseConnections: true })

  /*
    白名单在 `lib/origins.ts`：SSE 端点直接往 reply.raw 写头部，拿不到这个插件的头，
    所以它读的是**同一份**清单（那里有说明）。

    ## `methods` 必须显式写（别省）

    `@fastify/cors` 的默认值是 **`GET,HEAD,POST`**——它不会因为「你注册了 PATCH 路由」
    就自动放开 PATCH。默认值在这里是致命的：桌面壳（`src-tauri`）里页面跑在
    `http://localhost:36378`，而它调的是 `http://127.0.0.1:36379`（壳注入的绝对地址），
    **每一个请求都是跨源的**，于是浏览器先发预检，预检回的 Allow-Methods 里没有 PATCH，
    浏览器直接拦掉——表现是 `net::ERR_FAILED`，而界面上只会说「连不上后端」。

    这个洞在浏览器里开发时**永远看不见**：那种形态走 vite 代理，同源，没有预检。
    症状也很有欺骗性：读接口（GET）和添加项目（POST）都正常，只有编辑资料（PATCH）、
    改标签（PUT）、删除（DELETE）坏——看起来像三个互不相关的 bug。

    所以这里逐个列全，并且 `write-guard.test.ts` 里钉着「预检要允许 PATCH / PUT / DELETE」。
  */
  app.register(cors, {
    origin: allowedOrigins(),
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  })

  /*
    **跨站写入闸**：本机工具没有鉴权，而「没有鉴权」不等于「浏览器里的任意页面都能
    指挥它」。攻击面很具体：恶意页面用 `<form>`/`fetch` 发一个**简单请求**
    （无 content-type、无 body —— Fastify 照收，实测 200）就能触发
    `POST /api/updates/check`（全部仓库联网 fetch）、`POST /api/auto-fetch`；
    DNS rebinding 下更能直接读响应。CORS 挡不住这个：它只决定「能不能读响应」，
    **副作用早就发生了**。

    只拦「带 Origin 且不在白名单」的写请求：
    - 浏览器跨站一定会带 Origin（表单、fetch、XHR 都是），所以这一条就够挡住上面那些；
    - curl / 脚本 / 测试不带 Origin —— 不拦（本机工具的正常用法要留着）；
    - 同源的页面（vite 代理下就是 web 端口那个来源）带的是白名单里的 Origin。

    只做**一层**校验，不做「本机才允许」那类判断：Host 在 vite 代理（changeOrigin:false）
    下仍是 localhost 加 web 端口，按 Host 卡会误伤正常开发。
  */
  app.addHook('onRequest', async (req, reply) => {
    if (!WRITE_METHODS.has(req.method)) return
    const origin = req.headers.origin
    if (origin === undefined) return
    if (allowedOrigins().includes(origin)) return
    await reply.code(403).send({
      code: 'cross_origin_blocked',
      message: `拒绝跨站写入（Origin: ${origin}）。这是本机工具，写操作只允许来自 ${allowedOrigins().join(' / ')}`,
    })
  })

  // 健康检查：真的探一下数据库（`SELECT 1`），而不是恒真。
  // 不回数据库绝对路径 —— 本机路径只进本地 SQLite，不该顺着 HTTP 出去。
  app.get('/api/health', async () => {
    try {
      db.prepare('SELECT 1').get()
      return { ok: true, database: 'ok' }
    } catch {
      return { ok: false, database: 'unreadable' }
    }
  })

  /**
   * 统一活动视图：现在有哪些长动作在跑。
   *
   * 运行中的 check/apply 由 `lib/tasks.ts` 在 createTask 时登记（与任务中心共用 id），
   * auto-fetch / scan / confirm-rewrite 各自在执行期间登记（见 `lib/activity.ts`）。
   * 关窗保护只读这一个接口来回答「还有 N 个任务在运行」，不再靠猜。
   */
  app.get('/api/activity', async () => {
    const active = listActivities()
    return { active, count: active.length }
  })

  /**
   * 优雅关停：**立即回 202，再异步触发**注入的 onShutdown。
   *
   * 为什么不在请求处理里 await：关停流程里会 `app.close()`，而 `app.close()` 要等
   * 这个请求结束——在处理器里 await 它就是互相等待，请求永远回不来、服务也永远
   * 关不掉。也不在这里直接 `process.exit`：怎么停（先取消任务、等正在跑的收尾、
   * 关库）由 index.ts 决定；测试注入别的实现时也不该被真退出。
   */
  app.post('/api/shutdown', async (req, reply) => {
    const { cancelTasks = true } = shutdownSchema.parse(req.body ?? {})
    const onShutdown = options.onShutdown
    if (onShutdown) {
      setImmediate(() => {
        try {
          void Promise.resolve(onShutdown({ cancelTasks })).catch((err: unknown) => {
            app.log.error(err, '关停钩子出错')
          })
        } catch (err) {
          app.log.error(err, '关停钩子出错')
        }
      })
    }
    return reply.code(202).send({ ok: true })
  })

  app.register(projectRoutes(db), { prefix: '/api' })
  app.register(tagRoutes(db), { prefix: '/api' })
  app.register(categoryRoutes(db), { prefix: '/api' })
  app.register(gitRoutes(db), { prefix: '/api' })
  app.register(logoRoutes(db), { prefix: '/api' })
  app.register(updateRoutes(db, { heartbeatMs: options.sseHeartbeatMs }), { prefix: '/api' })
  app.register(settingsRoutes(db), { prefix: '/api' })
  app.register(scanRoutes(db), { prefix: '/api' })
  app.register(diagnosticsRoutes(db), { prefix: '/api' })
  app.register(
    dataRoutes(db, { exportsDir: options.exportsDir ?? config.exportsDir, backupsDir }),
    { prefix: '/api' },
  )
  app.register(imageRoutes(db, { fetchImpl: options.imageFetch, cacheDir: options.imageCacheDir }), {
    prefix: '/api',
  })

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ code: 'not_found', message: `没有这个接口：${req.method} ${req.url}` }),
  )

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send(toErrorBody(err))
    }
    if (err instanceof ZodError) {
      return reply.code(422).send({
        code: 'validation_failed',
        message: '参数有误',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      })
    }
    // 数据库唯一约束：并发下「先查再插」之间总有窗口，所以这种事一定会发生。
    // 它是**冲突**（409），不是服务器故障（500）—— 把约束交给库层兜底，
    // 应用层只负责把错误翻译对。
    if (isUniqueConstraintError(err)) {
      return reply.code(409).send({ code: 'conflict', message: '这条记录已经存在了' })
    }
    const candidate = err as { statusCode?: unknown; message?: unknown }
    if (typeof candidate.statusCode === 'number' && candidate.statusCode < 500) {
      return reply
        .code(candidate.statusCode)
        .send({ code: 'request_error', message: String(candidate.message ?? '请求有误') })
    }
    app.log.error(err)
    return reply.code(500).send({ code: 'internal_error', message: '服务器出错了，看日志' })
  })

  return { app, db }
}

/**
 * 会被跨站简单请求打到的写方法。
 * GET/HEAD/OPTIONS 不在里头：它们本来就该可跨站读（而且没有副作用）。
 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * `POST /api/shutdown` 的 body。`cancelTasks` 缺省 true：关窗确认后的标准路径要取消
 * 任务；没有活动任务、只是要停服时前端会显式传 false。
 */
const shutdownSchema = z.object({ cancelTasks: z.boolean().optional() })

/**
 * better-sqlite3 的 UNIQUE 约束错误。
 *
 * 它的 `code` 是 `SQLITE_CONSTRAINT_UNIQUE`，`message` 形如
 * `UNIQUE constraint failed: projects.path`（或索引名）。两个都认一下，
 * 免得驱动换文案时静默退化成 500。
 */
function isUniqueConstraintError(err: unknown): boolean {
  const candidate = err as { code?: unknown; message?: unknown }
  if (candidate.code === 'SQLITE_CONSTRAINT_UNIQUE') return true
  return (
    typeof candidate.message === 'string' && /UNIQUE constraint failed/i.test(candidate.message)
  )
}
