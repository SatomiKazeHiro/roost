import path from 'node:path'
import cors from '@fastify/cors'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { ZodError, z } from 'zod'
import { setCommandObserver, type Scheduler } from '@roost/core/git'
import { config } from './config.ts'
import { openDatabase, type DB } from './db/index.ts'
import { listActivities } from './lib/activity.ts'
import {
  configureAppLog,
  describeError,
  logEvent,
  recordClientLog,
  resolveLogDir,
} from './lib/app-log.ts'
import { resolveBackupsDir } from './lib/backups.ts'
import { resolveDiagnosticsDir } from './lib/diagnostics-pack.ts'
import { HttpError, toErrorBody } from './lib/errors.ts'
import { bindSettings, useScheduler } from './lib/git.ts'
import { allowedOrigins } from './lib/origins.ts'
import { categoryRoutes, parse, projectRoutes, tagRoutes } from './routes/index.ts'
import { gitRoutes } from './routes/git.ts'
import { logoRoutes } from './routes/logo.ts'
import { updateRoutes } from './routes/updates.ts'
import { settingsRoutes } from './routes/settings.ts'
import { scanRoutes } from './routes/scan.ts'
import { diagnosticsRoutes } from './routes/diagnostics.ts'
import { dataRoutes } from './routes/data.ts'
import { imageRoutes } from './routes/image.ts'
import { agentRoutes } from './routes/agent.ts'
import { markInterruptedStreaming } from './repos/agent.ts'
import { abortAllAgentRuns } from './lib/agent/runs.ts'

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
   * 数据库同目录的 `backups/`，或环境变量 `ROOST_BACKUPS_DIR`）。传 `null` 可显式
   * 禁用；**内存库默认就是 null**，所以测试不会把备份写进仓库的 `data/`。要测备份时
   * 注入临时目录，或用临时文件库。
   */
  backupsDir?: string | null
  /**
   * 排障日志目录（`logs/app.log` 所在）。默认 `resolveLogDir(db.name, undefined)`：
   * 数据库同目录的 `logs/`，或环境变量 `ROOST_LOG_DIR`；**内存库 / 显式 `null`
   * 解析为 null**（不落盘，只保留内存环形缓冲），所以测试默认不会往仓库 `data/` 写日志。
   * 要测日志时注入临时目录。
   */
  logDir?: string | null
  /**
   * 诊断包目录。默认 `resolveDiagnosticsDir(db.name, undefined)`：数据库同目录的
   * `diagnostics/`，或环境变量 `ROOST_DIAGNOSTICS_DIR`；内存库 / 显式 `null` →
   * null（`POST /api/data/diagnostics` 回 409）。
   */
  diagnosticsDir?: string | null
  /** 日志落盘级别（测试注入用；默认 `ROOST_LOG_LEVEL` 或 info） */
  logLevel?: string
  /** 日志单文件上限（测试注入小值用；默认 2MB 或 `ROOST_LOG_MAX_BYTES`） */
  logMaxBytes?: number
  /** 日志保留份数（测试注入小值用；默认 5 或 `ROOST_LOG_KEEP_FILES`） */
  logKeepFiles?: number
  /** 慢请求阈值（毫秒；测试注入小值用，默认 5000） */
  slowRequestMs?: number
  /** 进度流的心跳间隔（测试注入用：默认 25 秒没法在用例里等） */
  sseHeartbeatMs?: number
  /** Agent 模型请求的网络层（测试注入用：不让用例真去联网；也用于测试连接接口） */
  agentFetch?: typeof fetch
  /**
   * 关停钩子：`POST /api/shutdown` 收到后**异步**调用（不能在请求处理里 await，
   * 否则会等自己去关掉正在处理的这个请求）。index.ts 用它接上真正的关停流程；
   * 不传时接口只回 202，不执行任何动作（测试 / 嵌入场景）。
   */
  onShutdown?: (opts: { cancelTasks: boolean }) => void | Promise<void>
}

/** `buildApp` 解析好的路径（启动日志、诊断包与 `/api/data/*` 共用同一份，避免各算各的）。 */
export interface AppPaths {
  dbFile: string
  dataDir: string | null
  logDir: string | null
  diagnosticsDir: string | null
  backupsDir: string | null
  exportsDir: string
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
  const exportsDir = options.exportsDir ?? config.exportsDir
  const logDir = resolveLogDir(db.name, options.logDir)
  const diagnosticsDir = resolveDiagnosticsDir(db.name, options.diagnosticsDir)
  /*
    排障日志必须在其它事情之前配置好：后面注册的路由、命令观察者、请求钩子都往这里写。
    内存库默认 logDir/diagnosticsDir 都是 null——**测试不会往仓库 data/ 写日志**。
  */
  const logInfo = configureAppLog({
    dir: logDir,
    level: options.logLevel,
    maxBytes: options.logMaxBytes,
    keepFiles: options.logKeepFiles,
  })
  const paths: AppPaths = {
    dbFile: db.name === ':memory:' || db.name.trim() === '' ? db.name : path.resolve(db.name),
    dataDir:
      db.name === ':memory:' || db.name.trim() === '' ? null : path.dirname(path.resolve(db.name)),
    logDir: logInfo.dir,
    diagnosticsDir: diagnosticsDir === null ? null : path.resolve(diagnosticsDir),
    backupsDir: backupsDir === null ? null : path.resolve(backupsDir),
    exportsDir: path.resolve(exportsDir),
  }
  /*
    服务重启后残留的 `streaming` 回答标成 `interrupted`（可重发）：
    上一进程没来得及收尾的半截回复不能一直显示「生成中」。
  */
  markInterruptedStreaming(db)

  /*
    命令观察者：每条 git 命令记完后写 `git.command` 事件。
    - 成功命令用 **debug**（默认级别不落盘，只进内存环形缓冲/诊断包 activity）；
    - 超时用 **warn**（用户最常遇到的「卡住了」信号，默认级别就要能查到）。
    回调本身极轻且不抛（logEvent 永不抛；runner 那边也会吞异常），不影响 git 结果/耗时。
  */
  setCommandObserver((entry) => {
    try {
      logEvent(entry.timedOut ? 'warn' : 'debug', 'git.command', {
        label: entry.label,
        args: entry.args,
        cwd: entry.cwd,
        code: entry.code,
        ms: entry.ms,
        timedOut: entry.timedOut,
      })
    } catch {
      // 观察者故障不是 git 故障
    }
  })
  // forceCloseConnections：SSE 是永不主动结束的「活跃请求」，默认设置下
  // `app.close()` 会一直等它结束（实测等了 9 秒 = 任务自己跑完的时间），
  // Ctrl-C 之后进程退不掉。关服务时直接断开连接。
  const app = Fastify({ logger: options.logger ?? true, forceCloseConnections: true })

  /*
    排障日志的 HTTP 埋点（**只记「出问题」与「慢」，不记每次成功请求**）：
    - 抛进错误处理器的每个错误 → `http.error`（4xx warn / 5xx error；500 带 stack）；
    - 没被错误处理器接住的 >=400（跨站写闸 403、兜底 404 等）→ `onResponse` 里补记
      `http.error`；
    - 慢请求（<400 且 >= 阈值）→ `http.slow`；
    - SSE 长连接是「本来就长」的流，不算慢请求。
    以 reply 为 key 的 WeakSet 去重：错误处理器记过的，onResponse 不再记第二条。
  */
  const slowRequestMs = options.slowRequestMs ?? SLOW_REQUEST_MS
  const loggedErrorReplies = new WeakSet<object>()
  const replyErrorHints = new WeakMap<object, { code: string; message: string }>()
  const recordHttpError = (
    req: FastifyRequest,
    reply: FastifyReply,
    info: {
      status: number
      code: string
      message: string
      stack?: string
      issues?: { path: string; message: string }[]
    },
  ): void => {
    loggedErrorReplies.add(reply)
    logEvent(info.status >= 500 ? 'error' : 'warn', 'http.error', {
      method: req.method,
      url: req.url,
      status: info.status,
      code: info.code,
      message: info.message,
      ...(info.stack === undefined || info.stack === '' ? {} : { stack: info.stack }),
      ...(info.issues === undefined ? {} : { issues: info.issues }),
    })
  }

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
    const message = `拒绝跨站写入（Origin: ${origin}）。这是本机工具，写操作只允许来自 ${allowedOrigins().join(' / ')}`
    // 给 onResponse 留个提示：它拿不到响应体，靠这个把真实的 code/message 记进 http.error
    replyErrorHints.set(reply, { code: 'cross_origin_blocked', message })
    await reply.code(403).send({ code: 'cross_origin_blocked', message })
  })

  app.addHook('onResponse', async (req, reply) => {
    try {
      const status = reply.statusCode
      if (status >= 400) {
        // 错误处理器已经记过（带真实 code/message/stack）→ 不重复
        if (loggedErrorReplies.has(reply)) return
        const hint = replyErrorHints.get(reply)
        const code = hint?.code ?? fallbackHttpCode(status)
        const message = hint?.message ?? `请求失败（HTTP ${status}）`
        logEvent(status >= 500 ? 'error' : 'warn', 'http.error', {
          method: req.method,
          url: req.url,
          status,
          code,
          message,
        })
        loggedErrorReplies.add(reply)
        return
      }
      const ms = Math.round(reply.elapsedTime)
      if (ms >= slowRequestMs && !isEventStreamResponse(req, reply)) {
        logEvent('warn', 'http.slow', {
          method: req.method,
          url: req.url,
          status,
          ms,
        })
      }
    } catch {
      // 日志是旁路：钩子里任何异常都不能影响响应/业务
    }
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
    logEvent('info', 'shutdown.requested', {
      reason: 'POST /api/shutdown',
      cancelTasks,
    })
    const onShutdown = options.onShutdown
    if (onShutdown) {
      setImmediate(() => {
        try {
          void Promise.resolve(onShutdown({ cancelTasks })).catch((err: unknown) => {
            app.log.error(err, '关停钩子出错')
            logEvent('error', 'app.shutdown_failed', {
              reason: 'POST /api/shutdown',
              error: describeError(err),
            })
          })
        } catch (err) {
          app.log.error(err, '关停钩子出错')
          logEvent('error', 'app.shutdown_failed', {
            reason: 'POST /api/shutdown',
            error: describeError(err),
          })
        }
      })
    }
    return reply.code(202).send({ ok: true })
  })

  /**
   * 前端日志接收。**必须永远回 `{ok:true}`**：日志只是旁路，客户端上报失败/被限流
   * 都不能影响业务；非法 body 仍然 422（那是调用方写错了，需要尽早暴露）。
   *
   * 限流（100 条/分钟）与 5s 去重都在 `recordClientLog` 里；超限静默丢弃但仍回 ok。
   * 写日志本身失败也吞掉（app-log 永不抛；这里再兜一层）。
   */
  app.post('/api/client-log', async (req) => {
    const input = parse(clientLogSchema, req.body ?? {})
    try {
      recordClientLog({
        ...(input.level === undefined ? {} : { level: input.level }),
        event: input.event,
        message: input.message,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        ...(input.url === undefined ? {} : { url: input.url }),
        ...(input.at === undefined ? {} : { at: input.at }),
      })
    } catch {
      // 绝不因写日志失败让上报变成 500
    }
    return { ok: true }
  })

  app.register(projectRoutes(db), { prefix: '/api' })
  app.register(tagRoutes(db), { prefix: '/api' })
  app.register(categoryRoutes(db), { prefix: '/api' })
  app.register(gitRoutes(db), { prefix: '/api' })
  app.register(logoRoutes(db), { prefix: '/api' })
  app.register(updateRoutes(db, { heartbeatMs: options.sseHeartbeatMs }), { prefix: '/api' })
  app.register(
    agentRoutes(db, {
      heartbeatMs: options.sseHeartbeatMs,
      ...(options.agentFetch === undefined ? {} : { fetchImpl: options.agentFetch }),
    }),
    { prefix: '/api' },
  )
  app.register(settingsRoutes(db), { prefix: '/api' })
  app.register(scanRoutes(db), { prefix: '/api' })
  app.register(diagnosticsRoutes(db), { prefix: '/api' })
  app.register(
    dataRoutes(db, {
      exportsDir,
      backupsDir,
      logDir: paths.logDir,
      diagnosticsDir: paths.diagnosticsDir,
    }),
    { prefix: '/api' },
  )
  app.register(imageRoutes(db, { fetchImpl: options.imageFetch, cacheDir: options.imageCacheDir }), {
    prefix: '/api',
  })

  // 关停时中止进行中的 Agent 模型请求，避免关闭过程被挂起的 fetch 拖住
  app.addHook('onClose', async () => {
    abortAllAgentRuns()
  })

  app.setNotFoundHandler((req, reply) => {
    const message = `没有这个接口：${req.method} ${req.url}`
    // 兜底 404 不经过错误处理器，靠提示让 onResponse 记下真实的 code/message
    replyErrorHints.set(reply, { code: 'not_found', message })
    return reply.code(404).send({ code: 'not_found', message })
  })

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      recordHttpError(req, reply, {
        status: err.statusCode,
        code: err.code,
        message: err.message,
        // 4xx 是用户/请求问题，不记 stack；5xx 才需要调用栈定位
        ...(err.statusCode >= 500 && err.stack ? { stack: err.stack } : {}),
        // 422 的逐字段问题一并记下（与响应体同一份）；其它状态码没有 issues
        ...(err.issues === undefined ? {} : { issues: err.issues }),
      })
      return reply.code(err.statusCode).send(toErrorBody(err))
    }
    if (err instanceof ZodError) {
      const issues = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
      recordHttpError(req, reply, {
        status: 422,
        code: 'validation_failed',
        message: '参数有误',
        // 422 不记 stack，但带上逐字段问题——排查时不用去猜/复现请求
        ...(issues.length > 0 ? { issues } : {}),
      })
      return reply.code(422).send({
        code: 'validation_failed',
        message: '参数有误',
        issues,
      })
    }
    // 数据库唯一约束：并发下「先查再插」之间总有窗口，所以这种事一定会发生。
    // 它是**冲突**（409），不是服务器故障（500）—— 把约束交给库层兜底，
    // 应用层只负责把错误翻译对。
    if (isUniqueConstraintError(err)) {
      recordHttpError(req, reply, {
        status: 409,
        code: 'conflict',
        message: '这条记录已经存在了',
      })
      return reply.code(409).send({ code: 'conflict', message: '这条记录已经存在了' })
    }
    const candidate = err as { statusCode?: unknown; message?: unknown }
    if (typeof candidate.statusCode === 'number' && candidate.statusCode < 500) {
      const message = String(candidate.message ?? '请求有误')
      recordHttpError(req, reply, {
        status: candidate.statusCode,
        code: 'request_error',
        message,
      })
      return reply
        .code(candidate.statusCode)
        .send({ code: 'request_error', message })
    }
    app.log.error(err)
    // 500 必须能在日志里查到：真实 message + stack（client 只看到通用一句）
    recordHttpError(req, reply, {
      status: 500,
      code: 'internal_error',
      message: err instanceof Error ? err.message || String(err) : String(err),
      ...(err instanceof Error && err.stack ? { stack: err.stack } : {}),
    })
    return reply.code(500).send({ code: 'internal_error', message: '服务器出错了，看日志' })
  })

  return { app, db, paths }
}

/**
 * 会被跨站简单请求打到的写方法。
 * GET/HEAD/OPTIONS 不在里头：它们本来就该可跨站读（而且没有副作用）。
 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** 慢请求阈值（毫秒）。默认 5 秒；测试用 `buildApp({ slowRequestMs })` 调小，不必真等 5 秒。 */
const SLOW_REQUEST_MS = 5_000

/**
 * `POST /api/client-log` 的 body。与前端契约一一对应：
 * `{level?, event(1..80), message(0..2000), detail?, at?, url?}`；非法 → 422。
 *
 * `at`/`url` 不加长度上限：它们是客户端自报的元数据，超长也会被 app-log 的
 * 字段截断兜住；这里只负责形状。`detail` 任意 JSON（序列化 >4000 字符会截断）。
 */
const clientLogSchema = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  event: z.string().min(1).max(80),
  message: z.string().max(2000),
  detail: z.unknown().optional(),
  at: z.string().optional(),
  url: z.string().optional(),
})

/** onResponse 补记 >=400 时，没有提示可用的状态码 → 兜底 code（正常都会被错误处理器/hint覆盖）。 */
function fallbackHttpCode(status: number): string {
  switch (status) {
    case 400:
      return 'bad_request'
    case 401:
      return 'unauthorized'
    case 403:
      return 'forbidden'
    case 404:
      return 'not_found'
    case 405:
      return 'method_not_allowed'
    case 409:
      return 'conflict'
    case 413:
      return 'payload_too_large'
    case 415:
      return 'unsupported_media_type'
    case 422:
      return 'validation_failed'
    case 429:
      return 'too_many_requests'
    default:
      return 'http_error'
  }
}

/**
 * 这个响应是不是 SSE 长连接？SSE 天然持续到任务结束（可能几分钟），按耗时记
 * `http.slow` 只会制造噪音。头是直接写 `reply.raw` 的，所以看 raw 的 content-type，
 * 再用 URL 兜底（`GET /api/updates/:taskId/events`）。
 */
function isEventStreamResponse(req: FastifyRequest, reply: FastifyReply): boolean {
  try {
    const contentType = reply.raw.getHeader('content-type')
    const value = Array.isArray(contentType) ? contentType.join(',') : String(contentType ?? '')
    if (value.includes('text/event-stream')) return true
  } catch {
    // 拿不到头就走 URL 判断
  }
  return /^\/api\/updates\/[^/]+\/events(?:\?|$)/.test(req.url)
}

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
