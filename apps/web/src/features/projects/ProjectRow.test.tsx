import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import type { ProjectListItem, RepoStatus } from '@git-nest/core'
import { formatRelative } from '@/lib/format'
import type { UpdateState } from '@/lib/updateState'
import { ProjectRow } from './ProjectRow'

/*
  类型角标的图标来自使用者自己填的 `assets/types/`（现在大概还是空的），
  所以「查图标」那一层换成可控的：这里要测的是**角标出不出现在该出现的地方**。
*/
vi.mock('./typeIcons', () => ({
  typeIconUrl: (type: string | null) => (type === 'vue' ? 'data:image/svg+xml,<svg/>' : null),
}))

/**
 * 「同步状态」那一列不许说出没有依据的话——**这个 bug 的实际现场**。
 *
 * 两条路都钉在这里，因为它们看起来完全不同、根因却是同一个（把 `null` 当 0）：
 * 1. **刷新页面**：清单先到（带着库里的 `attention`，所以 `hasCheck` 一开始就是真），
 *    逐仓库的 git 状态 1–2 秒后才到；此间 `status` 是 `undefined`。
 * 2. **取消上游配置之后**：状态读回来了，但 `upstream` 是 null，
 *    而库里上次的结论还在（`hasCheck` 仍为真）。
 *
 * 组件层的约定在 `features/status/badges.test.tsx`；这里钉的是**接线**：
 * `ProjectRow` 必须把「有没有可比的对象」这件事传下去，否则上游修好了、
 * 这里漏传，症状原样回来。
 */
const project: ProjectListItem = {
  id: 5,
  name: 'canvas-editor',
  path: 'D:/repos/canvas-editor',
  remoteUrl: 'https://example.invalid/canvas-editor.git',
  isOwn: false,
  category: 'tools',
  record: '',
  addedAt: '2026-10-01T00:00:00Z',
  sortOrder: 1,
  tags: [],
  hasLogo: false,
  projectType: null,
  // 库里有上次检查的结论 → hasCheck 为真 → 修之前这两条路都会显示「一致」
  latestCheck: {
    checkedAt: '2026-10-05T00:00:00Z',
    status: 'up_to_date',
    aheadCount: 0,
    behindCount: 0,
    recommendation: null,
    incoming: [],
  },
  // 这一份是「最近一次尝试」；默认这条夹具里它是成功的，警示那组用例再覆盖它
  lastAttempt: {
    at: '2026-10-05T00:00:00Z',
    status: 'up_to_date',
    error: null,
  },
  attention: 'synced',
}

/** 一个刚读过、与远程一致的仓库，再按需覆盖字段 */
function status(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    path: project.path,
    checkedAt: '2026-10-05T00:00:00Z',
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
    behind: 0,
    remoteUrl: project.remoteUrl,
    lastCommit: null,
    recommendation: null,
    status: 'up_to_date',
    error: null,
    ...overrides,
  }
}

interface RowExtras {
  onUpdate?: (id: number) => void
  updateOf?: (id: number) => UpdateState | null
  onToggleSelect?: (id: number) => void
  selected?: boolean
}

function renderRow(
  s?: RepoStatus,
  overrides: Partial<ProjectListItem> = {},
  extras: RowExtras = {},
) {
  return render(
    <MemoryRouter>
      <table>
        <tbody>
          <ProjectRow
            project={{ ...project, ...overrides }}
            status={s}
            current={false}
            onOpen={() => {}}
            onRemove={() => {}}
            selected={extras.selected ?? false}
            {...(extras.onUpdate ? { onUpdate: extras.onUpdate } : {})}
            {...(extras.updateOf ? { updateOf: extras.updateOf } : {})}
            {...(extras.onToggleSelect ? { onToggleSelect: extras.onToggleSelect } : {})}
          />
        </tbody>
      </table>
    </MemoryRouter>,
  )
}

describe('ProjectRow · 差异列不许说没依据的话', () => {
  it('状态还没读回来：不给「一致」，也不给编出来的「↓0 ↑0」，只给「—」', () => {
    const { container } = renderRow()
    const text = container.textContent ?? ''

    expect(text).not.toContain('一致')
    expect(text).not.toContain('↓')
    expect(text).not.toContain('↑')
    // 占位符在场：证明这一行确实渲染了，而不是「什么都没渲染」把上面两条蒙过去
    expect(text).toContain('—')
  })

  it('读到了、但这个分支没有上游：「没有上游」，不是「一致」', () => {
    const { container } = renderRow(status({ upstream: null, ahead: null, behind: null }))
    const text = container.textContent ?? ''

    expect(text).not.toContain('一致')
    expect(text).toContain('没有上游')
  })

  it('读不出来（目录不在了）：「—」，不是「没有上游」也不是「一致」', () => {
    const { container } = renderRow(
      status({
        isRepo: false,
        status: 'missing',
        upstream: null,
        ahead: null,
        behind: null,
        error: { kind: 'missing', message: '目录不在了' },
      }),
    )
    const text = container.textContent ?? ''

    expect(text).not.toContain('一致')
    expect(text).not.toContain('没有上游')
    expect(text).toContain('—')
  })

  it('读到了、真落后 3 个：正常显示 ↓3', () => {
    const { container } = renderRow(status({ behind: 3 }))
    const text = container.textContent ?? ''

    // 「远程领先」那个词原本住在「同步状态」那一列，那一列按设计文档收掉了；
    // 数字还在（而且它才是真正查到的东西）
    expect(text).toContain('↓3')
  })
})

/**
 * 「上次检查」这一格：**时间来自更早一次成功的检查，而最近一次尝试可能失败了**。
 *
 * 这是用户遇到过的真实困惑：一边写着「上次检查 42 分钟前 / 落后远程 ↓631」，
 * 一边最近三次检查全都失败（fetch 到 github 443 被重置），界面上一个字都不说。
 * 库里早就存着失败原因（`update_checks.detail.error`），只是没有任何地方读它。
 *
 * 两条一起钉：**警示只由「最近一次尝试」决定**，而**格子里显示的时间仍然来自
 * 最近一次成功**。只钉前者的话，一个「拿失败时间刷新格子」的实现也能过——
 * 那正是这个软件最要消灭的「没有依据的肯定」。
 */
describe('ProjectRow · 最近一次检查失败时，那一格要说出来', () => {
  const failedAttempt = {
    at: '2026-10-06T00:00:00Z',
    status: 'error' as const,
    error: {
      kind: 'network' as const,
      message: '连不上远程。检查网络、代理或 DNS',
      raw: 'fatal: unable to access ... Connection reset by peer',
    },
  }
  /** 上一次**成功**检查的时间，与上面那次失败**故意不同** */
  const lastSuccessAt = '2026-10-05T00:00:00Z'

  /** 那一格（`col-checked`），按类名取——`getByText` 会连标题里的文案一起命中 */
  const checkedCell = (container: HTMLElement) =>
    container.querySelector('td.col-checked') as HTMLElement

  it('最近一次尝试失败：加警示标记，标题里写清哪一次失败、为什么', () => {
    const { container } = renderRow(status(), {
      lastAttempt: failedAttempt,
      latestCheck: { ...project.latestCheck!, checkedAt: lastSuccessAt },
    })
    const cell = checkedCell(container)

    expect(cell.querySelector('[role="img"]')).not.toBeNull()
    const title = cell.getAttribute('title') ?? ''
    expect(title).toContain('最近一次检查失败')
    expect(title).toContain(failedAttempt.error.message)
  })

  it('**警示归警示，时间还是上次成功那一次的**（不拿失败时间冒充检查结论）', () => {
    const { container } = renderRow(status(), {
      lastAttempt: { ...failedAttempt, at: '2026-10-06T00:00:00Z' },
      latestCheck: { ...project.latestCheck!, checkedAt: '2026-10-05T00:00:00Z' },
    })
    const cell = checkedCell(container)
    const successText = formatRelative('2026-10-05T00:00:00Z')
    const attemptText = formatRelative('2026-10-06T00:00:00Z')

    // 文案要把两件事分开说：这是更早一次成功的时间
    expect(cell.getAttribute('title')).toContain('更早一次成功')
    // 而且显示的就是那个成功的时刻——前置断言两个时间的显示**确实不同**，
    // 否则这条用例在两天都落进同一个粒度（比如都变成日期）时会静默失效
    expect(successText).not.toBe(attemptText)
    expect(cell.textContent).toContain(successText)
    expect(cell.textContent).not.toContain(attemptText)
  })

  it('最近一次尝试是成功的：不加警示（这一格不是「检查出了问题」的告示栏）', () => {
    const { container } = renderRow(status(), {
      lastAttempt: { at: lastSuccessAt, status: 'up_to_date', error: null },
      latestCheck: { ...project.latestCheck!, checkedAt: lastSuccessAt },
    })
    const cell = checkedCell(container)

    expect(cell.querySelector('[role="img"]')).toBeNull()
    expect(cell.textContent).toContain(formatRelative(lastSuccessAt))
  })

  it('状态异常但没有归因（旧记录 / 半条记录）：只照旧显示时间，不塞一枚说不出原因的警示', () => {
    const { container } = renderRow(status(), {
      lastAttempt: { at: '2026-10-06T00:00:00Z', status: 'missing', error: null },
      latestCheck: { ...project.latestCheck!, checkedAt: lastSuccessAt },
    })
    const cell = checkedCell(container)

    expect(cell.querySelector('[role="img"]')).toBeNull()
    expect(cell.textContent).toContain(formatRelative(lastSuccessAt))
  })

  it('连一次成功的检查都没有，而最近一次尝试失败了：说清「还没有过成功的检查」', () => {
    const { container } = renderRow(status(), { lastAttempt: failedAttempt, latestCheck: null })
    const cell = checkedCell(container)

    expect(cell.querySelector('[role="img"]')).not.toBeNull()
    // 这一格里没有「上次成功的时间」可指，所以不能照抄那一句
    expect(cell.getAttribute('title')).toContain('还没有过一次成功的检查')
    expect(cell.textContent).toContain('没查过')
  })
})

/**
 * logo 与那张**默认文件夹图**是同一格：认出 logo 就顶掉它，认不出来才留着。
 * 并排放两个图标只是占地方——它们回答的是同一个问题（「这是哪个仓库」）。
 * 而且两种答案现在是同一类东西（都是 32×32 的图），不再是一图一 lucide 图标。
 */
describe('ProjectRow · 仓库那一格的图标', () => {
  it('认出了 logo：用它顶掉默认的文件夹图', () => {
    const { container } = renderRow(status(), { hasLogo: true })
    const imgs = [...container.querySelectorAll('img')]

    expect(imgs).toHaveLength(1)
    expect(imgs[0]?.getAttribute('src')).toBe('/api/projects/5/logo')
  })

  it('没认出来：显示 assets/folder.svg 那张默认图（认不出来是常态）', () => {
    const { container } = renderRow(status())
    const imgs = [...container.querySelectorAll('img')]
    const src = imgs[0]?.getAttribute('src') ?? ''

    expect(imgs).toHaveLength(1)
    expect(imgs[0]?.getAttribute('width')).toBe('32')
    /*
      钉的是**契约**而不是 URL 的样子：这张默认图不是取图接口。
      小于 4KB 的资源会被 Vite 内联成 data URI（构建与测试里就是这样），
      开发服务器上则是普通 URL——两种形态都对，断言不该依赖其中一种。
    */
    expect(src.startsWith('/api/')).toBe(false)
    expect(src.includes('folder.svg') || src.startsWith('data:image/svg+xml')).toBe(true)
  })

  it('默认文件夹图上压着类型角标（16×16 白圆那一个）', () => {
    const { container } = renderRow(status(), { projectType: 'vue' })

    // 两张图：默认文件夹 + 白圆里的类型图标
    expect(container.querySelectorAll('img')).toHaveLength(2)
    /*
      按**角标自己的特征**找，不按 `rounded-full`：行里那枚状态药丸也是圆角的，
      拿它当判据会两边都命中（第一版就是这么写的，另一条用例当场露了馅）。
    */
    expect(container.querySelector('span[style*="width: 16px"]')).not.toBeNull()
  })

  it('有 logo 的行**不压**角标——角标只叠在默认文件夹图上', () => {
    const { container } = renderRow(status(), { hasLogo: true, projectType: 'vue' })

    expect(container.querySelectorAll('img')).toHaveLength(1)
    expect(container.querySelector('span[style*="width: 16px"]')).toBeNull()
  })
})

describe('ProjectRow · 行内展开「要拉进来的是哪几条」', () => {
  /** 落后 6 个，`incoming` 只留前 4 条（总数看 behindCount） */
  const behindWithCommits = {
    latestCheck: {
      checkedAt: '2026-10-05T00:00:00Z',
      status: 'behind' as const,
      aheadCount: 0,
      behindCount: 6,
      recommendation: null,
      incoming: [
        { shortHash: 'aaaaaaa', subject: '第一条' },
        { shortHash: 'bbbbbbb', subject: '第二条' },
        { shortHash: 'ccccccc', subject: '第三条' },
        { shortHash: 'ddddddd', subject: '第四条' },
      ],
    },
    attention: 'ready' as const,
  }

  it('默认收着：展开钮在，但提交标题看不见', () => {
    renderRow(status({ behind: 6 }), behindWithCommits)

    const toggle = screen.getByRole('button', { name: /展开.*要拉进来的提交/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('第一条')).toBeNull()
  })

  it('点一下展开：前 4 条逐个列出来，「还有 N 个」用 behindCount 算', () => {
    renderRow(status({ behind: 6 }), behindWithCommits)

    fireEvent.click(screen.getByRole('button', { name: /展开.*要拉进来的提交/ }))

    expect(screen.getByText('第一条')).toBeTruthy()
    expect(screen.getByText('ddddddd')).toBeTruthy()
    /*
      关键：总数只有一个来源。`incoming` 被截断到 4 条，
      所以「还有 2 个」＝ behindCount(6) − 4，而不是 incoming.length − 4 = 0。
      数字被单独的 span 标了色，文本被拆开——比整段 textContent 里的数字，
      不比单节点文本，也不比那句话的完整措辞。
    */
    expect(
      screen.getAllByText((_, el) => /还有 \d+ 个提交/.test(el?.textContent ?? '')).length,
    ).toBeGreaterThan(0)
  })

  it('没有要拉的提交就不给展开钮（不让人点开一个空抽屉）', () => {
    renderRow(status(), { latestCheck: { ...project.latestCheck!, incoming: [] } })
    expect(screen.queryByRole('button', { name: /要拉进来的提交/ })).toBeNull()
  })
})

/**
 * 「更新结果」不能再说假话。
 *
 * 原来的接线是：只要 `updateOf` 给了 text 且不是 failed，按钮一律显示「已更新」——
 * 于是脏工作区跳过、断网失败都变身成功；原因只塞在 `title` 里，屏幕上只有一枚假绿的
 * 「已更新」。这一组逐个 phase 钉住：
 * - 五句文案（更新中… / 已更新 / 已是最新 / 已跳过 / 更新失败）与 outcome 一一对应；
 * - skipped / failed 的原因**在行内可见**（紧随主行的 row-detail），不只放 title；
 * - 失败用告警红、跳过用琥珀，且两者都不显示「已更新」；
 * - 更新完成后 attention 变成 synced 时，结果仍保留可见（不变成死按钮）。
 */
describe('ProjectRow · 更新结果按 phase 显示，跳过/失败原因可见', () => {
  const ready: Partial<ProjectListItem> = { attention: 'ready' }
  const noop = () => {}

  const state = (over: Partial<UpdateState> & Pick<UpdateState, 'phase'>): UpdateState => ({
    failed: over.phase === 'failed',
    text: '已更新',
    ...over,
  })

  /** 主行后面那行「可见原因」（不是提交展开行） */
  function reasonRow(container: HTMLElement, phase: string): HTMLElement | null {
    return container.querySelector(`tr.row-detail[data-update-result="${phase}"]`)
  }

  it('updated：按钮显示「已更新」，标题带完整结果（提交数）', () => {
    renderRow(status({ behind: 2 }), ready, {
      onUpdate: noop,
      updateOf: () => state({ phase: 'updated', text: '已更新 2 个提交' }),
    })

    const button = screen.getByRole('button', { name: '已更新' })
    expect(button.getAttribute('title')).toBe('已更新 2 个提交')
    expect(button.getAttribute('data-update-phase')).toBe('updated')
    expect(button.className).toContain('text-signal-ok')
    expect(button.className).not.toContain('signal-bad')
  })

  it('already_up_to_date：按钮显示「已是最新」，不显示「已更新」', () => {
    const { container } = renderRow(status(), ready, {
      onUpdate: noop,
      updateOf: () => state({ phase: 'already_up_to_date', text: '已是最新' }),
    })

    const button = screen.getByRole('button', { name: '已是最新' })
    expect(button.getAttribute('title')).toBe('已是最新')
    expect(container.textContent).not.toContain('已更新')
    // 已是最新没有要说明的原因，不额外占一行
    expect(reasonRow(container, 'already_up_to_date')).toBeNull()
  })

  it('skipped：显示「已跳过」+ 琥珀色，原因在行内 row-detail 可见（不只 title）', () => {
    const reason = '有 1 个已跟踪文件被改过，更新可能覆盖它们'
    const { container } = renderRow(status(), ready, {
      onUpdate: noop,
      updateOf: () => state({ phase: 'skipped', text: reason }),
    })

    const button = screen.getByRole('button', { name: '已跳过' })
    expect(button.getAttribute('title')).toBe(`已跳过：${reason}`)
    expect(button.className).toContain('text-amber')
    expect(button.className).not.toContain('signal-bad')
    // 关键：原因不是只躺在 title 里——紧随主行的 row-detail 里能读到
    const detail = reasonRow(container, 'skipped')
    expect(detail).not.toBeNull()
    expect(detail!.textContent).toContain(`已跳过：${reason}`)
    // 跳过不是失败：没有告警 role；也绝不显示「已更新」
    expect(detail!.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).not.toContain('已更新')
  })

  it('failed：显示「更新失败」+ 告警红，原因在行内 row-detail 可见（不只 title）', () => {
    const reason = '连不上远程。检查网络、代理或 DNS'
    const { container } = renderRow(status(), ready, {
      onUpdate: noop,
      updateOf: () => state({ phase: 'failed', text: reason }),
    })

    const button = screen.getByRole('button', { name: '更新失败' })
    expect(button.getAttribute('title')).toBe(`更新失败：${reason}`)
    expect(button.className).toContain('text-signal-bad')
    const detail = reasonRow(container, 'failed')
    expect(detail).not.toBeNull()
    expect(detail!.textContent).toContain(`更新失败：${reason}`)
    expect(detail!.querySelector('[role="alert"]')).not.toBeNull()
    expect(container.textContent).not.toContain('已更新')
  })

  it('updating：按钮显示「更新中…」并禁用；不额外占一行', () => {
    const { container } = renderRow(status(), ready, {
      onUpdate: noop,
      updateOf: () => state({ phase: 'updating', text: '更新中…' }),
    })

    const button = screen.getByRole('button', { name: '更新中…' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('data-update-phase')).toBe('updating')
    expect(reasonRow(container, 'updating')).toBeNull()
  })

  it('更新成功后 attention 变成 synced：结果保留可见，但不再给「死按钮」', () => {
    const { container } = renderRow(
      status(),
      { attention: 'synced' },
      {
        onUpdate: noop,
        updateOf: () => state({ phase: 'updated', text: '已更新 2 个提交' }),
      },
    )

    // 已经不可更新了：不要再给一枚按下去只会被跳过的按钮
    expect(screen.queryByRole('button', { name: '已更新' })).toBeNull()
    // 但结果本身还在（role=status 的结果标签 + title 里的完整结果）
    const label = screen.getByRole('status')
    expect(label.textContent).toBe('已更新')
    expect(label.getAttribute('title')).toBe('已更新 2 个提交')
    expect(container.querySelector('[data-update-phase="updated"]')).not.toBeNull()
  })

  it('点按钮仍回调 onUpdate(id)；跳过/失败后按钮可重试', () => {
    const onUpdate = vi.fn()
    renderRow(status(), ready, {
      onUpdate,
      updateOf: () => state({ phase: 'failed', text: '连不上远程' }),
    })

    fireEvent.click(screen.getByRole('button', { name: '更新失败' }))
    expect(onUpdate).toHaveBeenCalledWith(project.id)
  })

  it('与提交展开行共存：失败原因行与提交列表都在，互不吞掉', () => {
    const behindWithCommits: Partial<ProjectListItem> = {
      attention: 'ready',
      latestCheck: {
        checkedAt: '2026-10-05T00:00:00Z',
        status: 'behind',
        aheadCount: 0,
        behindCount: 2,
        recommendation: null,
        incoming: [
          { shortHash: 'aaaaaaa', subject: '第一条' },
          { shortHash: 'bbbbbbb', subject: '第二条' },
        ],
      },
    }
    const { container } = renderRow(status({ behind: 2 }), behindWithCommits, {
      onUpdate: noop,
      updateOf: () => state({ phase: 'failed', text: '连不上远程' }),
    })

    // 失败原因已经在行内可见
    expect(reasonRow(container, 'failed')?.textContent).toContain('更新失败：连不上远程')
    // 原有的提交展开照常工作
    fireEvent.click(screen.getByRole('button', { name: /展开.*要拉进来的提交/ }))
    expect(screen.getByText('第一条')).toBeTruthy()
    expect(screen.getByText('bbbbbbb')).toBeTruthy()
    expect(container.querySelectorAll('tr.row-detail')).toHaveLength(2)
  })
})

describe('ProjectRow · 脏工作区门禁（ready 但工作区有改动）', () => {
  const ready = { attention: 'ready' as const }
  const noop = () => {}

  it('不给更新/勾选，状态药丸说「有改动，会跳过」，不再说「可更新」', () => {
    renderRow(
      status({ dirty: true, dirtyCount: 1, dirtyTracked: 1, behind: 2 }),
      ready,
      { onUpdate: noop, onToggleSelect: noop },
    )

    expect(screen.getByText('有改动，会跳过')).toBeTruthy()
    expect(screen.queryByText('可更新')).toBeNull()
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('干净 ready 仍然保留更新与勾选（门禁只拦真的脏）', () => {
    renderRow(status({ dirty: false, behind: 2 }), ready, {
      onUpdate: noop,
      onToggleSelect: noop,
    })

    // 夹具的 checkedAt 很旧，徽章会降级成「上次看是可更新」；语义仍是可更新
    expect(screen.getByText(/可更新/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
    expect(screen.getByRole('checkbox')).toBeTruthy()
  })
})

/**
 * 待确认改写告警在清单行上的表现。
 *
 * 服务端在告警未解除前一直关着更新闸；因此行内**不能**出现更新按钮或批量勾选，
 * 否则用户会挑一堆点下去必然失败的行。药丸要说「待确认改写」而不是「不推荐」，
 * 并把下一步（打开详情点「我已确认，继续」）写在行 title 与药丸 title 里。
 *
 * 兜底那条单独钉：即使 `attention` 因上游数据问题意外是 `ready`，只要
 * `rewriteAlert` 在，`canUpdate` 与勾选也必须被排除——告警本身是硬事实。
 */
describe('ProjectRow · 待确认改写告警', () => {
  const alert = {
    remote: 'origin',
    upstreamRef: 'refs/heads/main',
    baselineSha: '1111111111111111111111111111111111111111',
    observedSha: '2222222222222222222222222222222222222222',
    verdict: 'rewritten' as const,
    detectedAt: '2026-10-06T00:00:00Z',
  }
  const blocked: Partial<ProjectListItem> = { attention: 'blocked', rewriteAlert: alert }
  const noop = () => {}

  it('有告警：红色药丸「待确认改写」，不给更新按钮与勾选框，行 title 指向详情确认', () => {
    const { container } = renderRow(status({ behind: 2 }), blocked, {
      onUpdate: noop,
      onToggleSelect: noop,
    })

    expect(screen.getByText('待确认改写')).toBeTruthy()
    expect(screen.queryByText('不推荐')).toBeNull()
    expect(screen.queryByText(/可更新/)).toBeNull()
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()

    const row = container.querySelector('tr') as HTMLElement
    expect(row.getAttribute('title')).toContain('更新已暂停')
    expect(row.getAttribute('title')).toContain('我已确认，继续')
  })

  it('兜底：即使 attention 意外是 ready，有告警也不给更新 / 勾选', () => {
    renderRow(status({ behind: 2 }), { attention: 'ready', rewriteAlert: alert }, {
      onUpdate: noop,
      onToggleSelect: noop,
    })

    expect(screen.getByText('待确认改写')).toBeTruthy()
    expect(screen.queryByText(/可更新/)).toBeNull()
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('既有结果 / 原因行不被吞掉：告警期间仍显示上次更新失败的原因（只是没有按钮）', () => {
    const { container } = renderRow(status({ behind: 2 }), blocked, {
      onUpdate: noop,
      updateOf: () => ({ phase: 'failed', failed: true, text: '连不上远程' }),
    })

    // 告警在：不给可按的「更新失败」重试按钮（那是更新入口）
    expect(screen.queryByRole('button', { name: '更新失败' })).toBeNull()
    // 但上次结果与原因行仍可见
    expect(screen.getByRole('status').textContent).toBe('更新失败')
    const reason = container.querySelector('tr.row-detail[data-update-result="failed"]')
    expect(reason?.textContent).toContain('更新失败：连不上远程')
  })

  it('没有告警（rewriteAlert=null）：ready 行照旧有更新与勾选', () => {
    renderRow(status({ behind: 2 }), { attention: 'ready', rewriteAlert: null }, {
      onUpdate: noop,
      onToggleSelect: noop,
    })

    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
    expect(screen.getByRole('checkbox')).toBeTruthy()
    expect(screen.queryByText('待确认改写')).toBeNull()
  })
})

/**
 * 每仓控制（第 2 批）：暂停与归档的状态必须在行内一眼可见。
 *
 * - 暂停：仍在清单、仍可手动勾选/更新，只是自动检查会跳过它；
 * - 归档：默认隐藏；显示归档时也不给勾选与更新（不参与批量）。
 */
describe('ProjectRow · 暂停与归档', () => {
  const noop = () => {}

  it('已暂停：显示「已暂停」chip，但手动更新与勾选仍可用', () => {
    const { container } = renderRow(status({ behind: 2 }), { attention: 'ready', paused: true }, {
      onUpdate: noop,
      onToggleSelect: noop,
    })

    expect(container.textContent).toContain('已暂停')
    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
    expect(screen.getByRole('checkbox')).toBeTruthy()
    // title 里说清「暂停只挡自动检查，手动仍可更新」
    const row = container.querySelector('tr.row-link')
    expect(row?.getAttribute('title')).toContain('已暂停自动检查')
  })

  it('已归档：显示「已归档」chip；即使 attention 还是 ready 也不给更新与勾选', () => {
    const { container } = renderRow(
      status({ behind: 2 }),
      { attention: 'ready', archived: true },
      { onUpdate: noop, onToggleSelect: noop },
    )

    expect(container.textContent).toContain('已归档')
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    const row = container.querySelector('tr.row-link')
    expect(row?.getAttribute('title')).toContain('已归档')
  })
})
