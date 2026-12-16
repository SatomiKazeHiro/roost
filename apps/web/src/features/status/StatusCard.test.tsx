import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { LastUpdateAttempt, RepoStatus, RewriteAlert } from '@git-nest/core'
import { formatRelative } from '@/lib/format'
import type { UpdateState } from '@/lib/updateState'
import { StatusCard } from './StatusCard'

/**
 * 详情卡的两类「真话」：
 *
 * 1. **更新结果要可见**：四类结果（已更新 / 已是最新 / 已跳过 / 更新失败）不只放在
 *    `title` 里；失败用告警红、跳过用琥珀，且跳过/失败不得显示成「已更新」。
 * 2. **最近一次检查失败要可见**：`lastAttempt` 的归因写在卡里，但卡片显示的检查时间
 *    仍来自 `latestCheck`（不拿失败刷新它），并说清「显示的时间来自更早一次成功」。
 */

const DAY = 86_400_000
const MINUTE = 60_000

function status(over: Partial<RepoStatus> = {}): RepoStatus {
  return {
    path: 'D:/repos/canvas-editor',
    checkedAt: new Date(Date.now() - 2 * DAY).toISOString(),
    isRepo: true,
    branch: 'main',
    detached: false,
    dirty: false,
    dirtyCount: 0,
    dirtyTracked: 0,
    dirtyUntracked: 0,
    upstream: 'origin/main',
    upstreamGone: false,
    ahead: 0,
    behind: 2,
    remoteUrl: 'https://example.invalid/canvas-editor.git',
    lastCommit: null,
    recommendation: {
      verdict: 'safe',
      ahead: 0,
      behind: 2,
      canPull: true,
      reason: '可以直接快进到远程的 2 个提交。',
    },
    status: 'behind',
    error: null,
    ...over,
  }
}

const lastCheckAt = new Date(Date.now() - 2 * DAY).toISOString()
const failedAttemptAt = new Date(Date.now() - 5 * MINUTE).toISOString()
const failedAttempt: LastUpdateAttempt = {
  at: failedAttemptAt,
  status: 'error',
  error: { kind: 'network', message: '连不上远程。检查网络、代理或 DNS' },
}

function renderCard(over: Partial<Parameters<typeof StatusCard>[0]> = {}) {
  return render(
    <StatusCard
      status={status()}
      isFetching={false}
      onRefresh={() => {}}
      onSync={() => {}}
      onUpdate={() => {}}
      lastCheckAt={lastCheckAt}
      lastCheckStatus="behind"
      {...over}
    />,
  )
}

const state = (over: Partial<UpdateState> & Pick<UpdateState, 'phase'>): UpdateState => ({
  failed: over.phase === 'failed',
  text: '已更新',
  ...over,
})

describe('StatusCard · 更新结果（四类）可见，不只 title', () => {
  it('updated：按钮显示「已更新」，卡内可见完整结果（提交数）', () => {
    const { container } = renderCard({
      updateState: state({ phase: 'updated', text: '已更新 2 个提交' }),
    })

    const button = screen.getByRole('button', { name: '已更新' })
    expect(button.getAttribute('title')).toBe('已更新 2 个提交')
    const result = screen.getByTestId('update-result')
    expect(result.textContent).toBe('已更新 2 个提交')
    expect(result.className).toContain('text-signal-ok')
    expect(container.textContent).toContain('已更新 2 个提交')
  })

  it('already_up_to_date：按钮/结果都显示「已是最新」，不出现「已更新」', () => {
    const { container } = renderCard({
      updateState: state({ phase: 'already_up_to_date', text: '已是最新' }),
    })

    expect(screen.getByRole('button', { name: '已是最新' })).toBeTruthy()
    expect(screen.getByTestId('update-result').textContent).toBe('已是最新')
    expect(container.textContent).not.toContain('已更新')
  })

  it('skipped：按钮「已跳过」用中性态，结果行用琥珀色并带出原因；不显示「已更新」', () => {
    const { container } = renderCard({
      updateState: state({
        phase: 'skipped',
        text: '有 1 个已跟踪文件被改过，更新可能覆盖它们',
      }),
    })

    const button = screen.getByRole('button', { name: '已跳过' })
    expect(button.getAttribute('title')).toContain('有 1 个已跟踪文件被改过')
    // 跳过不是失败：按钮不是红色 danger
    expect(button.className).not.toContain('text-signal-bad')
    const result = screen.getByTestId('update-result')
    expect(result.textContent).toBe('已跳过：有 1 个已跟踪文件被改过，更新可能覆盖它们')
    expect(result.className).toContain('text-amber')
    expect(container.textContent).not.toContain('已更新')
  })

  it('failed：按钮「更新失败」用红色 danger，结果行用告警红并带出原因；不显示「已更新」', () => {
    const { container } = renderCard({
      updateState: state({ phase: 'failed', text: '连不上远程。检查网络、代理或 DNS' }),
    })

    const button = screen.getByRole('button', { name: '更新失败' })
    expect(button.getAttribute('title')).toBe('更新失败：连不上远程。检查网络、代理或 DNS')
    expect(button.className).toContain('text-signal-bad')
    const result = screen.getByTestId('update-result')
    expect(result.textContent).toBe('更新失败：连不上远程。检查网络、代理或 DNS')
    expect(result.className).toContain('text-signal-bad')
    expect(container.textContent).not.toContain('已更新')
  })

  it('updating：按钮显示「更新中…」并禁用，不额外重复一行结果', () => {
    renderCard({ updateState: state({ phase: 'updating', text: '更新中…' }) })

    const button = screen.getByRole('button', { name: '更新中…' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(screen.queryByTestId('update-result')).toBeNull()
  })

  it('更新完 canPull 已为 false：按钮留下来显示「已更新」但禁用，结果行仍可见', () => {
    renderCard({
      status: status({
        behind: 0,
        status: 'up_to_date',
        recommendation: {
          verdict: 'safe',
          ahead: 0,
          behind: 0,
          canPull: false,
          reason: '已是最新，没有要拉的。',
        },
      }),
      updateState: state({ phase: 'updated', text: '已更新 2 个提交' }),
    })

    const button = screen.getByRole('button', { name: '已更新' }) as HTMLButtonElement
    // 已经没东西可拉：它是结果，不是动作
    expect(button.disabled).toBe(true)
    expect(screen.getByTestId('update-result').textContent).toBe('已更新 2 个提交')
  })

  it('没有更新结果时行为不变：能拉才给「更新」主按钮；不能拉就不给', () => {
    const { unmount } = renderCard()
    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
    unmount()

    renderCard({
      status: status({
        behind: 0,
        status: 'up_to_date',
        recommendation: {
          verdict: 'safe',
          ahead: 0,
          behind: 0,
          canPull: false,
          reason: '已是最新，没有要拉的。',
        },
      }),
    })
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })
})

describe('StatusCard · 最近一次检查失败：可见归因，但不刷新检查时间', () => {
  it('失败归因在卡内可见，并说清显示的时间来自更早一次成功', () => {
    const { container } = renderCard({ lastAttempt: failedAttempt })

    const failure = screen.getByTestId('check-failure')
    expect(failure.textContent).toContain('最近一次检查失败')
    expect(failure.textContent).toContain('连不上远程。检查网络、代理或 DNS')
    expect(failure.textContent).toContain('更早一次成功')
    expect(failure.textContent).toContain(formatRelative(failedAttemptAt))

    // 结论的时间仍来自更早那次成功（latestCheck），不是失败时间
    const successRel = formatRelative(lastCheckAt)
    const failureRel = formatRelative(failedAttemptAt)
    expect(successRel).not.toBe(failureRel)
    expect(container.textContent).toContain(`${successRel}联网查的`)
    expect(container.textContent).not.toContain(`${failureRel}联网查的`)
  })

  it('一次成功都没有过：说「还没有过一次成功的检查」，不冒充旧结论', () => {
    renderCard({
      lastCheckAt: null,
      lastCheckStatus: null,
      lastAttempt: failedAttempt,
      status: status({
        behind: 0,
        status: 'up_to_date',
        recommendation: null,
        lastCommit: null,
      }),
    })

    const failure = screen.getByTestId('check-failure')
    expect(failure.textContent).toContain('还没有过一次成功的检查')
    // 没有合格的远程检查，就不该出现「…联网查的」
    expect(document.body.textContent).not.toContain('联网查的')
  })

  it('最近一次尝试成功 / 没有归因：不加失败行', () => {
    const { unmount } = renderCard({
      lastAttempt: { at: lastCheckAt, status: 'behind', error: null },
    })
    expect(screen.queryByTestId('check-failure')).toBeNull()
    unmount()

    renderCard({ lastAttempt: null })
    expect(screen.queryByTestId('check-failure')).toBeNull()
  })

  it('目录不在了但最近一次尝试失败：失败归因仍可见（不被空内容区吞掉）', () => {
    renderCard({
      status: status({
        isRepo: false,
        branch: null,
        upstream: null,
        ahead: null,
        behind: null,
        recommendation: null,
        status: 'missing',
        error: { kind: 'missing', message: '目录不在了' },
      }),
      lastCheckAt: null,
      lastCheckStatus: null,
      lastAttempt: failedAttempt,
    })

    const card = screen.getByTestId('status-summary')
    expect(card.textContent).toContain('目录不在了')
    expect(screen.getByTestId('check-failure').textContent).toContain('连不上远程')
  })
})

describe('StatusCard · 脏工作区门禁：远端可快进但工作区有改动', () => {
  it('不再说「可更新」，不给更新按钮；明确写「有改动，更新会跳过」', () => {
    const { container } = renderCard({
      status: status({
        dirty: true,
        dirtyCount: 1,
        dirtyTracked: 1,
        dirtyUntracked: 0,
        behind: 2,
        recommendation: {
          verdict: 'safe',
          ahead: 0,
          behind: 2,
          canPull: true,
          reason: '可以直接快进到远程的 2 个提交。',
        },
      }),
    })

    const card = screen.getByTestId('status-summary')
    expect(card.textContent).toContain('有改动，更新会跳过')
    expect(card.textContent).not.toContain('可更新')
    // 明确说出「更新会跳过」，不只是按钮 title
    expect(card.textContent).toContain('1 个文件改过还没提交，更新会跳过')
    expect(card.textContent).toContain('工作区有改动；现在点更新会被跳过')
    // 不给一个按下去必然被跳过的更新按钮
    expect(screen.queryByRole('button', { name: /^更新$/ })).toBeNull()
    expect(container.querySelector('button[title*="fast-forward"]')).toBeNull()
  })

  it('干净工作区仍然给更新按钮（门禁只拦真的脏）', () => {
    renderCard()

    const card = screen.getByTestId('status-summary')
    expect(card.textContent).toContain('可更新')
    expect(card.textContent).not.toContain('更新会跳过')
    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
  })
})

/**
 * 待确认改写告警：卡顶改说「待确认：…」、隐藏更新按钮、卡内出现可见告警块与
 * 唯一解除入口「我已确认，继续」。
 *
 * 这一组钉住的是**告警优先于一切「可更新 / 已同步」语义**：
 * - 默认夹具的 `recommendation` 是 `safe + canPull`（正常会给更新按钮），
 *   但只要告警在，更新按钮必须收起、卡顶不许再说「可更新」；
 * - 确认后果（基线推进、再次改写要重新确认）必须**写在按钮之前**的可见文字里；
 * - 只有点确认按钮才调用 `onConfirmRewrite`；`confirmingRewrite` 时禁用并显示
 *   「正在确认…」；
 * - 与更新结果 / 检查失败 / 脏门禁并存时互不吞掉。
 */
const rewriteAlert = (over: Partial<RewriteAlert> = {}): RewriteAlert => ({
  remote: 'origin',
  upstreamRef: 'refs/heads/main',
  baselineSha: '1111111111111111111111111111111111111111',
  observedSha: '2222222222222222222222222222222222222222',
  verdict: 'rewritten',
  detectedAt: new Date(Date.now() - 10 * MINUTE).toISOString(),
  ...over,
})

describe('StatusCard · 待确认改写告警', () => {
  it('rewritten：卡顶改说「待确认：上游历史被改写」、不说可更新；隐藏更新按钮，保留联网同步/重读', () => {
    const { container } = renderCard({ rewriteAlert: rewriteAlert() })
    const card = screen.getByTestId('status-summary')

    expect(card.textContent).toContain('待确认：上游历史被改写')
    expect(card.textContent).not.toContain('可更新')
    expect(card.textContent).not.toContain('已同步')
    // 默认夹具是 safe + canPull：告警优先，更新按钮必须收起（死按钮不给）
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
    expect(container.querySelector('button[title*="fast-forward"]')).toBeNull()
    // 联网同步与重读本地状态仍可用（它们不写工作区、也不会解除告警）
    expect(screen.getByRole('button', { name: /联网同步/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /重读本地状态/ })).toBeTruthy()

    const block = screen.getByTestId('rewrite-alert')
    // 为什么暂停
    expect(block.textContent).toContain('上游历史被改写了')
    expect(block.textContent).toContain('force push')
    expect(block.textContent).toContain('更新已暂停')
    // 旧基线、当前上游、跟踪范围、检测时间
    expect(block.textContent).toContain('旧基线')
    expect(block.textContent).toContain('1111111')
    expect(block.textContent).toContain('当前上游')
    expect(block.textContent).toContain('2222222')
    expect(block.textContent).toContain('origin/main')
    expect(block.textContent).toContain('检测于')
    // 完整 SHA 放 title（核对用）
    expect(block.querySelector('[title="1111111111111111111111111111111111111111"]')).not.toBeNull()
    expect(block.querySelector('[title="2222222222222222222222222222222222222222"]')).not.toBeNull()
    // 确认后的后果：基线推进到当前上游；再次改写要重新确认
    expect(block.textContent).toContain('基线推进到它')
    expect(block.textContent).toContain('再次被改写')
    expect(block.textContent).toContain('重新进入待确认')
    expect(block.textContent).toContain('自动检查与切分支都不会解除')
  })

  it('unrelated：卡顶改说「待确认：上游仓库被替换」；没有旧基线时不编造一个', () => {
    renderCard({
      rewriteAlert: rewriteAlert({ verdict: 'unrelated', baselineSha: null }),
    })
    const card = screen.getByTestId('status-summary')

    expect(card.textContent).toContain('待确认：上游仓库被替换')
    expect(card.textContent).not.toContain('待确认：上游历史被改写')
    expect(card.textContent).not.toContain('可更新')

    const block = screen.getByTestId('rewrite-alert')
    expect(block.textContent).toContain('上游仓库被替换了')
    expect(block.textContent).toContain('没有共同祖先')
    expect(block.textContent).toContain('没有旧基线')
    // 不能承诺「更新入口恢复」：unrelated 即使确认后也无法 fast-forward
    expect(block.textContent).toContain('无法')
    expect(block.textContent).toContain('fast-forward')
    expect(block.textContent).toContain('更新仍不会执行')
    expect(block.textContent).not.toContain('更新入口恢复')
    expect(block.textContent).toContain('2222222')
    expect(block.textContent).not.toContain('旧基线 1111111')
    expect(block.querySelector('[title="1111111111111111111111111111111111111111"]')).toBeNull()
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })

  it('本地恰好等于被改写后的上游（up_to_date）：不说「已是最新」，仍以待确认为主词', () => {
    renderCard({
      rewriteAlert: rewriteAlert(),
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'up_to_date',
      status: status({
        behind: 0,
        status: 'up_to_date',
        recommendation: {
          verdict: 'rewritten',
          ahead: 0,
          behind: 0,
          canPull: false,
          reason: '上游历史被改写过。',
        },
      }),
    })
    const card = screen.getByTestId('status-summary')

    expect(card.textContent).toContain('待确认：上游历史被改写')
    expect(card.textContent).not.toContain('已是最新')
    expect(card.textContent).not.toContain('上次看是最新')
    expect(card.textContent).not.toContain('已同步')
    expect(card.textContent).not.toContain('可更新')
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })

  it('只有点「我已确认，继续」才调用 onConfirmRewrite；点联网同步不会触发它', () => {
    const onConfirmRewrite = vi.fn()
    const onSync = vi.fn()
    renderCard({ rewriteAlert: rewriteAlert(), onConfirmRewrite, onSync })

    expect(onConfirmRewrite).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /联网同步/ }))
    expect(onSync).toHaveBeenCalledTimes(1)
    expect(onConfirmRewrite).not.toHaveBeenCalled()

    const confirm = screen.getByTestId('confirm-rewrite')
    expect(confirm.textContent).toBe('我已确认，继续')
    fireEvent.click(confirm)
    expect(onConfirmRewrite).toHaveBeenCalledTimes(1)
  })

  it('confirmingRewrite：按钮禁用并显示「正在确认…」，点击不再触发', () => {
    const onConfirmRewrite = vi.fn()
    renderCard({ rewriteAlert: rewriteAlert(), onConfirmRewrite, confirmingRewrite: true })

    const button = screen.getByTestId('confirm-rewrite') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe('正在确认…')
    fireEvent.click(button)
    expect(onConfirmRewrite).not.toHaveBeenCalled()
  })

  it('不与既有区块打架：告警、更新结果、检查失败与事实行同时存在时都在', () => {
    renderCard({
      rewriteAlert: rewriteAlert(),
      lastAttempt: failedAttempt,
      updateState: state({ phase: 'failed', text: '连不上远程。检查网络、代理或 DNS' }),
    })

    expect(screen.getByTestId('rewrite-alert')).toBeTruthy()
    expect(screen.getByTestId('check-failure').textContent).toContain('最近一次检查失败')
    // 上次更新的失败结果仍可见（例如那次 pull 正是因改写被跳过/失败的），
    // 但告警在时不再给「更新失败」重试按钮
    expect(screen.getByTestId('update-result').textContent).toContain('更新失败')
    expect(screen.queryByRole('button', { name: '更新失败' })).toBeNull()
    // 事实行（落后 2）仍在
    expect(screen.getByTestId('status-summary').textContent).toContain('↓2')
  })

  it('告警优先于脏工作区门禁：不再显示「有改动，更新会跳过」，主词仍是待确认', () => {
    renderCard({
      rewriteAlert: rewriteAlert(),
      status: status({ dirty: true, dirtyCount: 1, dirtyTracked: 1, dirtyUntracked: 0 }),
    })
    const card = screen.getByTestId('status-summary')

    expect(card.textContent).toContain('待确认：上游历史被改写')
    expect(card.textContent).not.toContain('有改动，更新会跳过')
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
    // 改动事实仍在条件行里，只是不再宣称「更新会跳过」（此刻本就没有更新入口）
    expect(card.textContent).toContain('1 个文件改过还没提交')
  })

  it('没有告警（null）：行为不变——safe+canPull 仍给更新按钮，不出现告警块', () => {
    renderCard({ rewriteAlert: null })

    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
    expect(screen.queryByTestId('rewrite-alert')).toBeNull()
    expect(screen.queryByTestId('confirm-rewrite')).toBeNull()
    expect(screen.getByTestId('status-summary').textContent).toContain('可更新')
  })
})
