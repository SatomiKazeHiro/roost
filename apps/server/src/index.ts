import { APP_VERSION } from '@git-nest/core'
import { buildApp } from './app.ts'
import { config } from './config.ts'
import { SchemaCompatibilityError, schemaStatus } from './db/schema.ts'
import { cancelActivities, waitForIdle } from './lib/activity.ts'
import { configureAppLog, describeError, logEvent, resolveLogDir } from './lib/app-log.ts'
import { cancelAutoFetch, startAutoFetch, stopAutoFetch } from './lib/auto-fetch.ts'
import { BackupError } from './lib/backups.ts'
import { createLifecycle, type Lifecycle } from './lib/lifecycle.ts'
import { readSettings } from './lib/settings.ts'
import { cancelAllTasks } from './lib/tasks.ts'

/*
  先声明 lifecycle：buildApp 的 onShutdown 要引用它（POST /api/shutdown 异步调用），
  而 lifecycle 的依赖又要引用 buildApp 返回的 app/db——两个闭包互相引用，都由
  「真正被调用时」再取值，不会有初始化顺序问题（请求只会在 listen 之后到达）。
*/
let lifecycle: Lifecycle
let built: ReturnType<typeof buildApp>
try {
  built = buildApp({
    onShutdown: ({ cancelTasks }) =>
      lifecycle.shutdown({ cancelTasks, reason: 'POST /api/shutdown' }),
  })
} catch (err) {
  /*
    数据库结构不兼容（库由更新版本创建 / 已应用迁移的内容被改过）时，`openDatabase`
    会抛 `SchemaCompatibilityError`；旧库升级前自动备份失败（备份目录不可写等）会抛
    `BackupError`（此时一条迁移都还没跑，库是安全的）。这时候还没有 app 可以打日志，
    也**不该**甩一屏堆栈让用户去猜——那句话本身已经写清了原因和下一步；打一行、
    退出即可（用户修好磁盘/权限后重启，升级会重新走一遍）。
  */
  if (err instanceof SchemaCompatibilityError || err instanceof BackupError) {
    /*
      启动在 `buildApp` 配置排障日志之前就失败了（库结构不兼容 / 迁移前备份失败）。
      此时还没有 app，但这条失败恰恰最需要留下：用数据库旁的默认日志目录补配置一次
      （会把 `openDatabase` 里暂存的 `backup.failed` 补写进 app.log），再记启动失败。
    */
    configureAppLog({ dir: resolveLogDir(config.dbFile) })
    logEvent('error', 'app.start_failed', {
      reason: err.name,
      message: err.message,
      dbFile: config.dbFile,
    })
    console.error(`启动失败：${err.message}`)
    process.exit(1)
  }
  throw err
}
const { app, db, paths } = built
lifecycle = createLifecycle({
  stopAutoFetch,
  cancelAllTasks,
  cancelAutoFetch,
  cancelActivities,
  waitForIdle,
  closeApp: () => app.close(),
  closeDb: () => db.close(),
  exit: (code) => {
    // 关停流程的最后一步：先同步写一条「已完成」再退出（app-log 是同步写盘，不会丢）
    logEvent(code === 0 ? 'info' : 'error', 'app.shutdown_done', { code })
    process.exit(code)
  },
  log: (message) => {
    // lifecycle 的每一步既进 stdout（壳会转存到 git-nest.log）也进结构化 app.log
    app.log.info(message)
    logEvent('info', 'app.shutdown_step', { message })
  },
})

/*
  进程级兜底：**只在真正入口注册**（测试/嵌入 `buildApp` 不应被装上一堆 process 监听）。
  - unhandledRejection：记录但不退出——保持进程活着，用户还能导出诊断包/继续操作；
  - uncaughtException：记录后退出 1（继续跑可能已处于未知状态，不能假装没事）。
  两条都先同步写 app.log，再走 pino/stdout。
*/
process.on('unhandledRejection', (reason) => {
  logEvent('error', 'process.unhandledRejection', { error: describeError(reason) })
  app.log.error({ err: reason }, '未处理的 Promise 拒绝（已记录，不退出）')
})
process.on('uncaughtException', (err) => {
  logEvent('error', 'process.uncaughtException', { error: describeError(err) })
  app.log.error(err, '未捕获异常，即将退出')
  process.exit(1)
})

try {
  await app.listen({ port: config.port, host: config.host })
  /*
  启动完成的第一条事件：版本/环境/端口/路径/结构指纹/设置摘要。
  用户发来的诊断包 `activity` 若丢了早期事件，`app.started` 里的这些字段仍能回答
  「是什么版本、什么数据目录、什么设置」。
  */
  const address = app.server.address()
  const actualPort = address !== null && typeof address === 'object' ? address.port : config.port
  const schema = schemaStatus(db)
  const settings = readSettings(db)
  logEvent('info', 'app.started', {
    version: APP_VERSION,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    port: actualPort,
    host: config.host,
    dbFile: paths.dbFile,
    logDir: paths.logDir,
    diagnosticsDir: paths.diagnosticsDir,
    backupsDir: paths.backupsDir,
    exportsDir: paths.exportsDir,
    schemaFingerprint: schema.fingerprint,
    schemaOk: schema.ok,
    settings: {
      concurrency: settings.concurrency,
      gitTimeoutMs: settings.gitTimeoutMs,
      confirmThreshold: settings.confirmThreshold,
      readmeImages: settings.readmeImages,
      scanDirsCount: settings.scanDirs.length,
      imageHostsCount: settings.imageHosts.length,
    },
  })
  app.log.info(`数据库：${config.dbFile}`)
  /*
    绑到非回环地址 = 局域网里任何人都能改你的清单、触发 pull、扫你的目录
    （全部接口都没有鉴权，这是本机单用户工具的设计前提）。
    不拦——那是用户自己的选择——但必须把那句话说出来。
  */
  if (!isLoopbackHost(config.host)) {
    app.log.warn(
      `监听地址是 ${config.host}（不是回环）：同一网络里的**任何人**都能访问这些接口——` +
        '改清单、触发联网 fetch / pull、扫描目录，全部没有鉴权。确认这是你要的。',
    )
  }
} catch (err) {
  app.log.error(err)
  logEvent('error', 'app.start_failed', {
    port: config.port,
    host: config.host,
    error: describeError(err),
  })
  process.exit(1)
}

/** 回环地址：IPv4 / IPv6 / localhost。 */
function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.')
}

// 自动 fetch：让远程状态保持新鲜（只动 refs/remotes/*，绝不碰工作区）。
// 首次延迟 30 秒、之后每 30 分钟一轮；每一条命令都进命令日志（GET /api/commands）。
// 只写在真正的入口里，不在 buildApp 里启动——测试注入 app 时不该有后台联网。
startAutoFetch(db)

/*
  关窗保护（POST /api/shutdown）与 Ctrl-C / SIGTERM 走**同一条**关停路径：
  停定时器 → 取消任务（含排队项与 auto-fetch 排队仓库）→ 等正在跑的收尾（最多 8s）
  → 关库 → 关 HTTP → 退出。lifecycle 内部保证幂等，重复信号 / 先关窗再 Ctrl-C
  都只会执行一次。

  **先关库再关 HTTP**：关窗保护在 /api/health 失败后只垫 200ms 就关窗，Rust 随即
  强杀 sidecar；而 HTTP 一断开 health 就失败。DB 必须先于这个信号完成 WAL 收尾。
*/
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logEvent('info', 'shutdown.requested', { reason: signal, cancelTasks: true })
    app.log.info(`收到 ${signal}，正在关闭…`)
    void lifecycle.shutdown({ cancelTasks: true, reason: signal })
  })
}
