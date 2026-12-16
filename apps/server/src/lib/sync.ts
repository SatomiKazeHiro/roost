import type { DB } from '../db/index.ts'
import { analyze, type UpdateReport } from './git.ts'
import {
  readBaseline,
  readPendingAlert,
  writeRepoState,
} from '../repos/repo-state.ts'
import { recordUpdateCheck } from '../repos/updates.ts'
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
 * 以前这些调用点各自 `analyze()` + `recordUpdateCheck()`（更新那条路更是一份
 * 独立实现），于是同一个事实有了第二、第三种读法——见定位文档 §10 第一行。
 *
 * ## 它写两处，各自分工
 *
 * - `repo_state`（**当前值**，主体）：界面与后续判断都读它；
 * - `update_checks`（**流水**，旁路）：追加一行，只写不读。
 *
 * 两个都写、且都只在这一个函数里写——「谁改了这个仓库的状态」于是只有一个答案。
 * 流水将来要删就删，不影响任何读路径。
 */
export async function syncRepo(
  db: DB,
  project: { id: number; path: string },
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
  const report = await analyze(project.path, {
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
  recordUpdateCheck(db, project.id, report)
  return report
}
