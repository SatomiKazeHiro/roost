import { describe, expect, it } from 'vitest'
import type { LastUpdateAttempt, PullResult, UpdateReport } from '@git-nest/core'
import {
  UPDATE_PHASE_LABEL,
  UPDATE_PHASE_TONE,
  checkFailureNote,
  checkFailureOf,
  updatePhaseLabel,
  updatePhaseReason,
  updateStateForProject,
  updateStateOfItem,
  updateStateSentence,
  type UpdateState,
} from './updateState'

/**
 * 更新结果映射的纯单测。
 *
 * 这一层钉的是**分类本身**——旧实现只要拿到一句话就显示「已更新」，
 * 于是 `skipped` / `failed` 都伪装成成功。这里逐个 outcome 枚举，
 * 并额外钉住「有 text 不等于已更新」「failed 与 skipped 不靠 text 区分」。
 */

function pull(over: Partial<PullResult> = {}): PullResult {
  return {
    outcome: 'updated',
    newCommits: 2,
    status: 'up_to_date',
    reason: null,
    error: null,
    summary: '已更新 2 个提交',
    ...over,
  }
}

function report(over: Partial<UpdateReport> = {}): UpdateReport {
  return {
    status: 'up_to_date',
    ahead: 0,
    behind: 0,
    incoming: [],
    outgoing: [],
    tags: [],
    recommendation: null,
    upstreamSha: null,
    error: null,
    ...over,
  }
}

describe('updateStateOfItem · 四类 outcome 严格映射', () => {
  it('updated → updated / failed=false / 完整句带提交数', () => {
    const state = updateStateOfItem({ projectId: 1, state: 'done', result: pull() })!
    expect(state).toMatchObject({ phase: 'updated', failed: false, text: '已更新 2 个提交' })
    expect(updatePhaseLabel(state.phase)).toBe('已更新')
    expect(updateStateSentence(state)).toBe('已更新 2 个提交')
    expect(updatePhaseReason(state)).toBeNull()
  })

  it('already_up_to_date → already_up_to_date（不是已更新）', () => {
    const state = updateStateOfItem({
      projectId: 1,
      state: 'done',
      result: pull({ outcome: 'already_up_to_date', newCommits: 0, summary: '已是最新' }),
    })!
    expect(state).toMatchObject({ phase: 'already_up_to_date', failed: false, text: '已是最新' })
    expect(updatePhaseLabel(state.phase)).toBe('已是最新')
    expect(updateStateSentence(state)).toBe('已是最新')
    expect(state.phase).not.toBe('updated')
  })

  it('skipped → skipped / failed=false ；原因句作为可见 text（不得显示已更新）', () => {
    const reason = '有 1 个已跟踪文件被改过，更新可能覆盖它们'
    const state = updateStateOfItem({
      projectId: 1,
      state: 'done',
      result: pull({
        outcome: 'skipped',
        status: 'dirty',
        newCommits: 0,
        reason,
        summary: `跳过：${reason}`,
      }),
    })!
    expect(state.phase).toBe('skipped')
    expect(state.failed).toBe(false)
    expect(state.text).toBe(reason)
    expect(updatePhaseLabel(state.phase)).toBe('已跳过')
    expect(updatePhaseReason(state)).toBe(reason)
    expect(updateStateSentence(state)).toBe(`已跳过：${reason}`)
    expect(updateStateSentence(state)).not.toContain('已更新')
  })

  it('failed → failed / failed=true ；错误归因作为可见 text（不得显示已更新）', () => {
    const message = '连不上远程。检查网络、代理或 DNS'
    const state = updateStateOfItem({
      projectId: 1,
      state: 'done',
      result: pull({
        outcome: 'failed',
        status: 'error',
        newCommits: 0,
        error: { kind: 'network', message },
        summary: `失败：${message}`,
      }),
    })!
    expect(state.phase).toBe('failed')
    expect(state.failed).toBe(true)
    expect(state.text).toBe(message)
    expect(updatePhaseLabel(state.phase)).toBe('更新失败')
    expect(updatePhaseReason(state)).toBe(message)
    expect(updateStateSentence(state)).toBe(`更新失败：${message}`)
    expect(updateStateSentence(state)).not.toContain('已更新')
  })

  it('pending / running → updating（不是已更新）', () => {
    for (const s of ['pending', 'running'] as const) {
      const state = updateStateOfItem({ projectId: 1, state: s })!
      expect(state).toMatchObject({ phase: 'updating', failed: false, text: '更新中…' })
      expect(updatePhaseLabel(state.phase)).toBe('更新中…')
      expect(updatePhaseReason(state)).toBeNull()
    }
  })

  it('任务项被取消（state=cancelled）→ cancelled / failed=false，既不装成功也不报失败', () => {
    const state = updateStateOfItem({ projectId: 1, state: 'cancelled' })!
    expect(state).toMatchObject({ phase: 'cancelled', failed: false, text: '已取消' })
    expect(state.phase).not.toBe('updated')
    expect(state.phase).not.toBe('failed')
    expect(updatePhaseLabel(state.phase)).toBe('已取消')
    expect(updateStateSentence(state)).toBe('已取消')
    // 取消没有「原因句」要行内展开（行内已经显示「已取消」了）
    expect(updatePhaseReason(state)).toBeNull()
  })

  it('结果里带 outcome=cancelled（服务端契约允许）→ cancelled，不能落成「更新失败」', () => {
    const state = updateStateOfItem({
      projectId: 1,
      state: 'done',
      result: { ...pull(), outcome: 'cancelled' } as unknown as PullResult,
    })!
    expect(state).toMatchObject({ phase: 'cancelled', failed: false, text: '已取消' })
    expect(updateStateSentence(state)).not.toContain('更新失败')
  })

  it('cancelled 状态若带原因，完整句补成「已取消：…」且不重复结果词', () => {
    const state: UpdateState = { phase: 'cancelled', failed: false, text: '任务被取消时还没轮到它' }
    expect(updateStateSentence(state)).toBe('已取消：任务被取消时还没轮到它')
  })

  it('任务项抛异常（state=failed）→ failed，优先用 item.error', () => {
    const state = updateStateOfItem({
      projectId: 1,
      state: 'failed',
      error: 'git 进程被杀了',
    })!
    expect(state).toMatchObject({ phase: 'failed', failed: true, text: 'git 进程被杀了' })
    expect(updateStateOfItem({ projectId: 1, state: 'failed' })?.text).toBe('更新失败')
  })

  it('done 却没有 PullResult（缺结果 / 给的是检查报告）→ failed，绝不冒充已更新', () => {
    const noResult = updateStateOfItem({ projectId: 1, state: 'done' })!
    expect(noResult.phase).toBe('failed')
    expect(noResult.failed).toBe(true)

    const checkReport = updateStateOfItem({ projectId: 1, state: 'done', result: report() })!
    expect(checkReport.phase).toBe('failed')
    expect(checkReport.failed).toBe(true)
  })

  it('归因句缺失时退回 summary 去掉前缀，不把「跳过：/失败：」叠成两遍', () => {
    const skipped = updateStateOfItem({
      projectId: 1,
      state: 'done',
      result: pull({ outcome: 'skipped', reason: null, summary: '跳过：本地有 1 个提交没推' }),
    })!
    expect(skipped.text).toBe('本地有 1 个提交没推')

    const failed = updateStateOfItem({
      projectId: 1,
      state: 'done',
      result: pull({
        outcome: 'failed',
        status: 'error',
        error: null,
        reason: null,
        summary: '失败：unknown 错误',
      }),
    })!
    expect(failed.text).toBe('unknown 错误')
  })

  it('结果里塞了未知 outcome（运行期脏数据）→ failed，不能当成功吞掉', () => {
    const state = updateStateOfItem({
      projectId: 1,
      state: 'done',
      result: { ...pull(), outcome: 'mystery' } as unknown as PullResult,
    })!
    expect(state.phase).toBe('failed')
    expect(state.failed).toBe(true)
  })
})

describe('updateStateForProject · stateOf 只描述 apply 任务', () => {
  const updated = pull()

  it('apply 任务：按 projectId 取对应项；没轮到返回 null', () => {
    const task = {
      kind: 'apply' as const,
      items: [
        { projectId: 1, state: 'done' as const, result: updated },
        { projectId: 2, state: 'pending' as const },
      ],
    }
    expect(updateStateForProject(task, 1)).toMatchObject({ phase: 'updated', failed: false })
    expect(updateStateForProject(task, 2)).toMatchObject({ phase: 'updating' })
    expect(updateStateForProject(task, 3)).toBeNull()
  })

  it('check 任务一律返回 null——即使 item 里恰好有 PullResult 形状', () => {
    // 正常情况下 check 的结果是 UpdateReport；这里故意塞 PullResult，
    // 证明「不是 apply 任务」这道闸本身在生效，而不是碰巧映射不出来。
    const task = {
      kind: 'check' as const,
      items: [{ projectId: 1, state: 'done' as const, result: updated }],
    }
    expect(updateStateForProject(task, 1)).toBeNull()
    expect(updateStateForProject(null, 1)).toBeNull()
    expect(updateStateForProject(undefined, 1)).toBeNull()
  })

  it('apply 任务里被取消的项也映射成 cancelled（不是 null、不是已更新）', () => {
    const task = {
      kind: 'apply' as const,
      items: [{ projectId: 1, state: 'cancelled' as const }],
    }
    expect(updateStateForProject(task, 1)).toEqual({
      phase: 'cancelled',
      failed: false,
      text: '已取消',
    })
  })
})

describe('文案与颜色：失败 / 跳过 / 成功分得开', () => {
  it('六个 phase 的按钮短句齐全且互不相同', () => {
    expect(UPDATE_PHASE_LABEL).toEqual({
      updating: '更新中…',
      updated: '已更新',
      already_up_to_date: '已是最新',
      skipped: '已跳过',
      failed: '更新失败',
      cancelled: '已取消',
    })
  })

  it('失败用告警红、跳过用琥珀、已更新用绿（两者不共用颜色）', () => {
    expect(UPDATE_PHASE_TONE.failed).toContain('signal-bad')
    expect(UPDATE_PHASE_TONE.skipped).toContain('amber')
    expect(UPDATE_PHASE_TONE.updated).toContain('signal-ok')
    expect(UPDATE_PHASE_TONE.failed).not.toBe(UPDATE_PHASE_TONE.skipped)
    expect(UPDATE_PHASE_TONE.skipped).not.toBe(UPDATE_PHASE_TONE.updated)
  })

  it('取消用中性灰：不共用失败红，也不冒充跳过琥珀或已更新绿', () => {
    expect(UPDATE_PHASE_TONE.cancelled).toBe('text-ink-3')
    expect(UPDATE_PHASE_TONE.cancelled).not.toBe(UPDATE_PHASE_TONE.failed)
    expect(UPDATE_PHASE_TONE.cancelled).not.toBe(UPDATE_PHASE_TONE.skipped)
    expect(UPDATE_PHASE_TONE.cancelled).not.toBe(UPDATE_PHASE_TONE.updated)
  })

  it('sentence 针对四类完成结果都给完整句，且不重复结果词', () => {
    const states: UpdateState[] = [
      { phase: 'updated', failed: false, text: '已更新 3 个提交' },
      { phase: 'already_up_to_date', failed: false, text: '已是最新' },
      { phase: 'skipped', failed: false, text: '工作区有改动' },
      { phase: 'failed', failed: true, text: '连不上远程' },
    ]
    expect(states.map(updateStateSentence)).toEqual([
      '已更新 3 个提交',
      '已是最新',
      '已跳过：工作区有改动',
      '更新失败：连不上远程',
    ])
  })
})

describe('checkFailureOf / checkFailureNote · 最近一次检查失败的归因', () => {
  const failedAttempt = (over: Partial<LastUpdateAttempt> = {}): LastUpdateAttempt => ({
    at: '2026-12-16T00:00:00Z',
    status: 'error',
    error: { kind: 'network' as const, message: '连不上远程。检查网络、代理或 DNS' },
    ...over,
  })

  it('没有 error.message（从没失败 / 旧记录半条）→ null，不制造说不出原因的警示', () => {
    expect(checkFailureOf(null, null)).toBeNull()
    expect(checkFailureOf(failedAttempt({ error: null }), null)).toBeNull()
    // 半条记录：只有 kind 没有 message（服务端守卫会读成 error:null，这里同样不报）
    expect(
      checkFailureOf(
        failedAttempt({ error: { kind: 'network' } as unknown as LastUpdateAttempt['error'] }),
        null,
      ),
    ).toBeNull()
  })

  it('有更早一次成功检查：说明失败时间，并点明显示的时间来自更早那次成功', () => {
    const failure = checkFailureOf(failedAttempt(), { checkedAt: '2026-12-14T00:00:00Z' })!
    expect(failure).toMatchObject({
      at: '2026-12-16T00:00:00Z',
      reason: '连不上远程。检查网络、代理或 DNS',
      hasEarlierSuccess: true,
    })
    const note = checkFailureNote(failure, '5 分钟前')
    expect(note).toContain('最近一次检查失败（5 分钟前）')
    expect(note).toContain('连不上远程')
    expect(note).toContain('更早一次成功')
    expect(note).not.toContain('还没有过')
  })

  it('从没成功过：说清「还没有过一次成功的检查」，不冒充旧结论', () => {
    const failure = checkFailureOf(failedAttempt(), null)!
    expect(failure.hasEarlierSuccess).toBe(false)
    const note = checkFailureNote(failure, '刚刚')
    expect(note).toContain('还没有过一次成功的检查')
    expect(note).not.toContain('更早一次成功')
  })
})
