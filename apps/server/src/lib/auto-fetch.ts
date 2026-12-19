import type { DB } from '../db/index.ts'
import { describeError, logEvent } from './app-log.ts'
import { readSettings } from './settings.ts'
import { syncRepo } from './sync.ts'
import { startActivity } from './activity.ts'

/**
 * 自动 fetch —— **保持远程状态新鲜，但绝不碰工作区**。
 *
 * 为什么要有它：这个软件「只在点检查时才联网」，后果是新加的仓库在你手动检查前
 * 推荐列一直是空的（推荐的判据必须先问过远程、并且需要一次检查来建立基线）。
 * 用户明确要求自动做这件事。
 *
 * **它动的只有 `refs/remotes/*`**：
 * - 不 pull、不快进、不写工作区——「绝不自动更新」那条不变量仍然成立
 * - 走 server 那一个 `Scheduler` 实例，所以同一个仓库不会和别的操作并发；
 *   跨仓库的并发上限就是设置页那个值（不再是自己一条条串行）
 * - 完全复用 `syncRepo`（`analyze` + `writeRepoState`，含错误归因），所以失败会照常
 *   记进 `repo_state` 的 attempt/error，和手动检查留下一样的痕迹
 *
 * **每次执行都记进命令日志**（`runner.ts` 的 `recentCommands`，label = `auto-fetch`）：
 * 一个会自己联网的程序，必须让人查得到它到底跑了什么。
 */

/** 首次等一会儿再跑：刚启动时先让页面加载、索引之类的事情做完 */
export const FIRST_DELAY_MS = 30_000
/** 之后每隔这么久跑一轮 */
export const INTERVAL_MS = 30 * 60_000
/** 真正问到了远程结论的状态（其余 no_remote / no_upstream / not_a_repo 计 skipped）。 */
const REMOTE_CONCLUSIONS = new Set(['behind', 'diverged', 'up_to_date', 'ahead'])

let timer: NodeJS.Timeout | null = null
/** 正在进行的那一轮。定时器与手动触发共用它，避免同一时间跑两遍。 */
let inFlight: Promise<AutoFetchSummary> | null = null
/**
 * 这一轮是否已经被要求取消。**每轮开始重置**，上一轮的取消不会误伤下一轮。
 *
 * 取消只拦「还没启动的仓库」：已经发出去的 fetch 让它跑完（与 check/apply 同一条
 * 语义——半路掐掉 git 子进程可能留下半完成状态）。没有它的话，关停时自动检查
 * 会把排队中的所有仓库逐个启动，服务退不掉。
 */
let cancelRequested = false
/**
 * 下一轮排定的触发时刻（ms）。只由 `startAutoFetch` / `stopAutoFetch` 管：
 * 没启动定时器（测试、构建、`buildApp` 注入 app 时）它就是 `null`。
 */
let nextRunAt: number | null = null

export interface AutoFetchSummary {
  at: string
  /** 参与本轮的项目数 */
  projects: number
  /** 其中真的问到了远程结论的（behind / up_to_date / ahead / diverged） */
  checked: number
  /** 没问成远程结论的常态（没有 remote / 没有上游 / 不是仓库） */
  skipped: number
  failed: number
}

/**
 * `GET /api/auto-fetch` 的形状：界面轮询它来判断「后台那一轮跑完了没有」。
 *
 * **为什么单独给一个轻量状态接口**：清单/详情的查询各有自己的参数与缓存，
 * 每 10 秒去重取它们既贵又会把整个页面刷一遍；而这里只有一个 `last.at`
 * 需要在变化时触发失效（见 `apps/web/src/features/updates/autoFetch.ts`）。
 */
export interface AutoFetchStatus {
  /** 最近完成的一轮；还没跑过为 null */
  last: AutoFetchSummary | null
  /** 现在是否有某一轮正在跑（定时器或手动触发共用） */
  running: boolean
  /** 下一轮排定的时刻（ISO）；没启动定时器 / 已停止时为 null */
  nextAt: string | null
}

let lastRun: AutoFetchSummary | null = null

/** 上一轮的结果，给接口显示用。 */
export function lastAutoFetch(): AutoFetchSummary | null {
  return lastRun
}

/**
 * 给 `GET /api/auto-fetch` 的完整状态。
 *
 * `last` 与 `/api/commands` 的 `lastAutoFetch` 是同一份摘要（`lastRun` 单例），
 * 所以两个接口不会各说各话。
 */
export function autoFetchStatus(): AutoFetchStatus {
  return {
    last: lastRun,
    running: inFlight !== null,
    nextAt: nextRunAt === null ? null : new Date(nextRunAt).toISOString(),
  }
}

/**
 * 跑一轮。
 *
 * **并发调用会共用同一轮**，不是各跑各的：定时器与「现在跑一轮」按钮很容易撞在
 * 一起（实测撞上过一次，2 个仓库跑出 4 条 fetch）。`Scheduler` 虽然保证了
 * 「同仓库不并发」，但两轮同时跑仍然会让每个仓库被 fetch 两次——纯粹浪费。
 */
export function runAutoFetch(db: DB): Promise<AutoFetchSummary> {
  if (inFlight) return inFlight
  inFlight = doAutoFetch(db).finally(() => {
    inFlight = null
  })
  return inFlight
}

/**
 * 请求取消正在跑的那一轮自动检查（关停流程用）。
 *
 * 返回 false = 当前没有在跑的轮次（调用方不用等）；true = 已标记取消，
 * 排队中的仓库不会再启动，已发出的 fetch 会跑完。
 */
export function cancelAutoFetch(): boolean {
  if (inFlight === null) return false
  cancelRequested = true
  return true
}

/** 现在有没有一轮自动检查在跑（活动视图 / 关停流程用，与 `autoFetchStatus().running` 同源）。 */
export function isAutoFetchRunning(): boolean {
  return inFlight !== null
}

async function doAutoFetch(db: DB): Promise<AutoFetchSummary> {
  // 新一轮：清掉上一轮留下的取消标记（取消只对当时那一轮生效）
  cancelRequested = false
  const startedAt = Date.now()
  const { concurrency } = readSettings(db)
  /*
    ## 自动检查的范围（第 2 批拍板）

    - **默认检查所有有 remote 的仓库**：不再按 `is_own` 跳过，也不拿库里的
      `remote_url` 当候选——那是导入那一刻的快照，用户后来 `git remote add`
      或换了 remote，库里不会知道。候选由每个仓库**实际的 git config**决定：
      有得抓就查，没 remote 的由 `analyze` 报 `no_remote` 并计入 skipped；
    - **暂停**（`paused`）与**归档**（`archived`）不参与自动检查；
    - 暂停/归档的仓库不进入本轮，也不占「projects」计数——它们不是这一轮的候选。
  */
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.path FROM projects p
       LEFT JOIN project_flags pf ON pf.project_id = p.id
       WHERE COALESCE(pf.paused, 0) = 0 AND COALESCE(pf.archived, 0) = 0
       ORDER BY p.id`,
    )
    .all() as { id: number; name: string; path: string }[]

  const summary: AutoFetchSummary = {
    at: new Date().toISOString(),
    projects: 0,
    checked: 0,
    skipped: 0,
    failed: 0,
  }

  const targets = rows
  summary.projects = targets.length
  logEvent('info', 'auto-fetch.round_started', { projects: targets.length })

  /*
    自动检查也是「关窗时还要等它收尾」的活动之一：注册一条，done 随每个仓库完成推进。
    固定 id：同一时间只有一轮（inFlight 合流），不需要区分。
  */
  const activity = startActivity({
    id: 'auto-fetch',
    kind: 'auto-fetch',
    label: '自动检查',
    total: targets.length,
    done: 0,
  })

  let roundFailed = false
  try {
    /*
      **有界 worker 池**，不是 Promise.all 一次把全部目标交给 scheduler。

      原来 Promise.all 会把所有 target 的 syncRepo 同时塞进 analyze 的排队队列：
      关停时 `cancelAutoFetch` 只能拦住「还没进 scheduler」的，而实际上全部都进去了，
      排队的那批照样会逐个启动，关窗就退不掉。池子大小取设置里的并发（与 scheduler
      上限同一个值），没拿到 worker 的仓库还留在队列里，取消时才拦得住。

      `analyze` 内部自己按仓库排队并限流，所以这里直接调 syncRepo 是对的
      ——但**不能**再套一层 scheduler.map，那会对同一个 path 自锁（见 README 的坑）。
    */
    const workerCount = Math.min(Math.max(1, concurrency), targets.length)
    let next = 0
    let done = 0
    const worker = async () => {
      while (true) {
        // 取消后不再启动排队的仓库；已经开跑的由下面的 await 跑完
        if (cancelRequested) return
        const index = next
        next += 1
        const row = targets[index]
        if (!row) return
        try {
          // 状态由 `syncRepo` 写（唯一入口）。label 进命令日志
          // ——用户要能看出这些进程是谁起的。
          const report = await syncRepo(db, row, { label: 'auto-fetch' })
          /*
            计数口径 = 面板上那句话的字面意思：
            - 有远程结论（behind / up_to_date / ahead / diverged）→ checked；
            - 带 error → failed；
            - 其余（no_remote / no_upstream / not_a_repo…）→ skipped。
            这样「projects = checked + skipped + failed」在 UI 上能对得上。
          */
          if (report.error) summary.failed += 1
          else if (REMOTE_CONCLUSIONS.has(report.status)) summary.checked += 1
          else summary.skipped += 1
        } catch {
          // 单个仓库炸了不该中断整轮；错误本身已经记进日志与 repo_state
          summary.failed += 1
        }
        done += 1
        activity.update({ done })
      }
    }
    await Promise.all(Array.from({ length: workerCount }, () => worker()))

    lastRun = summary
    return summary
  } catch (err) {
    roundFailed = true
    logEvent('error', 'auto-fetch.round_failed', {
      projects: targets.length,
      error: describeError(err),
      durationMs: Date.now() - startedAt,
    })
    throw err
  } finally {
    // 正常结束、取消、异常都要注销：否则活动视图会永远多一条「自动检查」，
    // 关停时的 waitForIdle 只能白等到超时
    activity.finish()
    /*
      一轮结束的汇总：正常/被取消都记（`round_finished` 是时间线的主锚点，info 级），
      被取消时额外记 `auto-fetch.cancelled` 并带上已处理数；`round_failed` 已经单独记过
      错误，就不再补一条容易误导的「完成」。
    */
    if (cancelRequested) {
      logEvent('info', 'auto-fetch.cancelled', {
        projects: targets.length,
        processed: summary.checked + summary.skipped + summary.failed,
        durationMs: Date.now() - startedAt,
      })
    }
    if (!roundFailed) {
      logEvent('info', 'auto-fetch.round_finished', {
        summary,
        durationMs: Date.now() - startedAt,
        cancelled: cancelRequested,
      })
    }
  }
}

/**
 * 离下一个整点 / 半点还有多久（毫秒）。
 *
 * 对齐的是**本地时间**的 :00 与 :30。实现是 `now % interval` 取补：地球上绝大多数
 * 时区偏移都是 15 分钟的整数倍，30 分钟一档因此正好落在 :00/:30 上（尼泊尔那种
 * +5:45 的会歪 15 分钟——那是个可以接受的小偏差，不值得为它引入时区库）。
 *
 * 纯函数，所以「对齐」这件事可以被逐条钉住（见 `test/auto-fetch.test.ts`）。
 * 恰好站在边界上时返回**整整一个间隔**：那一刻这一轮已经该跑了，下一轮在下一档。
 */
export function nextAlignedDelay(nowMs: number, intervalMs: number = INTERVAL_MS): number {
  return intervalMs - (nowMs % intervalMs)
}

/**
 * 下一轮自动 fetch 的**触发时刻**（ms）。
 *
 * 纯函数：`first` 为首轮（启动后固定等 30 秒），否则对齐到下一个本地 :00 / :30。
 * 把「算哪一刻」从定时器里单独拆出来，`GET /api/auto-fetch` 的 `nextAt` 才能
 * 被逐条钉住，而不必真的等 30 分钟。
 */
export function nextAutoFetchAt(
  nowMs: number,
  options: { first?: boolean; intervalMs?: number } = {},
): number {
  const { first = false, intervalMs = INTERVAL_MS } = options
  return nowMs + (first ? FIRST_DELAY_MS : nextAlignedDelay(nowMs, intervalMs))
}

/**
 * 启动定时同步。**重复调用只生效一次**（测试里会反复 bindSettings）。
 *
 * 节奏：启动 30 秒后跑一轮，之后每 :00 / :30 一轮。
 *
 * 三条与「用 setInterval 就行」不同的地方：
 *
 * 1. **首轮延迟 30 秒**：别和启动抢 I/O（建库、壳的 sidecar、首屏查询都在那一秒）。
 * 2. **递归 setTimeout 而不是 setInterval**：每轮都以「现在」重新算到下一档的距离，
 *    于是相位不会随着每轮耗时而漂。
 * 3. **合盖回来的补偿**：`setTimeout` 在休眠期间不走，醒来那一次会**晚到**——
 *    晚到也照样跑（这就是补跑），跑完再按当时的时间对齐。
 *    所以不需要另记「上次跑的时间」，比那套判断少一个可能出错的字段。
 */
export function startAutoFetch(db: DB): void {
  if (timer) return

  const tick = () => {
    // 不用在这里判「上一轮跑完没有」：`runAutoFetch` 自己会把并发调用合流
    void runAutoFetch(db).catch(() => {
      // doAutoFetch 内部已经逐个兜住了；这里只是不让定时器因为意外而中断
    })
  }

  /**
   * 定到 `atMs` 这一时刻；`nextRunAt` 与定时器是同时登记的，
   * 所以 `nextAt` 永远等于「这个定时器真的会响的那一刻」。
   */
  const arm = (atMs: number) => {
    nextRunAt = atMs
    timer = setTimeout(() => {
      tick()
      // 这一轮刚开始（不等它跑完），先把下一轮按此刻重新对齐到下一个 :00/:30；
      // 这样相位不会随着每轮耗时而漂
      arm(nextAutoFetchAt(Date.now()))
    }, Math.max(0, atMs - Date.now()))
    // 定时器不该拖住进程退出
    timer.unref?.()
  }

  // 首轮：启动 30 秒后
  arm(nextAutoFetchAt(Date.now(), { first: true }))
}

export function stopAutoFetch(): void {
  if (timer) clearTimeout(timer)
  timer = null
  nextRunAt = null
}

/**
 * 仅测试用：把模块级状态（定时器 / 正在跑的那一轮 / 上一轮结果）全部复位。
 *
 * 它们都是**模块级单例**：同一文件里的用例若共用上一轮结果，就无法断言
 * 「初始：还没跑过」。生产代码不调用它；`stopAutoFetch` 已经负责清掉定时器。
 */
export function resetAutoFetchForTests(): void {
  stopAutoFetch()
  inFlight = null
  cancelRequested = false
  lastRun = null
}
