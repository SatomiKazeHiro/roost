import type { ActivityKind } from './activity.ts'

/**
 * 关停编排：把「停定时器 → 取消任务 → 等活动归零 → 关库 → 关 HTTP → 退出」收成一处。
 * （先关库再关 HTTP 的理由见 `run` 里那段注释：Rust 会在 health 失败后很快强杀 sidecar。）
 *
 * 为什么单独一个模块而不是写在 index.ts 里：
 * - `POST /api/shutdown`（关窗保护）、SIGINT、SIGTERM 三条入口必须走**同一套**顺序，
 *   且重复触发（先点关闭、再按 Ctrl-C）只能执行一次；
 * - 这套顺序值得被测试钉住，但进程入口没法在用例里真的 `process.exit`；
 *   所以依赖全部由 index.ts 注入，单测传假的即可验证顺序、幂等与超时行为。
 *
 * 这里不 import 任何业务模块——依赖全在 `ShutdownDeps` 里，方向由入口决定。
 */

/** 关停时最多等活动归零多久（毫秒）。超时也继续关，不能把用户卡在关不掉的窗口里。 */
export const SHUTDOWN_IDLE_TIMEOUT_MS = 8_000

export interface ShutdownDeps {
  /** 停掉自动检查定时器：关停途中不能再冒出新的一轮 */
  stopAutoFetch: () => void
  /** 请求取消所有运行中的 check/apply 任务 */
  cancelAllTasks: () => void
  /** 请求取消正在跑的那一轮自动检查 */
  cancelAutoFetch: () => void
  /**
   * 给 scan / confirm 这类活动打取消标记（能停则停；底层没有可中断实现时，
   * 关停流程靠等待上限兜底）。返回新标记的条数。
   */
  cancelActivities: (kinds?: readonly ActivityKind[]) => number | void
  /** 等所有活动归零；返回 false 表示等到超时了 */
  waitForIdle: (timeoutMs: number) => Promise<boolean>
  /** 关 HTTP 服务（forceCloseConnections 已开，SSE 不会拖住它） */
  closeApp: () => Promise<void>
  closeDb: () => void
  /** 进程退出；单测里换成记录调用，避免真的把测试进程干掉 */
  exit: (code: number) => void
  log?: (message: string) => void
  idleTimeoutMs?: number
}

export interface ShutdownRequest {
  /** false = 只停服，不动正在跑的任务（关闭时没有活动任务的那条快路径） */
  cancelTasks: boolean
  /** 只进日志：哪个入口触发的（POST /api/shutdown / SIGINT / SIGTERM） */
  reason?: string
}

export interface Lifecycle {
  /** 是否已经进入关停（幂等：重复触发不会再跑一遍） */
  isShuttingDown(): boolean
  /** 触发关停；重复调用返回同一个 Promise，副作用只执行一次 */
  shutdown(request: ShutdownRequest): Promise<void>
}

export function createLifecycle(deps: ShutdownDeps): Lifecycle {
  const idleTimeoutMs = deps.idleTimeoutMs ?? SHUTDOWN_IDLE_TIMEOUT_MS
  let shuttingDown = false
  let inFlight: Promise<void> | null = null

  const run = async (request: ShutdownRequest): Promise<void> => {
    deps.log?.(`开始关闭（${request.reason ?? '未知来源'}，cancelTasks=${request.cancelTasks}）`)

    // 先停定时器：否则等待期间正好撞上下一轮 auto-fetch，活动永远归不了零
    deps.stopAutoFetch()

    if (request.cancelTasks) {
      /*
        顺序有讲究：先把取消请求发出去（排队项立即标 cancelled、各轮次不再启动新仓库），
        再等正在跑的那几个收尾。scan/confirm 底层没有可中断的 git 调用，只能标记，
        它们跑完（或等到超时）才继续关。
      */
      deps.cancelAllTasks()
      deps.cancelAutoFetch()
      deps.cancelActivities(['scan', 'confirm'])
    }

    /*
      等待活动归零。超时不再等：用户已经确认要关了，一个卡住的 fetch 不该让窗口
      永远关不掉；Rust 侧还有超时强杀 sidecar 兜底。
    */
    let idle = false
    try {
      idle = await deps.waitForIdle(idleTimeoutMs)
    } catch (err) {
      deps.log?.(`等待活动结束时出错：${err instanceof Error ? err.message : String(err)}`)
    }
    if (!idle) deps.log?.(`活动在 ${idleTimeoutMs}ms 内没有归零，不再等待，继续关闭`)

    /*
      ## 先关库，再关 HTTP（顺序不能反）

      `CloseGuard` 看到 `/api/health` 失败后只垫 200ms 就关窗；Tauri 的
      `ExitRequested` 随即 `child.kill()` 杀掉 sidecar。而 `forceCloseConnections`
      已开：`app.close()` 一开始就会断开所有连接，健康检查立刻失败——如果这时
      还在 `await app.close()`、`db.close()` 尚未执行，Rust 的 kill 就可能抢在
      WAL 收尾之前，把「优雅关闭」变成半途硬杀。

      所以先同步 `db.close()`（WAL 在这里收尾完），再 `await app.close()`：
      - DB 一定在 health 失败之前就已经关好；就算 Rust 之后强行 kill，数据也安全；
      - 代价是 `db.close()` 到 HTTP 断开之间那极短的一瞬，个别并发请求可能报错
        （`/api/health` 此时回 200 `{ok:false}`，CloseGuard 正好按「已停」处理）；
        关停已经发起，前端不会再发业务请求。
      - 能走到这里，说明活动已经归零（或等满 8s 超时）：正常没有任务还在写库；
        超时后仍可能在跑的写入会用「数据库已关闭」报错，由各自任务的 catch 兜住。
    */
    try {
      deps.closeDb()
    } catch (err) {
      deps.log?.(`关闭数据库出错：${err instanceof Error ? err.message : String(err)}`)
    }

    // 关 HTTP：forceCloseConnections 已开，SSE 这种长连接会被直接断开，不会被挂住
    try {
      await deps.closeApp()
    } catch (err) {
      // 关 HTTP 失败也要继续退出：库已经关好，不能停在「关了一半」的状态
      deps.log?.(`关闭 HTTP 服务出错：${err instanceof Error ? err.message : String(err)}`)
    }

    deps.exit(0)
  }

  return {
    isShuttingDown: () => shuttingDown,
    shutdown(request) {
      if (inFlight) return inFlight
      shuttingDown = true
      /*
        正常路径里 run 以 exit 收尾；catch 只兜底：别让一次意外变成 unhandled rejection，
        或让进程停在「关了一半」的状态。这里不再 try closeApp（已经试过），只确保数据库
        关掉、进程退出。
      */
      inFlight = run(request).catch((err: unknown) => {
        deps.log?.(`关闭流程出错：${err instanceof Error ? err.message : String(err)}`)
        try {
          deps.closeDb()
        } catch {
          // 已经要退出了，关库失败只记日志
        }
        deps.exit(1)
      })
      return inFlight
    },
  }
}
