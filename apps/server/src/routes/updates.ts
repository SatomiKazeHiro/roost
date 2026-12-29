import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  MAX_BATCH_IDS,
  VERDICT_LABEL,
  VERDICT_REASON,
  idParamSchema,
  type UpdateVerdict,
} from '@roost/core'
import type { DB } from '../db/index.ts'
import { describeError, logEvent } from '../lib/app-log.ts'
import { badRequest, notFound } from '../lib/errors.ts'
import { clearStatusCache, pull, type UpdateReport } from '../lib/git.ts'
import { syncRepo } from '../lib/sync.ts'
import { readSettings } from '../lib/settings.ts'
import { corsHeadersFor } from '../lib/origins.ts'
import { startActivity } from '../lib/activity.ts'
import {
  readBaseline,
  readPendingAlert,
  recordRewriteAlert,
  stateVerdict,
  writeRepoState,
  type RewriteAlertInput,
} from '../repos/repo-state.ts'
import {
  createTask,
  eventsSince,
  failTask,
  finish,
  getTask,
  listTasks,
  markDone,
  markFailed,
  markRunning,
  requestCancel,
  taskSnapshot,
  type Task,
} from '../lib/tasks.ts'

/**
 * 一次批量检查 / 更新最多几个仓库。
 *
 * 数字在 core 的 `limits.ts`：**前端也读它**（超过就在界面上说清「一次最多 N 个，
 * 先勾选一部分或收窄筛选」，而不是等一个 422「参数有误」）。原来是 server 这边
 * 一个私有常量，前端不知道，于是超限时用户只看到一句看不懂的错。
 *
 * 它不等于「能力上限」：check / apply 是后台任务 + SSE 进度 + 确认阈值，
 * 本来就为处理很多个设计的；这个数只是别让「随手一次点击」把整个清单都卷进去。
 */
const MAX_BATCH = MAX_BATCH_IDS
const SSE_POLL_MS = 150
/**
 * 心跳间隔。**必须发 `data:` 帧，不能发 `: ping` 注释帧**：
 * 注释帧是给中间代理和 EventSource 自己的重连机制看的，浏览器的 `message` 事件
 * 不会派发它，而前端的看门狗（`features/updates/taskStream.ts` 的
 * `SILENCE_TIMEOUT_MS`）只认消息帧——一个仓库的 fetch 慢过 75 秒就会被误判成
 * 「流死了」，然后扔掉一条好好的流。所以这里推一个没有状态语义的 `tick`。
 *
 * 它**不进任务的事件缓冲**（见下面 `streamEvents`）：心跳是传输层的事，
 * 不该被重连重放，也不该让缓冲随任务时长一起长。
 */
const SSE_HEARTBEAT_MS = 25_000
const SSE_TICK = '{"type":"tick"}'
/** 任务没了（服务端重启 / 被清扫）时推给客户端的那句话 */
const TASK_GONE_MESSAGE = '这次检查的任务已经不在了（服务端重启过？）。点「重新检查」重跑一次。'

const idsSchema = z.object({
  ids: z.array(z.number().int().positive()).max(MAX_BATCH).optional(),
})

const applySchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(MAX_BATCH),
})

/**
 * 更新模块。核心原则：**绝不自动更新**。
 * 检查可以批量跑，更新必须由用户勾选后触发，且只走 --ff-only。
 */
export const updateRoutes = (
  db: DB,
  /** `heartbeatMs` 只给测试用：25 秒的心跳没法在用例里等 */
  options: { heartbeatMs?: number } = {},
): FastifyPluginAsync => async (fastify) => {
  const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS

  /** 批量 fetch + 分析，逐仓库推进度 */
  fastify.post('/updates/check', async (req, reply) => {
    const body = idsSchema.parse(req.body ?? {})
    /*
      ## 检查范围（第 2 批拍板）

      - **默认检查所有有 remote 的仓库**——`is_own` 不再跳过任何项目；
      - **暂停**（`paused`）：auto-fetch 与**默认批量检查**跳过；手动点名（带 ids：
        行内 / 详情 / 重试）仍然检查；
      - **归档**（`archived`）：不参与任何批量检查（即使被显式点名也不查）；
      - 候选最终由 git 实际 remote 决定（有 remote 才有得查），不靠库里的
        `remote_url` 猜——`analyze` 读的是仓库自己的 config。
    */
    // 与 Agent 的 run_check 工具共用同一个入口（范围规则只写一份）
    const { task, skipped } = startCheckTask(db, body.ids)
    return reply.code(202).send({ ...taskSnapshot(task), skipped })
  })

  /** 勾选后 ff-only 更新，逐仓库串行 */
  fastify.post('/updates/apply', async (req, reply) => {
    const { ids } = applySchema.parse(req.body ?? {})
    // Agent 更新卡片点击后走的是同一个入口（starts 带可选收尾回调，用于回写卡片结果）
    const { task } = startApplyTask(db, ids)
    return reply.code(202).send(taskSnapshot(task))
  })

  /**
   * 「我已确认，继续」——**解除 rewritten/unrelated 告警的唯一入口**。
   *
   * 语义（docs/REVIEW.md §1）：
   * 1. 用户确认的是「我已经看过这次改写，允许继续」；
   * 2. 用告警里观察到的上游作为**新的基线**重新检查一次当前分支：
   *    - 通过（不再是被改写的）→ 告警标为已确认、基线推进到当时上游；
   *    - 上游又改写 / 当前分支没上游 / 网络失败 → 告警保留，返回 acknowledged=false，
   *      下一次点击仍然被闸门拦住。
   * 3. 只有这条接口会把告警从待确认变成已确认；sync / auto-fetch / 切分支都不会。
   *
   * 重新检查需要联网 fetch（确认后要拿到「当时的上游」并重算判决）。若网络失败，
   * 告警不会丢；用户重试即可。`report` 原样返回给调用方显示原因。
   */
  fastify.post('/projects/:id/confirm-rewrite', async (req) => {
    const { id } = req.params as { id: string }
    const projectId = idParamSchema.parse(id)
    const target = loadTargets(db, [projectId])[0]
    if (!target) throw notFound('项目')

    const alert = readPendingAlert(db, projectId)
    if (!alert) {
      logEvent('info', 'rewrite.confirmed', {
        projectId,
        name: target.name,
        acknowledged: true,
        alreadyConfirmed: true,
      })
      return { acknowledged: true, alreadyConfirmed: true, report: null }
    }

    // 确认要联网 fetch（可能很慢）：登记成一条活动，关窗确认与关停流程才看得见它
    const activity = startActivity({ kind: 'confirm', label: '确认改写' })
    try {
      let report: UpdateReport
      try {
        report = await syncRepo(
          db,
          { id: target.id, path: target.path, name: target.name },
          {
            label: 'confirm-rewrite',
            // 用告警观察到的上游作新基线；只有当前分支的上游作用域与它一致时才生效。
            baselineOverride: {
              remote: alert.remote,
              upstreamRef: alert.upstreamRef,
              sha: alert.observedSha,
            },
            acknowledgeAlert: true,
          },
        )
      } catch (err) {
        // 确认动作本身抛错（写库/分析异常）：记一条 warn，让「用户点了确认却没成」能查到
        logEvent('warn', 'rewrite.confirmed', {
          projectId,
          name: target.name,
          acknowledged: false,
          error: describeError(err),
        })
        throw err
      }
      clearStatusCache()
      const remaining = readPendingAlert(db, projectId)
      const acknowledged = remaining === null
      /*
        只有这条接口能把待确认告警变成已确认（或确认失败后保留）。成功 info、失败 warn：
        用户后续说「我明明点了确认」时，能从这里对出当时上游是不是又改写了。
      */
      logEvent(acknowledged ? 'info' : 'warn', 'rewrite.confirmed', {
        projectId,
        name: target.name,
        acknowledged,
        status: report.status,
        verdict: report.recommendation?.verdict ?? null,
        ...(report.error === null
          ? {}
          : { error: { kind: report.error.kind, message: report.error.message } }),
      })
      return { acknowledged, report }
    } finally {
      // 正常、异常都要注销：否则活动视图会留一条幽灵，关停时白等到超时
      activity.finish()
    }
  })

  /** 一次性拿任务快照（前端也可以只靠 SSE，这个用于断线重连后补状态） */
  fastify.get('/updates/:taskId', async (req) => {
    const { taskId } = req.params as { taskId: string }
    const task = getTask(taskId)
    if (!task) throw notFound('任务')
    return taskSnapshot(task)
  })

  /**
   * 进度流。EventSource 只能 GET，所以启动用 POST、订阅用 GET。
   *
   * **任务不存在时故意不回 404**：`EventSource` 读不到状态码，非 2xx 只会让它触发
   * 一次 `onerror`，前端分不清「服务端重启把内存里的任务丢了」和「网络抖了一下」，
   * 于是照原计划重连 3 次、再报「重连几次都没成功」——而那 3 次注定不会成功。
   * 这里改成一条**正常收尾**的流，把原因当作 `error` 事件推过去，面板直接显示
   * 「任务已经不在了，重新检查一次」。
   * （快照接口 `GET /updates/:taskId` 仍然回 404 —— 那是给普通 HTTP 调用方的。）
   */
  fastify.get('/updates/:taskId/events', async (req, reply) => {
    const { taskId } = req.params as { taskId: string }
    const task = getTask(taskId)
    if (!task) {
      await sendTaskGone(req.headers.origin, reply)
      return
    }

    const lastId = Number(req.headers['last-event-id'] ?? (req.query as { cursor?: string } | undefined)?.cursor ?? 0)
    await streamEvents(
      req.headers.origin,
      reply,
      task,
      Number.isFinite(lastId) ? lastId : 0,
      heartbeatMs,
    )
  })

  /*
    ## 任务中心

    批量检查 / 更新各自是后台任务，原来只有「一个任务 id」可用：没有列表、也没有取消，
    同页面再触发一次就把旧任务的进度顶掉。这里补上任务中心需要的两个入口，
    形状与 `/updates/:taskId` 完全一致（`taskSnapshot`），前端不用维护两套类型。
  */

  /** 最近的任务（新→旧，最多 20 条），含运行中与 TTL 内已结束的 */
  fastify.get('/tasks', async () => ({ tasks: listTasks().map(taskSnapshot) }))

  /**
   * 取消任务。排队中的项立即标 cancelled，正在跑的项跑完；任务最终以
   * `status='cancelled'` 收尾（SSE 的 finished 事件带 `cancelled: true`）。
   *
   * 任务不存在 → 404；已经结束的任务原样返回 200（取消晚到一步不是错误，
   * 界面据此刷新成真实终态即可）。
   */
  fastify.post('/tasks/:taskId/cancel', async (req) => {
    const { taskId } = req.params as { taskId: string }
    const task = requestCancel(taskId)
    if (!task) throw notFound('任务')
    return { task: taskSnapshot(task) }
  })
}

interface Target {
  id: number
  name: string
  path: string
  /** 来自 `project_flags`（COALESCE 成 0）；暂停自动检查 */
  paused: number
  /** 来自 `project_flags`；归档（不参与任何批量动作） */
  archived: number
}

const TARGET_SELECT = `SELECT p.id, p.name, p.path,
  COALESCE(pf.paused, 0) AS paused, COALESCE(pf.archived, 0) AS archived
  FROM projects p LEFT JOIN project_flags pf ON pf.project_id = p.id`

function loadTargets(db: DB, ids: number[]): Target[] {
  if (ids.length === 0) return []
  const rows = db
    .prepare(`${TARGET_SELECT} WHERE p.id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids) as Target[]

  const byId = new Map(rows.map((r) => [r.id, r]))
  // 按请求顺序返回，前端的勾选顺序才有意义
  return ids.map((id) => byId.get(id)).filter((t): t is Target => Boolean(t))
}

/**
 * 这一轮检查打哪些项目（第 2 批口径）。
 *
 * - **不再按 `is_own` 跳过**：自己的项目一样可能有人协作 / 更新，默认全部检查；
 * - 暂停（`paused`）只挡 auto-fetch 与**默认批量检查**（不传 ids）；显式点名
 *   （行内「联网同步」、详情页、任务中心重试）仍然检查——这就是「暂停」与
 *   「归档」的区别；
 * - 归档（`archived`）不参与任何批量检查，即使被显式点名也跳过。
 *
 * 返回 `skipped` 是为了**不静默少查**：用户点「检查更新」后必须看得到哪些
 * 项目因为暂停/归档没被带上。
 */
function pickTargets(
  db: DB,
  ids: number[] | undefined,
): { targets: Target[]; skipped: string[] } {
  const all = ids ? loadTargets(db, ids) : loadAll(db)
  if (ids) {
    const targets = all.filter((t) => t.archived !== 1)
    return {
      targets,
      skipped: all
        .filter((t) => t.archived === 1)
        .map((t) => `${t.name}（已归档，不参与批量检查）`),
    }
  }
  const targets = all.filter((t) => t.archived !== 1 && t.paused !== 1)
  return {
    targets,
    skipped: all
      .filter((t) => t.archived === 1 || t.paused === 1)
      .map(
        (t) =>
          `${t.name}（${t.archived === 1 ? '已归档' : '已暂停自动检查'}，不参与默认批量检查）`,
      ),
  }
}

function loadAll(db: DB): Target[] {
  return db.prepare(`${TARGET_SELECT} ORDER BY p.id`).all() as Target[]
}

/**
 * 启动一条批量检查任务（POST /api/updates/check 与 Agent 的 run_check 共用）。
 * 后台跑，立刻返回任务；范围规则见 pickTargets。
 */
export function startCheckTask(
  db: DB,
  ids?: number[],
): { task: Task; skipped: string[] } {
  const { targets, skipped } = pickTargets(db, ids)
  if (targets.length === 0) {
    throw badRequest(
      skipped.length > 0
        ? `没有可检查的项目：${skipped.length} 个被跳过（${skipped[0]}…）`
        : '没有可检查的项目',
    )
  }
  const task = createTask(
    'check',
    targets.map((t) => ({ id: t.id, name: t.name })),
    { skipped: skipped.length },
  )
  void runCheck(db, task, targets).catch((err: unknown) => {
    failTask(task, err instanceof Error ? err.message : '检查失败')
  })
  return { task, skipped }
}

export interface StartApplyOptions {
  /** 任务收尾（无论成功、失败还是取消）后回调一次：Agent 卡片用它把四类结果回写消息 */
  onFinished?: (task: Task) => void
}

/**
 * 启动一条 ff-only 更新任务（POST /api/updates/apply 与 Agent 更新卡片共用）。
 * 归档不参与批量更新；暂停仍可手动更新（用户显式点名）。
 */
export function startApplyTask(
  db: DB,
  ids: number[],
  options: StartApplyOptions = {},
): { task: Task; excluded: number } {
  const all = loadTargets(db, ids)
  const found = all.filter((t) => t.archived !== 1)
  if (found.length === 0) {
    throw badRequest(
      all.length > 0 ? '这些项目都已归档，不参与批量更新；恢复后再更新' : '这些项目都不在清单里',
    )
  }
  const task = createTask(
    'apply',
    found.map((t) => ({ id: t.id, name: t.name })),
    // 归档的项目不参与批量更新：把被排除的数量一并记进 task.created，避免「怎么少了几个」
    { skipped: all.length - found.length },
  )
  void runApply(db, task, found)
    .catch((err: unknown) => {
      failTask(task, err instanceof Error ? err.message : '更新失败')
    })
    .finally(() => {
      options.onFinished?.(task)
    })
  return { task, excluded: all.length - found.length }
}

/**
 * 「别拉」的两种判决要给用户一个说得通的理由，并且**禁止执行**。
 *
 * 只有这两种：`rewritten`（作者 force push 改写了历史）与 `unrelated`（作者删库重建）。
 * 它们的表象都是 `behind`（本地 refs 只看到「落后 N 个」），所以必须靠判决拦，
 * 光看状态拦不住。返回 null = 可以照常 pull。
 */
function refuseReason(
  last: { verdict: UpdateVerdict } | null,
  alert: { verdict: 'rewritten' | 'unrelated' } | null,
): string | null {
  /*
    待确认告警优先：它一旦产生就必须由用户点「我已确认，继续」解除，
    即使当前分支切到了别的地方、last.verdict 看起来是安全的，也不能放行。
  */
  if (alert) {
    return `有待确认的改写告警（${VERDICT_LABEL[alert.verdict]}）：${VERDICT_REASON[alert.verdict]}请先打开详情点「我已确认，继续」`
  }
  if (!last) return null
  if (last.verdict !== 'rewritten' && last.verdict !== 'unrelated') return null
  return `上次检查的结论是「${VERDICT_LABEL[last.verdict]}」：${VERDICT_REASON[last.verdict]}`
}

async function runCheck(db: DB, task: Task, targets: Target[]) {
  const reports: UpdateReport[] = []

  /*
    **有界 worker 池**，并发取设置里的 `concurrency`（默认 4）。

    为什么不再用 `Promise.all(targets.map(...))`：那样会在同一刻把**所有**仓库交给
    `analyze` 的排队队列——虽然真正在跑的仍受 scheduler 并发限制，但「还没轮到」的
    那些已经进了队列，取消时拦不住：关停时取消后它们照样会逐个启动，服务退不掉。
    改成池子后，只有拿到 worker 的仓库才会开始，其余留在 `next` 指向的队列里；
    取消请求一到，worker 在取下一个之前就会退出。

    `analyze` 内部仍按仓库排队并限流（必须走 lib/git.ts 的入口，否则会落到 core 的
    defaultScheduler，「同仓库串行」与设置里的并发上限都会失效）；这里**不能**再套
    scheduler.map，那会对同一个 path 自锁。

    进度：拿到 worker 的仓库立刻 markRunning。这与原来 `onStart` 的差别是——
    `onStart` 在真正拿到 scheduler 并发许可时才标「检查中」，而池子里最多只有
    `concurrency` 个 worker，不会出现「200 行一起变成检查中」的欺骗性进度。
  */
  const { concurrency } = readSettings(db)
  let next = 0
  const worker = async () => {
    while (true) {
      // 取消后不再启动排队的仓库；已开始的由下面的 await 跑完
      if (task.cancelRequested) return
      const index = next
      next += 1
      const target = targets[index]
      if (!target) return
      /*
        取任务与 markRunning 之间没有 await，正常不会撞上取消；但 markRunning 仍会
        拒绝已作废的项（返回 false），此时跳过它、不把取消后的项重新启动。
      */
      if (!markRunning(task, target.id)) continue
      try {
        /*
          上次见过的上游 SHA 从库里读（`upstream_baselines` / `repo_state`）——
          core 不认识数据库。
          没有它，「作者 force push 改写了历史」是判不出来的。

          状态的写入在 `syncRepo` 里（唯一入口，见 docs/软件定位.md §2）；
          这里只负责「这一行轮到它了」与「它跑完 / 失败了」。
        */
        const report = await syncRepo(db, target, { label: 'check' })
        /*
          只有 markDone 真的生效才计入汇总。若这一项在跑的过程中被作废（正常不会：
          requestCancel 只动 pending），它已计入 cancelled，不能再重复算进 behind 等桶。
        */
        if (markDone(task, target.id, report)) reports.push(report)
      } catch (err) {
        const message = err instanceof Error ? err.message : '检查失败'
        markFailed(task, target.id, message)
      }
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), targets.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  const all = reports
  /*
    桶要互斥，不然面板上「N 个没法检查」会和其它桶重复计数。

    四个 COUNTED 桶只收「真正问到了远程结论」的状态。其余项分成两类：
    - 带 `report.error` 的：fetch 断网 / 认证过期 / 超时 / 路径不对……这些是
      **检查失败**，必须进 failed。以前它们被 `!COUNTED` 一把算进 skipped，
      于是 failed 只数「抛异常」的项，一次断网检查在汇总里看起来像被跳过；
    - 没有 error 的：no_remote / no_upstream / not_a_repo 这类常态，才是 skipped。
    抛异常（连 report 都没产出来）的同样进 failed；它不在 reports 里，不会重复计数。
  */
  const COUNTED = new Set(['behind', 'diverged', 'up_to_date', 'ahead'])
  const failedReports = all.filter((r) => r.error !== null).length
  const thrown = task.items.filter((i) => i.state === 'failed').length
  finish(
    task,
    {
      behind: all.filter((r) => r.status === 'behind').length,
      upToDate: all.filter((r) => r.status === 'up_to_date').length,
      ahead: all.filter((r) => r.status === 'ahead').length,
      diverged: all.filter((r) => r.status === 'diverged').length,
      skipped: all.filter((r) => !COUNTED.has(r.status) && r.error === null).length,
      failed: failedReports + thrown,
    },
    // 取消请求在循环里被处理过就以 cancelled 收尾（summary.cancelled 由 finish 补）
    { cancelled: task.cancelRequested },
  )
  clearStatusCache()
}

async function runApply(db: DB, task: Task, targets: Target[]) {
  const summary = { updated: 0, upToDate: 0, skipped: 0, failed: 0, commits: 0 }

  // 逐个串行：pull 会写工作区，同时拉多个仓库容易互相干扰，也不好看
  for (const target of targets) {
    /*
      每次迭代前检查取消：当前仓库会完整跑完（pull 已经动过工作区，不能半路丢下），
      但从下一个仓库开始不再执行；还没轮到的项已由 requestCancel 标成 cancelled。
    */
    if (task.cancelRequested) break
    if (!markRunning(task, target.id)) continue
    try {
      /*
        **服务端也复查一次判决**（前端禁掉勾选只是建议，直接打这个接口绕得过去）。
        判决早就落在 `repo_state` 里，读它不用多跑任何 git 命令。
        这一步拦的是「作者 force push 改写了历史」与「作者删库重建」——
        它们的表象恰恰是 `behind`，只看状态是拦不住的。
      */
      const refuse = refuseReason(stateVerdict(db, target.id), readPendingAlert(db, target.id))
      if (refuse) {
        markDone(task, target.id, {
          outcome: 'skipped',
          newCommits: 0,
          status: 'diverged',
          reason: refuse,
          error: null,
          summary: `跳过：${refuse}`,
        })
        summary.skipped += 1
        // **不写 repo_state**：这一步没联网、没读到任何新事实。
        // 写一行会把「上次检查」的时间与状态换成一次并没发生过的检查。
        continue
      }

      // 走 lib/git.ts 的 pull()（它带 server 的 scheduler）而不是裸 pullRepo，
      // 否则同一个仓库的 pull 会与状态查询并发。
      //
      // 第二个参数是**基线**：上面那道闸读的是「上次检查的结论」，而检查到点更新
      // 之间作者可能刚好 force push——那种情况本地 HEAD 仍是新历史的祖先，
      // `pull --ff-only` 会安静快进。基线交给 pull：它先 fetch（只动 refs/remotes/*）、
      // 比对、确认没被改写才动工作区。
      //
      // 第三个参数是项目 id：基线闸那次 fetch 也要按项目换传输方式，
      // 走通的那条同样要记住（与「检查」共用一处口径，见 lib/git.ts）。
      const result = await pull(target.path, {
        projectId: target.id,
        storedBaseline: readBaseline(db, target.id),
        pendingAlert: readPendingAlert(db, target.id),
      })
      /*
        拉前基线闸发现的改写（检查之后、点更新之前作者刚好 force push）：
        除了这一次跳过，还要落一条待确认告警——否则下一次检查又会拿新上游当基线，
        闸门在下一次点击时就悄悄松开了。告警只由「我已确认，继续」解除。
      */
      if (result.rewrite) {
        const seed: RewriteAlertInput = {
          remote: result.rewrite.baseline.remote,
          upstreamRef: result.rewrite.baseline.upstreamRef,
          baselineSha: result.rewrite.baseline.sha,
          observedSha: result.rewrite.observedSha,
          verdict: result.rewrite.verdict,
        }
        recordRewriteAlert(db, target.id, seed)
      }
      /*
        ## 拉完立刻再同步一次（`update = sync + ff-only` 的后半句）

        旧实现在这里写一行「ahead/behind 与推荐都是 null」的记录，理由是
        「pull 之后不重新算推荐」。后果是**更新完的半小时里清单没有数字**：
        「刚刚拉过」确实不该给旧结论，但也不该给空白——这一刻真正的答案
        （已是最新、落后 0）**本地就能算**，而 `repo_state` 只用一行表达当前状态，
        空白看起来就是「没查过」。

        所以：更新完就再 sync 一次（fetch 刚跑过，这次几乎零成本）。

        **`skipped` 仍然什么都不写**：它没联网、没动工作区、也没得出远程结论，
        写进去只会把「上次检查」换成一次并没发生过的检查（这条踩过，见 git log）。
        `failed` 写失败原因——失败归因本来就要留档，而 `writeRepoState` 里不合格的
        尝试只写 `attempt_at`/`error`，不会覆盖上一次的好结论。
      */
      if (result.outcome === 'updated' || result.outcome === 'already_up_to_date') {
        await syncRepo(db, target, { label: 'update' })
      } else if (result.outcome === 'failed') {
        writeRepoState(db, target.id, {
          status: 'error',
          ahead: null,
          behind: null,
          incoming: [],
          outgoing: [],
          tags: [],
          recommendation: null,
          upstreamSha: null,
          error: result.error,
        })
      }
      markDone(task, target.id, result)

      /*
        **四种 outcome 各有一个明确的桶**，不用「不是成功就算失败」那种兜底：
        skipped 既不是成功也不是失败，混进任何一边都会让汇总说假话。
        类型上已经穷尽；default 只防运行期漏进来的未知值——宁可算失败，
        也不能让一条没归类的更新结果悄悄变成成功。
      */
      switch (result.outcome) {
        case 'updated':
          summary.updated += 1
          summary.commits += result.newCommits
          break
        case 'already_up_to_date':
          summary.upToDate += 1
          break
        case 'skipped':
          summary.skipped += 1
          break
        case 'failed':
          summary.failed += 1
          break
        default: {
          const unexpected: never = result.outcome
          void unexpected
          summary.failed += 1
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败'
      markFailed(task, target.id, message)
      summary.failed += 1
    }
  }

  finish(task, summary, { cancelled: task.cancelRequested })
  clearStatusCache()
}

/**
 * 把进度推成一条 SSE 流。
 *
 * `origin` 是浏览器带的 `Origin`，用来自己补 CORS 头——**这一步不能省**：
 * 头部是直接写在 `reply.raw` 上的，等于绕开了 Fastify 的发送通道，`@fastify/cors`
 * 在钩子里设的头一个都到不了线上。后果只在**跨源**时才现形：浏览器里开发走 vite
 * 代理（同源）一切正常，而桌面壳里页面的来源是 `http://tauri.localhost`（dev 形态
 * 是 web 端口那个来源）、API 在 `127.0.0.1:36379`，跨源且响应里没有
 * `access-control-allow-origin` → 浏览器直接判这条连接失败 → 客户端四次
 * `onerror` 之后报「进度流断了，重连几次都没成功」，而同一页面的其它接口全好。
 */
async function streamEvents(
  origin: string | undefined,
  reply: FastifyReply,
  task: Task,
  startCursor: number,
  heartbeatMs: number,
) {
  reply.raw.writeHead(200, sseHeaders(origin))

  let cursor = startCursor
  let lastBeat = Date.now()
  // 客户端断开（关标签页 / 断网 / 代理掐断）时把这个置上，循环立刻退出。
  // 没有它的话，这个 150ms 的轮询会一直空转到任务结束——白烧 CPU，
  // 而且 Ctrl-C 关服务时 Fastify 要等这条永不结束的「活跃请求」，
  // 进程迟迟退不掉。
  let clientGone = false
  const onClose = () => {
    clientGone = true
  }
  reply.raw.on('close', onClose)

  try {
    while (!clientGone) {
      const { events, cursor: next } = eventsSince(task, cursor)
      cursor = next
      for (const payload of events) reply.raw.write(`data: ${payload}\n\n`)

      if (task.status !== 'running') {
        // 收尾时把剩下的一次性刷出去
        const tail = eventsSince(task, cursor)
        for (const payload of tail.events) reply.raw.write(`data: ${payload}\n\n`)
        reply.raw.write('data: {"type":"closed"}\n\n')
        reply.raw.end()
        return
      }

      if (Date.now() - lastBeat > heartbeatMs) {
        lastBeat = Date.now()
        // 心跳写成事件而不是 `: ping`：注释帧不派发 message，前端看门狗看不见
        // （见上面 `SSE_HEARTBEAT_MS` 那段）。顺带它也替代理保了活。
        reply.raw.write(`data: ${SSE_TICK}\n\n`)
      }

      await sleep(SSE_POLL_MS)
    }
  } catch {
    // 客户端断开：正常路径，不是错误
  } finally {
    reply.raw.off('close', onClose)
    if (!reply.raw.writableEnded) reply.raw.end()
  }
}

/**
 * 任务没了：给一条**正常收尾**的流，把原因当 `error` 事件说清楚。
 *
 * 为什么不回 404：见上面路由那段注释（`EventSource` 读不到状态码，404 在客户端
 * 眼里和断网一模一样，只会换来三次注定失败的重连）。
 */
async function sendTaskGone(origin: string | undefined, reply: FastifyReply) {
  reply.raw.writeHead(200, sseHeaders(origin))
  reply.raw.write(`data: ${JSON.stringify({ type: 'error', message: TASK_GONE_MESSAGE })}\n\n`)
  reply.raw.write('data: {"type":"closed"}\n\n')
  reply.raw.end()
}

/**
 * SSE 的响应头。**头部是直接写给 `reply.raw` 的**，绕开了 Fastify 的发送通道，
 * 所以 `@fastify/cors` 设的头到不了线上——CORS 头必须按同一份白名单自己补，
 * 否则跨源的 `EventSource` 会被浏览器直接判失败（理由见 `streamEvents` 的注释）。
 */
function sseHeaders(origin: string | undefined): Record<string, string> {
  return {
    ...corsHeadersFor(origin),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
