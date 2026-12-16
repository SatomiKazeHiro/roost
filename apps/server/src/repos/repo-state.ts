import {
  REMOTE_CHECK_STATUSES,
  type RewriteAlert,
  type UpdateStatus,
  type UpdateVerdict,
} from '@git-nest/core'
import {
  sameScope,
  type UpdateReportEntry,
  type UpstreamBaseline,
} from '@git-nest/core/git'
import type { DB } from '../db/index.ts'
import type { UpdateReport } from '../lib/git.ts'

/**
 * 每个仓库一行的「当前状态」（主体业务表）。见 `docs/软件定位.md` §3：
 *
 * > 一个仓库在主体表里只有一行，那一行就是它此刻的全部结论。
 *
 * 三条规矩，读这个文件时先记住：
 *
 * 1. **只有 `sync()` 会写它**（`lib/sync.ts`），所以「谁改了这个仓库的状态」永远
 *    只有一个答案。别在别处 `UPDATE repo_state`。
 *
 *    **唯一的一个删除口是 `clearRepoState()`**，而且只有一种场景会用到：项目被
 *    重新指到了另一个目录（改了 `path`）。那时候这一行描述的是**旧目录那个仓库**，
 *    留着它就是把别人的结论挂在这个项目上——所以不是写个空值，是删掉。
 * 2. **合格的同步才覆盖结论**。失败的尝试只写 `attempt_at` / `error`——一次断网
 *    不该把上次的好结论擦成「没查过」（那是最容易让人误判的方向）。
 * 3. **`incoming` 只留前几条**：这张表是当前状态，不是提交列表的存档。要给用户看
 *    更多，走「展开时再读」那条路，别把 50 条塞进每一行。
 */

/** 行内显示够用几条提交。多存的唯一后果是每行都变肥。 */
export const INCOMING_KEEP = 4

/** 一次同步算出来的、只属于**远程**的那些事实（本地事实现场读，不入库）。 */
export interface RepoState {
  projectId: number
  /** 最近一次**合格**同步的时间：界面上的「上次检查」与新鲜度都用它 */
  checkedAt: string
  status: UpdateStatus
  ahead: number | null
  behind: number | null
  /** 「推不推荐更新」的结论；null = 没算出来（没查过 / 这次出错） */
  verdict: UpdateVerdict | null
  /** 此刻是不是确实有东西可拉（safe 且落后） */
  canPull: boolean
  /** 这次看到的上游 SHA —— 下次判「作者改写历史」的基线 */
  upstreamSha: string | null
  /** 要拉进来的前 {@link INCOMING_KEEP} 条 */
  incoming: UpdateReportEntry[]
  /** 最近一次**尝试**（成功或失败）的时间 */
  attemptAt: string
  /** 最近一次尝试得出的状态（失败时是 error / no_remote…，与 status 是两件事） */
  attemptStatus: UpdateStatus
  /** 最近一次尝试的失败原因（原样存 JSON，读出来是 unknown）；null = 没失败 */
  error: string | null
}

/** 写入 `repo_state` 时的附加动作（确认告警时用）。 */
export interface WriteRepoStateOptions {
  /**
   * 这一次同步来自用户点「我已确认，继续」：若结果不再是被改写的，
   * 可以把告警标成已确认并推进基线；否则照常保留告警。
   */
  acknowledgeAlert?: boolean
}

/** 落一条 / 更新一条待确认告警所需的最小事实。 */
export interface RewriteAlertInput {
  remote: string
  upstreamRef: string
  baselineSha: string | null
  observedSha: string
  verdict: 'rewritten' | 'unrelated'
}

interface AlertRow {
  project_id: number
  remote: string
  upstream_ref: string
  baseline_sha: string | null
  observed_sha: string
  verdict: string
  detected_at: string
  acknowledged_at: string | null
  acknowledged_sha: string | null
}

interface Row {
  project_id: number
  checked_at: string
  status: string
  ahead: number | null
  behind: number | null
  verdict: string | null
  can_pull: number
  upstream_sha: string | null
  incoming: string
  attempt_at: string
  attempt_status: string
  error: string | null
}

/**
 * 把一次同步的结果写进「当前状态」。
 *
 * 合格状态（`REMOTE_CHECK_STATUSES`：up_to_date / behind / ahead / diverged）覆盖
 * 全部结论；其余（error / no_remote / no_upstream / not_a_repo…）**只**记尝试与错误。
 * 没有旧行时也会落一行——「这个仓库从没成功同步过、最近一次为什么失败」本身是信息。
 */
export function writeRepoState(
  db: DB,
  projectId: number,
  report: UpdateReport,
  at = new Date().toISOString(),
  options: WriteRepoStateOptions = {},
): void {
  const qualified = (REMOTE_CHECK_STATUSES as readonly string[]).includes(report.status)
  const error = report.error ? JSON.stringify(report.error) : null
  const verdict = report.recommendation?.verdict ?? null
  const blockedVerdict = verdict === 'rewritten' || verdict === 'unrelated'

  if (qualified) {
    db.prepare(
      `INSERT INTO repo_state
         (project_id, checked_at, status, ahead, behind, verdict, can_pull,
          upstream_sha, incoming, attempt_at, attempt_status, error)
       VALUES (@projectId, @at, @status, @ahead, @behind, @verdict, @canPull,
               @upstreamSha, @incoming, @at, @status, @error)
       ON CONFLICT(project_id) DO UPDATE SET
         checked_at   = excluded.checked_at,
         status       = excluded.status,
         ahead        = excluded.ahead,
         behind       = excluded.behind,
         verdict      = excluded.verdict,
         can_pull     = excluded.can_pull,
         upstream_sha = excluded.upstream_sha,
         incoming     = excluded.incoming,
         attempt_at     = excluded.attempt_at,
         attempt_status = excluded.attempt_status,
         error          = excluded.error`,
    ).run({
      projectId,
      at,
      status: report.status,
      ahead: report.ahead,
      behind: report.behind,
      verdict: report.recommendation?.verdict ?? null,
      canPull: report.recommendation?.canPull ? 1 : 0,
      upstreamSha: report.upstreamSha,
      incoming: JSON.stringify(report.incoming.slice(0, INCOMING_KEEP)),
      error,
    })

    /*
      ## 告警与基线：只有「确认」能清掉 rewritten/unrelated

      - rewritten / unrelated：落待确认告警，**不推进基线**。下一轮 sync 会继续用
        告警里记的旧基线，所以不会自清；
      - 其它合格结果：
        * 有告警且不是确认动作：保留告警、不推进基线（切到别的分支时也不会偷偷
          把告警清掉，也不会把当前分支的基线写掉）；
        * 确认动作：告警作用域若与当前分支不同，先把旧作用域的基线推进到观察值；
          再推进当前作用域基线、把告警标成已确认；
        * 没有告警：按当前作用域推进基线。
    */
    if (blockedVerdict) {
      const pending = readPendingAlert(db, projectId)
      /*
        ## 确认 unrelated 的那一刻

        `unrelated` 不会因为基线推进而变成 safe（两边历史就是没有共同祖先，git 也不能
        fast-forward）。用户点「我已确认，继续」后，用告警观察到的上游当基线重算，
        结论仍然是 unrelated——但这是**同一个已被确认的事件**，不能再次落待确认告警，
        否则用户永远确认不完。判据很窄：确认动作 + 无待确认告警 + 当前作用域与基线
        等于告警观察值 + baselineStillPresent 为真（没有被再次改写）。
        这时把告警标成已确认、基线推进到当前上游；repo_state 的 verdict 仍是
        unrelated（更新闸继续挡住无法 ff 的拉取，只解除「待确认」这道闸）。
      */
      if (
        options.acknowledgeAlert &&
        pending &&
        verdict === 'unrelated' &&
        report.baseline &&
        sameScope(report.baseline, pending) &&
        report.baseline.sha === pending.observedSha &&
        report.baselineStillPresent === true
      ) {
        const sha = report.upstreamSha ?? pending.observedSha
        acknowledgeAlert(db, projectId, at, sha)
        if (
          report.upstreamRemote &&
          report.upstreamRef &&
          report.upstreamRemote !== '.'
        ) {
          writeBaseline(
            db,
            projectId,
            { remote: report.upstreamRemote, upstreamRef: report.upstreamRef, sha },
            at,
          )
        }
        return
      }

      /*
        ## 已确认过的 unrelated 状态在后续轮次里延续

        用户确认后基线已推进到当前上游；下一轮检查仍会判 unrelated（没有共同祖先），
        但基线还在新上游里（baselineStillPresent=true）且作用域一致——这不是新的改写，
        不再弹告警；把基线跟着上游推进即可。上游再次被改写时 baseline 不在新历史里，
        判决会先变成 rewritten，走下面的新告警路径。
      */
      if (
        !options.acknowledgeAlert &&
        verdict === 'unrelated' &&
        report.baseline &&
        report.baselineStillPresent === true
      ) {
        const acked = readAcknowledgedAlert(db, projectId)
        if (acked && sameScope(acked, report.baseline)) {
          const sha = report.upstreamSha ?? report.baseline.sha
          if (
            report.upstreamRemote &&
            report.upstreamRef &&
            report.upstreamRemote !== '.'
          ) {
            writeBaseline(
              db,
              projectId,
              { remote: report.upstreamRemote, upstreamRef: report.upstreamRef, sha },
              at,
            )
          }
          updateAcknowledgedSha(db, projectId, sha)
          return
        }
      }

      const scope =
        report.baseline
          ? { remote: report.baseline.remote, upstreamRef: report.baseline.upstreamRef }
          : report.upstreamRemote && report.upstreamRef && report.upstreamRemote !== '.'
            ? { remote: report.upstreamRemote, upstreamRef: report.upstreamRef }
            : null
      if (scope && report.upstreamSha) {
        recordRewriteAlert(
          db,
          projectId,
          {
            remote: scope.remote,
            upstreamRef: scope.upstreamRef,
            baselineSha: report.baseline?.sha ?? null,
            observedSha: report.upstreamSha,
            verdict: verdict as 'rewritten' | 'unrelated',
          },
          at,
        )
      }
      return
    }

    const pending = readPendingAlert(db, projectId)
    if (pending && !options.acknowledgeAlert) {
      // 告警还在：不推进基线、不清告警。repo_state 的结论仍照常更新
      //（例如切到 feature 后它是 safe；attention / 更新闸由告警单独兜住）。
      return
    }

    if (pending && options.acknowledgeAlert) {
      // 用户确认时若已切到别的分支：旧作用域的基线推进到当时观察到的上游，
      // 之后切回那条分支不会立刻又报改写。
      if (
        report.upstreamRemote &&
        report.upstreamRef &&
        (pending.remote !== report.upstreamRemote ||
          pending.upstreamRef !== report.upstreamRef)
      ) {
        writeBaseline(
          db,
          projectId,
          {
            remote: pending.remote,
            upstreamRef: pending.upstreamRef,
            sha: pending.observedSha,
          },
          at,
        )
      }
      const samePendingScope = Boolean(
        report.upstreamRemote &&
          report.upstreamRef &&
          report.upstreamRemote === pending.remote &&
          report.upstreamRef === pending.upstreamRef,
      )
      acknowledgeAlert(
        db,
        projectId,
        at,
        samePendingScope ? (report.upstreamSha ?? pending.observedSha) : pending.observedSha,
      )
    }

    if (
      report.upstreamSha &&
      report.upstreamRemote &&
      report.upstreamRef &&
      report.upstreamRemote !== '.'
    ) {
      writeBaseline(
        db,
        projectId,
        {
          remote: report.upstreamRemote,
          upstreamRef: report.upstreamRef,
          sha: report.upstreamSha,
        },
        at,
      )
    }
    return
  }

  /*
    不合格的一次：**结论一个字都不动**，只记「什么时候试过、为什么没成」。
    目标行还不存在时补一行骨架（status 取这次的），
    这样界面能说清「这个仓库从没同步成功过」而不是「它在清单里但没有状态」。
  */
  db.prepare(
    `INSERT INTO repo_state
       (project_id, checked_at, status, ahead, behind, verdict, can_pull,
        upstream_sha, incoming, attempt_at, attempt_status, error)
     VALUES (@projectId, @at, @status, NULL, NULL, NULL, 0, NULL, '[]', @at, @status, @error)
     ON CONFLICT(project_id) DO UPDATE SET
       attempt_at     = excluded.attempt_at,
       attempt_status = excluded.attempt_status,
       error          = excluded.error`,
  ).run({ projectId, at, status: report.status, error })
}

/**
 * 把一个项目的「当前状态」整行删掉。**只在项目被重新指到另一个目录时调用**
 * （`PATCH /projects/:id` 真的改了 `path` 的那一刻）。
 *
 * 为什么是删而不是写个空结论：这一行描述的是**旧目录那个仓库**——检查时间、判决、
 * 基线 SHA、待拉的提交，全都属于另一个目录。留着它，界面上就会出现「这个目录
 * 25 分钟前联网查过」这种不成立的话（详情卡的时间来自旧目录，事实却是现读新目录的），
 * 清单那一列也会继续显示旧仓库的 `↓22`。删掉之后界面说的是「没查过」——那才是真的。
 *
 * 顺带把 `upstream_sha` 那条基线也一起清掉了，这是必要的：旧基线指向另一个仓库，
 * 拿它去判「作者改写历史」会得出无意义的结论（详见 `readBaselinePresence` 对
 * 未知 SHA 的处理）。
 *
 * 别在别处调用它。规矩没变：**结论只有 `sync()` 写**，这里是唯一允许删的入口。
 */
export function clearRepoState(db: DB, projectId: number): void {
  db.prepare('DELETE FROM repo_state WHERE project_id = ?').run(projectId)
  // 重新指路 = 换了一本账：旧目录的作用域基线、待确认告警一起清掉。
  // （分支切换 / 换 remote 不走这里——那时告警必须保留到用户确认。）
  db.prepare('DELETE FROM upstream_baselines WHERE project_id = ?').run(projectId)
  db.prepare('DELETE FROM rewrite_alerts WHERE project_id = ?').run(projectId)
}

/**
 * 按作用域存的基线（fetch 前选基线用；详见 core 的 `upstream.ts`）。
 * 与旧的 `repo_state.upstream_sha` 不同：这条只在 remote + upstreamRef 都一致时生效。
 */
export function readBaseline(db: DB, projectId: number): UpstreamBaseline | null {
  const row = db
    .prepare('SELECT remote, upstream_ref, sha FROM upstream_baselines WHERE project_id = ?')
    .get(projectId) as { remote: string; upstream_ref: string; sha: string } | undefined
  if (!row) return null
  return { remote: row.remote, upstreamRef: row.upstream_ref, sha: row.sha }
}

/** 写入/推进某条作用域的基线（确认后或正常合格同步后）。 */
export function writeBaseline(
  db: DB,
  projectId: number,
  baseline: UpstreamBaseline,
  at = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO upstream_baselines (project_id, remote, upstream_ref, sha, updated_at)
     VALUES (@projectId, @remote, @upstreamRef, @sha, @at)
     ON CONFLICT(project_id) DO UPDATE SET
       remote = excluded.remote,
       upstream_ref = excluded.upstream_ref,
       sha = excluded.sha,
       updated_at = excluded.updated_at`,
  ).run({ projectId, ...baseline, at })
}

/**
 * 落一条待确认告警。同一项目只保留一条待确认事件：
 * - 已有待确认告警时保留第一次的 `detectedAt`，但把 observed/baseline/verdict 更新到最新
 *   （告警期间上游又变了，确认时应面对最新事实）；
 * - 旧的已确认行被新事件覆盖，重新进入待确认（「再次改写需重新确认」）。
 */
export function recordRewriteAlert(
  db: DB,
  projectId: number,
  alert: RewriteAlertInput,
  at = new Date().toISOString(),
): void {
  const existing = db
    .prepare(
      `SELECT detected_at FROM rewrite_alerts
       WHERE project_id = ? AND acknowledged_at IS NULL`,
    )
    .get(projectId) as { detected_at: string } | undefined
  db.prepare(
    `INSERT INTO rewrite_alerts
       (project_id, remote, upstream_ref, baseline_sha, observed_sha, verdict,
        detected_at, acknowledged_at, acknowledged_sha)
     VALUES (@projectId, @remote, @upstreamRef, @baselineSha, @observedSha, @verdict,
             @detectedAt, NULL, NULL)
     ON CONFLICT(project_id) DO UPDATE SET
       remote = excluded.remote,
       upstream_ref = excluded.upstream_ref,
       baseline_sha = excluded.baseline_sha,
       observed_sha = excluded.observed_sha,
       verdict = excluded.verdict,
       detected_at = excluded.detected_at,
       acknowledged_at = NULL,
       acknowledged_sha = NULL`,
  ).run({
    projectId,
    ...alert,
    detectedAt: existing?.detected_at ?? at,
  })
}

/** 读待确认告警（`acknowledged_at IS NULL`）。没有就返回 null。 */
export function readPendingAlert(db: DB, projectId: number): RewriteAlert | null {
  const row = db
    .prepare(
      `SELECT * FROM rewrite_alerts
       WHERE project_id = ? AND acknowledged_at IS NULL`,
    )
    .get(projectId) as AlertRow | undefined
  return row ? toAlert(row) : null
}

/** 读最近一次**已确认**的告警（只作记录/抑制重复告警；pending 优先于它）。 */
export function readAcknowledgedAlert(db: DB, projectId: number): RewriteAlert | null {
  const row = db
    .prepare(
      `SELECT * FROM rewrite_alerts
       WHERE project_id = ? AND acknowledged_at IS NOT NULL`,
    )
    .get(projectId) as AlertRow | undefined
  return row ? toAlert(row) : null
}

/** 批量读待确认告警（清单/详情一次读出来，避免逐行查询）。 */
export function pendingAlertsByProject(db: DB, projectIds?: number[]): Map<number, RewriteAlert> {
  const rows = (
    projectIds && projectIds.length > 0
      ? db
          .prepare(
            `SELECT * FROM rewrite_alerts
             WHERE acknowledged_at IS NULL
               AND project_id IN (${projectIds.map(() => '?').join(',')})`,
          )
          .all(...projectIds)
      : db.prepare('SELECT * FROM rewrite_alerts WHERE acknowledged_at IS NULL').all()
  ) as AlertRow[]
  return new Map(rows.map((r) => [r.project_id, toAlert(r)]))
}

/** 把告警标成已确认（保留行作为记录；下一次改写会重新置为待确认）。 */
function acknowledgeAlert(
  db: DB,
  projectId: number,
  at: string,
  observedSha: string,
): void {
  db.prepare(
    `UPDATE rewrite_alerts
     SET acknowledged_at = ?, acknowledged_sha = ?
     WHERE project_id = ? AND acknowledged_at IS NULL`,
  ).run(at, observedSha, projectId)
}

/** 已确认的 unrelated 状态继续跟着上游前进：同步记录确认时推进到的提交。 */
function updateAcknowledgedSha(db: DB, projectId: number, sha: string): void {
  db.prepare(
    `UPDATE rewrite_alerts SET acknowledged_sha = ?
     WHERE project_id = ? AND acknowledged_at IS NOT NULL`,
  ).run(sha, projectId)
}

function toAlert(row: AlertRow): RewriteAlert {
  return {
    remote: row.remote,
    upstreamRef: row.upstream_ref,
    baselineSha: row.baseline_sha,
    observedSha: row.observed_sha,
    verdict: row.verdict === 'unrelated' ? 'unrelated' : 'rewritten',
    detectedAt: row.detected_at,
  }
}

/** 读一个仓库的当前状态。没有行 = 从没同步过。 */
export function readRepoState(db: DB, projectId: number): RepoState | null {
  const row = db.prepare('SELECT * FROM repo_state WHERE project_id = ?').get(projectId) as
    | Row
    | undefined
  return row ? toState(row) : null
}

/** 批量读（清单页一次要几十个）。返回按 project_id 索引的 Map。 */
export function readRepoStates(db: DB, projectIds?: number[]): Map<number, RepoState> {
  const rows = (
    projectIds && projectIds.length > 0
      ? db
          .prepare(
            `SELECT * FROM repo_state WHERE project_id IN (${projectIds.map(() => '?').join(',')})`,
          )
          .all(...projectIds)
      : db.prepare('SELECT * FROM repo_state').all()
  ) as Row[]
  return new Map(rows.map((r) => [r.project_id, toState(r)]))
}

/**
 * **legacy**：旧的裸 SHA 基线（`repo_state.upstream_sha`）。新路径一律用
 * `readBaseline`（带 `{remote, upstreamRef}` 作用域）与 `readPendingAlert`。
 * 保留它只为兼容既有单测/旧脚本；分支切换时裸 SHA 不能安全使用。
 *
 * 失败的一次不动这一列（见 `writeRepoState`）：基线本来就该是「我们上次真的
 * 问过远程时看到的值」，断网那几次没有提供新事实。读不出来就返回 null，
 * 调用方会退回「本机 ref 现在指着谁」——那个值天然属于当前这条上游 ref。
 */
export function upstreamBaseline(db: DB, projectId: number): string | null {
  const row = db.prepare('SELECT upstream_sha FROM repo_state WHERE project_id = ?').get(projectId) as
    | { upstream_sha: string | null }
    | undefined
  return row?.upstream_sha ?? null
}

/**
 * 上一次合格同步算出的判决——**「更新」那一步的服务端闸**。
 *
 * 前端把「别拉」那些的勾选框禁掉只是建议（直接打 `POST /updates/apply` 绕得过去），
 * 所以这道闸必须在服务端，且读的是**库里那条结论**而不是现算：
 * 现算要多跑 4 次 git 命令，而且改判据会导致「界面写着别拉、服务端不拦」。
 * 与界面读的是同一行（`repos/projects.ts` 的 `latestChecksByProject`）。
 */
export function stateVerdict(
  db: DB,
  projectId: number,
): { verdict: UpdateVerdict; canPull: boolean } | null {
  const row = db
    .prepare('SELECT verdict, can_pull FROM repo_state WHERE project_id = ?')
    .get(projectId) as { verdict: string | null; can_pull: number } | undefined
  if (!row?.verdict) return null
  return { verdict: row.verdict as UpdateVerdict, canPull: row.can_pull === 1 }
}

function toState(row: Row): RepoState {
  let incoming: UpdateReportEntry[] = []
  try {
    const parsed = JSON.parse(row.incoming) as unknown
    // 守卫是必要的，不是防自己的写入：列里存的可能是上一个版本写进去的形状
    if (Array.isArray(parsed)) incoming = parsed as UpdateReportEntry[]
  } catch {
    // 读不懂就当没有——但状态其余字段仍然可信，不该因为它整行作废
    incoming = []
  }
  return {
    projectId: row.project_id,
    checkedAt: row.checked_at,
    status: row.status as UpdateStatus,
    ahead: row.ahead,
    behind: row.behind,
    verdict: (row.verdict ?? null) as UpdateVerdict | null,
    canPull: row.can_pull === 1,
    upstreamSha: row.upstream_sha,
    incoming,
    attemptAt: row.attempt_at,
    attemptStatus: row.attempt_status as UpdateStatus,
    error: row.error,
  }
}
