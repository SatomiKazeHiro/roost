import type { DB } from '../db/index.ts'
import { describeError, logEvent } from './app-log.ts'
import { analyze, type UpdateReport } from './git.ts'
import {
  readBaseline,
  readPendingAlert,
  writeRepoState,
} from '../repos/repo-state.ts'
import type { UpstreamBaseline } from '@git-nest/core/git'

/**
 * **取一个仓库此刻的远程状态：唯一的入口。**
 *
 * `docs/软件定位.md` §2 的全部内容就是这一句话：
 *
 * ```
 * sync(仓库) = fetch + 算  →  RepoState
 * update(仓库) = sync(仓库) + ff-only
 * ```
 *
 * 检查、顶部刷新、定时同步、单仓库重试**都是它的触发器**，不是它的替代品。
 * 以前这些调用点各自 `analyze()` + 各自记一份流水（更新那条路更是一份独立实现），
 * 于是同一个事实有了第二、第三种读法——见定位文档 §10 第一行。
 *
 * ## 它写哪里
 *
 * 只写 `repo_state`（**当前值**，主体）：界面与后续判断都读它。旧的检查流水表
 * （只写不读的派生物）已经删除——「谁改了这个仓库的状态」仍然只有一个答案。
 */
export async function syncRepo(
  db: DB,
  project: { id: number; path: string; name?: string },
  options: {
    /** 真正开始跑（排队等着不算）时回调：批量任务用它把行标成「检查中」 */
    onStart?: () => void
    /** 进命令日志的标签：`check` / `auto-fetch` / `update` … */
    label?: string
    /**
     * 用户确认改写告警时的显式基线（告警观察到的上游）。
     * 只在当前分支的上游作用域与它一致时生效；否则照常按当前分支选基线。
     */
    baselineOverride?: UpstreamBaseline | null
    /** 这一次同步来自「我已确认，继续」：非 blocked 结果可以解除告警并推进基线 */
    acknowledgeAlert?: boolean
  } = {},
): Promise<UpdateReport> {
  const startedAt = Date.now()
  const name = project.name ?? ''
  const label = options.label ?? ''
  let report: UpdateReport
  try {
    report = await analyze(project.path, {
      /*
        基线必须从库里读（按作用域），同时把待确认告警的旧基线交给 core：
        - 有告警时用告警里的旧基线，下一轮 fetch 才不会把告警洗掉；
        - 没有告警时优先 fetch 前本机 `@{u}`，数据库值只在作用域匹配时兜底。
      */
      storedBaseline: readBaseline(db, project.id),
      pendingAlert: readPendingAlert(db, project.id),
      ...(options.baselineOverride === undefined
        ? {}
        : { baselineOverride: options.baselineOverride }),
      projectId: project.id,
      ...(options.label === undefined ? {} : { label: options.label }),
      ...(options.onStart === undefined ? {} : { onStart: options.onStart }),
    })

    writeRepoState(db, project.id, report, new Date().toISOString(), {
      ...(options.acknowledgeAlert ? { acknowledgeAlert: true } : {}),
    })
  } catch (err) {
    /*
      异常（不是 report.error——那是正常返回的失败归因）：`analyze` 抛错或写库失败。
      记成 warn 的 `sync.error` 后原样抛出——调用方（任务/自动检查）的行为不变。
    */
    logEvent('warn', 'sync.error', {
      projectId: project.id,
      name,
      path: project.path,
      label,
      status: 'error',
      error: { kind: 'exception', ...describeError(err) },
      durationMs: Date.now() - startedAt,
    })
    throw err
  }

  /*
  失败归因只在 report.error 里（fetch 断网/认证过期/超时…）——这是排查「为什么没检查成」
  最关键的一条，默认级别（info）就要落盘。正常的 sync 逐仓细节放 debug，避免刷屏；
  改写/替换告警单独 warn（用户会看到「待确认改写」，开发者要能查到它何时被谁发现）。
  */
  if (report.error !== null) {
    logEvent('warn', 'sync.error', {
      projectId: project.id,
      name,
      path: project.path,
      label,
      status: report.status,
      error: {
        kind: report.error.kind,
        message: report.error.message,
        // 面向用户的 message 可能是归因后的建议（例如 Permission denied 的排查提示）；
        // 原始 stderr 另存一份，排查时能看到 git 到底说了什么。
        ...(report.error.raw ? { raw: report.error.raw.slice(0, 2_000) } : {}),
      },
      durationMs: Date.now() - startedAt,
    })
  } else {
    const verdict = report.recommendation?.verdict ?? null
    logEvent('debug', 'sync.done', {
      projectId: project.id,
      name,
      path: project.path,
      label,
      status: report.status,
      verdict,
      ahead: report.ahead,
      behind: report.behind,
      durationMs: Date.now() - startedAt,
    })
    if (verdict === 'rewritten' || verdict === 'unrelated') {
      logEvent('warn', 'sync.alert', {
        projectId: project.id,
        name,
        path: project.path,
        label,
        status: report.status,
        verdict,
        upstreamSha: report.upstreamSha,
        baselineStillPresent: report.baselineStillPresent ?? null,
      })
    }
  }
  return report
}
