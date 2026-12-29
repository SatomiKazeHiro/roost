import { VERDICT_LABEL, VERDICT_REASON } from '@roost/core'
import type { DB } from '../db/index.ts'
import { getProject } from '../repos/projects.ts'

/**
 * 「这个项目现在能不能更新」——给 Agent 的 propose_update 与卡片执行共用的一份校验。
 *
 * 只读现有判决 / 告警 / 归档 / attention，**不新增判据、不绕过任何闸**：
 * 真正 pull 时 updates 路由里的复查与 pull 自身的 preflight 仍然照跑。
 */
export interface UpdateCandidateCheck {
  projectId: number
  name: string | null
  executable: boolean
  reason: string | null
}

export function checkUpdateCandidate(db: DB, projectId: number): UpdateCandidateCheck {
  const project = getProject(db, projectId)
  if (!project) {
    return { projectId, name: null, executable: false, reason: '不在清单里' }
  }
  const base = { projectId, name: project.name }
  if (project.archived) {
    return { ...base, executable: false, reason: '已归档，不参与批量更新' }
  }
  const alert = project.rewriteAlert ?? null
  if (alert) {
    return {
      ...base,
      executable: false,
      reason: `有待确认的改写告警（${VERDICT_LABEL[alert.verdict]}）：请先在详情里点「我已确认，继续」`,
    }
  }
  const verdict = project.latestCheck?.recommendation?.verdict ?? null
  if (verdict === 'rewritten' || verdict === 'unrelated') {
    return {
      ...base,
      executable: false,
      reason: `上次检查的结论是「${VERDICT_LABEL[verdict]}」：${VERDICT_REASON[verdict]}`,
    }
  }
  if (verdict === 'diverged' || project.attention === 'decide') {
    return { ...base, executable: false, reason: '本地与上游已分叉，不能快进，需要你先决定怎么处理' }
  }
  if (!project.latestCheck || project.attention === 'unchecked') {
    return { ...base, executable: false, reason: '还没检查过（或最近一次检查失败），请先检查' }
  }
  if (project.attention === 'ready') {
    return { ...base, executable: true, reason: null }
  }
  if (project.attention === 'synced') {
    return { ...base, executable: false, reason: '已是最新，没有可更新的内容' }
  }
  return { ...base, executable: false, reason: `当前状态不可更新（${project.attention}）` }
}
