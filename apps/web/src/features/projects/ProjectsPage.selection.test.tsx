import { beforeEach, describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { MemoryRouter, Route, Routes } from 'react-router'
import type {
  ProjectListItem,
  PullOutcome,
  RepoStatus,
  RewriteAlert,
  UpdateStatus,
} from '@git-nest/core'
import { server } from '@/test/mocks/server'
import { FakeEventSource } from '@/test/setup'
import { useUiStore } from '@/store/ui'
import { ProjectsPage } from './ProjectsPage'

/**
 * 清单页的**批量选择与顶部检查更新**（docs/BUSINESS-REVIEW.md §4.1 的「更高效的模型」）。
 *
 * 这组用例钉的是「100 个可更新仓库不必逐行点」背后的几条硬契约：
 * 1. 表头全选只作用于**当前筛选里可更新的仓库**（三态、不碰筛选外的选择）；
 * 2. 「更新全部可更新（N）」一键触发 apply，目标就是列表里的可更新项；
 * 3. 超阈值先确认，且确认后执行的是**弹出来那一刻记下的目标 ids**；
 * 4. 更新结束自动把成功项移出选择集（已更新 / 已是最新），跳过 / 失败留下供重试；
 * 5. 选择集跨筛选保留，但必须说清「其中 M 个在当前筛选外」并能一键清掉；
 * 6. 项目被移出清单后从选择集回收（失败时不回收）；
 * 7. 顶部「检查更新」走任务（POST /updates/check）并打开任务中心，不是旧的 auto-fetch 刷新；
 * 8. 任务取消时已结束的成功项照样清理，没轮到的不动。
 *
 * 任务进度用 `test/setup.ts` 的 FakeEventSource 推事件——没有真实网络，也不等定时器。
 */

// ── 夹具 ────────────────────────────────────────────────────────────────────

function project(
  id: number,
  name: string,
  overrides: Partial<ProjectListItem> = {},
): ProjectListItem {
  return {
    id,
    name,
    path: `D:/repos/${name}`,
    remoteUrl: `https://example.invalid/${name}.git`,
    isOwn: false,
    category: 'tools',
    record: '',
    addedAt: '2026-10-01T00:00:00Z',
    sortOrder: id,
    tags: [],
    latestCheck: {
      checkedAt: '2026-12-16T00:00:00Z',
      status: 'behind',
      aheadCount: 0,
      behindCount: 2,
      recommendation: null,
      incoming: [],
    },
    lastAttempt: null,
    attention: 'ready',
    rewriteAlert: null,
    hasLogo: false,
    projectType: null,
    ...overrides,
  }
}

/** 某一行对应的 lean 状态；ready 行给落后 2 个，其它行给已同步 */
function statusOf(p: ProjectListItem | undefined): RepoStatus {
  const ready = p?.attention === 'ready'
  return {
    path: p?.path ?? 'D:/repos/unknown',
    checkedAt: '2026-12-16T00:00:00Z',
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
    behind: ready ? 2 : 0,
    remoteUrl: p?.remoteUrl ?? null,
    lastCommit: null,
    recommendation: null,
    status: ready ? 'behind' : 'up_to_date',
    error: null,
  }
}

function idsOf(request: Request): number[] {
  const raw = new URL(request.url).searchParams.get('ids') ?? ''
  return raw
    .split(',')
    .filter(Boolean)
    .map((s) => Number(s))
}

/**
 * 安装清单页需要的那组接口：projects（按 category / q 过滤，和真服务端同口径）、
 * status、status/worktree、auto-fetch、settings。
 *
 * `rows` 用 getter 传：用例会在中途改某几行的 attention（模拟更新完的清单重取）。
 */
function installListApi({
  rows,
  dirtyIds = () => new Set<number>(),
  confirmThreshold = 20,
}: {
  rows: () => ProjectListItem[]
  dirtyIds?: () => Set<number>
  confirmThreshold?: number
}) {
  let settingsLoaded = false
  server.use(
    http.get('/api/projects', ({ request }) => {
      const url = new URL(request.url)
      const category = url.searchParams.get('category')
      const q = url.searchParams.get('q')
      let list = rows()
      if (category !== null) list = list.filter((p) => p.category === category)
      if (q) list = list.filter((p) => p.name.includes(q))
      return HttpResponse.json({ projects: list })
    }),
    http.get('/api/status', ({ request }) => {
      const byId = new Map(rows().map((p) => [p.id, p]))
      return HttpResponse.json({
        statuses: idsOf(request).map((id) => ({
          projectId: id,
          status: statusOf(byId.get(id)),
        })),
      })
    }),
    http.get('/api/status/worktree', ({ request }) => {
      const dirty = dirtyIds()
      return HttpResponse.json({
        worktrees: idsOf(request).map((id) => {
          const isDirty = dirty.has(id)
          return {
            projectId: id,
            worktree: {
              dirty: isDirty,
              dirtyCount: isDirty ? 1 : 0,
              dirtyTracked: isDirty ? 1 : 0,
              dirtyUntracked: 0,
            },
          }
        }),
      })
    }),
    http.get('/api/auto-fetch', () =>
      HttpResponse.json({ last: null, running: false, nextAt: null }),
    ),
    http.get('/api/settings', () => {
      settingsLoaded = true
      return HttpResponse.json({
        settings: {
          gitTimeoutMs: 120_000,
          concurrency: 4,
          confirmThreshold,
          readmeImages: false,
          scanDirs: [],
          imageHosts: [],
        },
      })
    }),
  )
  return { settingsLoaded: () => settingsLoaded }
}

function renderProjectsPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<ProjectsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function lastSource(): FakeEventSource {
  const source = FakeEventSource.instances[FakeEventSource.instances.length - 1]
  if (!source) throw new Error('还没建立进度流')
  return source
}

/** 一条 PullResult（apply 任务的逐项结果）；只填测试关心的字段，其余按 outcome 补齐 */
function pullResult(
  outcome: PullOutcome,
  overrides: {
    newCommits?: number
    reason?: string | null
    message?: string
    summary?: string
    status?: UpdateStatus
  } = {},
) {
  const { newCommits = 0, reason = null, message, summary, status } = overrides
  const fallbackStatus: UpdateStatus =
    outcome === 'updated' || outcome === 'already_up_to_date'
      ? 'up_to_date'
      : outcome === 'skipped'
        ? 'diverged'
        : 'error'
  return {
    outcome,
    newCommits,
    status: status ?? fallbackStatus,
    reason: outcome === 'skipped' ? reason : null,
    error: outcome === 'failed' && message ? { kind: 'network', message } : null,
    summary:
      summary ??
      (outcome === 'updated'
        ? `已更新 ${newCommits} 个提交`
        : outcome === 'already_up_to_date'
          ? '已是最新'
          : outcome === 'skipped'
            ? `跳过：${reason ?? ''}`
            : `失败：${message ?? ''}`),
  }
}

function runningTask(
  id: string,
  kind: 'check' | 'apply',
  targets: { id: number; name: string }[],
) {
  return {
    id,
    kind,
    status: 'running' as const,
    total: targets.length,
    done: 0,
    cancelRequested: false,
    items: targets.map((t) => ({ projectId: t.id, name: t.name, state: 'pending' as const })),
    ...(kind === 'check' ? { skipped: [] } : {}),
  }
}

const rewriteAlert: RewriteAlert = {
  remote: 'origin',
  upstreamRef: 'refs/heads/main',
  baselineSha: '1'.repeat(40),
  observedSha: '2'.repeat(40),
  verdict: 'rewritten',
  detectedAt: '2026-12-15T00:00:00Z',
}

beforeEach(() => {
  // store 是模块级单例：筛选项与任务中心开关都要从干净状态开始
  useUiStore.getState().clearFilters()
  useUiStore.setState({
    tasksOpen: false,
    scanOpen: false,
    trashOpen: false,
    formOpen: false,
    editingId: null,
    showArchived: false,
  })
})

// ── 表头全选 ────────────────────────────────────────────────────────────────

describe('表头全选当前可更新', () => {
  it('只选中当前筛选里可更新的行：三态切换、保留其它已选、取消全选只取消这些', async () => {
    const rows: ProjectListItem[] = [
      project(1, 'alpha'),
      project(2, 'beta'),
      project(3, 'gamma'),
      // 不可更新的三类：已同步 / 脏工作区（attention 仍 ready）/ 待确认改写
      project(4, 'delta', { attention: 'synced', latestCheck: null }),
      project(5, 'epsilon', { rewriteAlert }),
    ]
    const dirty = new Set([2])
    installListApi({ rows: () => rows, dirtyIds: () => dirty })

    renderProjectsPage()

    // 「有改动，会跳过」出现 = 状态与 worktree 两份数据都已合并进表格
    await screen.findByText('有改动，会跳过')
    expect(screen.getByRole('button', { name: '更新全部可更新（2）' })).toBeTruthy()

    // 行内勾选框仍只出现在可更新的行上（2 脏、4 已同步、5 待确认改写都没有）
    expect(screen.getByRole('checkbox', { name: '选中 alpha' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: '选中 gamma' })).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: '选中 beta' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '选中 delta' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '选中 epsilon' })).toBeNull()

    const header = () =>
      screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }) as HTMLInputElement

    expect(header().checked).toBe(false)
    expect(header().indeterminate).toBe(false)
    expect(header().getAttribute('title')).toContain('只选当前筛选里可更新的仓库（2 个）')

    // 点表头：全选当前可更新项
    fireEvent.click(header())
    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())
    expect(header().checked).toBe(true)
    expect(header().indeterminate).toBe(false)
    expect((screen.getByRole('checkbox', { name: '选中 alpha' }) as HTMLInputElement).checked).toBe(
      true,
    )
    expect((screen.getByRole('checkbox', { name: '选中 gamma' }) as HTMLInputElement).checked).toBe(
      true,
    )

    // 取消其中一行：部分选中 → 表头 indeterminate（不是 checked，也不是未选）
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 alpha' }))
    await waitFor(() => expect(screen.getByText('已选 1 个')).toBeTruthy())
    expect(header().checked).toBe(false)
    expect(header().indeterminate).toBe(true)

    // 再点表头（未全选）→ 补齐全部可更新项
    fireEvent.click(header())
    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())
    expect(header().checked).toBe(true)
    expect(header().indeterminate).toBe(false)

    // 已全选时再点表头：只取消这些可更新项，选择集清空
    fireEvent.click(header())
    await waitFor(() => expect(screen.queryByText(/已选 \d+ 个/)).toBeNull())
    expect(header().checked).toBe(false)
    expect(header().indeterminate).toBe(false)
    expect((screen.getByRole('checkbox', { name: '选中 alpha' }) as HTMLInputElement).checked).toBe(
      false,
    )
  })

  it('没有可更新项时表头是空 th（不摆一个按了也没用的全选框）', async () => {
    const rows = [project(1, 'alpha', { attention: 'synced', latestCheck: null })]
    installListApi({ rows: () => rows })

    renderProjectsPage()
    await screen.findByText('alpha')

    expect(screen.queryByRole('checkbox', { name: '全选当前可更新的仓库' })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /更新全部可更新/ })).toBeNull()
  })
})

// ── 更新全部可更新 + 结束清理 ────────────────────────────────────────────────

describe('更新全部可更新与任务结束清理', () => {
  it('一键触发 apply（目标=列表顺序的可更新项）；结束自动移出成功项、保留跳过/失败，并可重试', async () => {
    const rows: ProjectListItem[] = [
      project(1, 'alpha'),
      project(2, 'beta'),
      project(3, 'gamma'),
      project(4, 'delta'),
    ]
    installListApi({ rows: () => rows })

    const applyIds: number[][] = []
    server.use(
      http.post('/api/updates/apply', async ({ request }) => {
        const body = (await request.json()) as { ids: number[] }
        applyIds.push(body.ids)
        const names = new Map(rows.map((r) => [r.id, r.name]))
        return HttpResponse.json(
          runningTask(
            `apply-${applyIds.length}`,
            'apply',
            body.ids.map((id) => ({ id, name: names.get(id) ?? `#${id}` })),
          ),
          { status: 202 },
        )
      }),
    )

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（4）' })

    fireEvent.click(screen.getByRole('button', { name: '更新全部可更新（4）' }))

    // 目标：当前筛选里全部可更新项，按列表顺序；「更新全部」先把它们并入选择集
    await waitFor(() => expect(applyIds).toEqual([[1, 2, 3, 4]]))
    await waitFor(() => expect(screen.getByText('已选 4 个')).toBeTruthy())
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    const source = lastSource()
    // 逐项结果：1 已更新、2 已是最新、3 跳过、4 失败
    source.emit({
      type: 'item',
      item: {
        projectId: 1,
        name: 'alpha',
        state: 'done',
        result: pullResult('updated', { newCommits: 2 }),
      },
      done: 1,
      total: 4,
    })
    source.emit({
      type: 'item',
      item: {
        projectId: 2,
        name: 'beta',
        state: 'done',
        result: pullResult('already_up_to_date'),
      },
      done: 2,
      total: 4,
    })
    source.emit({
      type: 'item',
      item: {
        projectId: 3,
        name: 'gamma',
        state: 'done',
        result: pullResult('skipped', { reason: '工作区有改动' }),
      },
      done: 3,
      total: 4,
    })
    source.emit({
      type: 'item',
      item: {
        projectId: 4,
        name: 'delta',
        state: 'done',
        result: pullResult('failed', { message: '连不上远程' }),
      },
      done: 4,
      total: 4,
    })

    // 跑完后清单会重取：成功的那两项不再是 ready
    rows[0] = { ...rows[0]!, attention: 'synced', latestCheck: null }
    rows[1] = { ...rows[1]!, attention: 'synced', latestCheck: null }

    source.emit({
      type: 'finished',
      summary: { updated: 1, commits: 2, upToDate: 1, skipped: 1, failed: 1 },
      total: 4,
    })
    source.emit({ type: 'closed' })

    // 成功项（1、2）移出选择集；跳过/失败（3、4）保留 → 再点「更新选中的」就是重试
    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())
    await waitFor(() => {
      expect(screen.queryByRole('checkbox', { name: '选中 alpha' })).toBeNull()
      expect(screen.queryByRole('checkbox', { name: '选中 beta' })).toBeNull()
    })
    expect(
      (screen.getByRole('checkbox', { name: '选中 gamma' }) as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (screen.getByRole('checkbox', { name: '选中 delta' }) as HTMLInputElement).checked,
    ).toBe(true)

    // 现在当前可更新项只剩 3、4，且都已选中：表头是「全选」态
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '更新全部可更新（2）' })).toBeTruthy(),
    )
    expect(
      (screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }) as HTMLInputElement).checked,
    ).toBe(true)

    // 汇总仍按任务结果说四类（不是按选择集里剩几个去推）
    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 1 个，共 2 个提交')
    expect(summary.textContent).toContain('已是最新 1 个')
    expect(summary.textContent).toContain('跳过 1 个')
    expect(summary.textContent).toContain('失败 1 个')

    // 重试：只把剩下的 3、4 发给服务端；再次跳过/失败后仍留在选择集里
    fireEvent.click(screen.getByRole('button', { name: '更新选中的 2 个' }))
    await waitFor(() => expect(applyIds).toHaveLength(2))
    expect(applyIds[1]).toEqual([3, 4])
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))

    const second = lastSource()
    second.emit({
      type: 'item',
      item: {
        projectId: 3,
        name: 'gamma',
        state: 'done',
        result: pullResult('skipped', { reason: '工作区有改动' }),
      },
      done: 1,
      total: 2,
    })
    second.emit({
      type: 'item',
      item: {
        projectId: 4,
        name: 'delta',
        state: 'done',
        result: pullResult('failed', { message: '连不上远程' }),
      },
      done: 2,
      total: 2,
    })
    second.emit({
      type: 'finished',
      summary: { updated: 0, commits: 0, upToDate: 0, skipped: 1, failed: 1 },
      total: 2,
    })
    second.emit({ type: 'closed' })

    await waitFor(() =>
      expect(screen.getByTestId('batch-summary').textContent).toContain('已更新 0 个'),
    )
    expect(screen.getByText('已选 2 个')).toBeTruthy()
  })

  it('任务取消：已跑完且成功的项照样移出，没轮到的保留在选择集里', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha'), project(2, 'beta'), project(3, 'gamma')]
    installListApi({ rows: () => rows })

    const applyIds: number[][] = []
    server.use(
      http.post('/api/updates/apply', async ({ request }) => {
        const body = (await request.json()) as { ids: number[] }
        applyIds.push(body.ids)
        return HttpResponse.json(
          runningTask(
            'apply-cancel',
            'apply',
            body.ids.map((id) => ({ id, name: `#${id}` })),
          ),
          { status: 202 },
        )
      }),
    )

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（3）' })
    fireEvent.click(screen.getByRole('button', { name: '更新全部可更新（3）' }))

    await waitFor(() => expect(applyIds).toEqual([[1, 2, 3]]))
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    // 只有 1 号跑完了（已更新）；2、3 在取消后没有 result
    rows[0] = { ...rows[0]!, attention: 'synced', latestCheck: null }
    const source = lastSource()
    source.emit({
      type: 'item',
      item: {
        projectId: 1,
        name: 'alpha',
        state: 'done',
        result: pullResult('updated', { newCommits: 1 }),
      },
      done: 1,
      total: 3,
    })
    // finished 带 cancelled（服务端取消态）；不论任务状态记成 cancelled 还是 done，
    // 逐项结果都该按 outcome 处理
    source.emit({
      type: 'finished',
      summary: { updated: 1, commits: 1, upToDate: 0, skipped: 0, failed: 0, cancelled: 2 },
      cancelled: true,
      total: 3,
    })
    source.emit({ type: 'closed' })

    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: '选中 alpha' })).toBeNull())
    expect(
      (screen.getByRole('checkbox', { name: '选中 beta' }) as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (screen.getByRole('checkbox', { name: '选中 gamma' }) as HTMLInputElement).checked,
    ).toBe(true)
    // 取消项如实显示，且不涂失败色
    const summary = screen.getByTestId('batch-summary')
    expect(summary.textContent).toContain('已更新 1 个，共 1 个提交')
    expect(summary.textContent).toContain('已取消 2 个')
    expect(summary.querySelector('.text-signal-bad')).toBeNull()
  })

  it('已有勾选时仍可一键「更新全部可更新」：目标仍是全部可更新项，并把这批并入选择集', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha'), project(2, 'beta'), project(3, 'gamma')]
    installListApi({ rows: () => rows })

    const applyIds: number[][] = []
    server.use(
      http.post('/api/updates/apply', async ({ request }) => {
        const body = (await request.json()) as { ids: number[] }
        applyIds.push(body.ids)
        return HttpResponse.json(
          runningTask(
            'apply-all-with-picked',
            'apply',
            body.ids.map((id) => ({ id, name: `#${id}` })),
          ),
          { status: 202 },
        )
      }),
    )

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（3）' })

    // 只勾了 beta：此时「更新选中的 1 个」是主按钮，「更新全部可更新（3）」仍是次按钮且可点
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 beta' }))
    await waitFor(() => expect(screen.getByText('已选 1 个')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '更新全部可更新（3）' }))

    // 目标是当前筛选里全部可更新项（不只是勾过的那个），并把它们并入选择集
    await waitFor(() => expect(applyIds).toEqual([[1, 2, 3]]))
    await waitFor(() => expect(screen.getByText('已选 3 个')).toBeTruthy())
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    // 全部成功后选择集清空
    const source = lastSource()
    source.emit({
      type: 'item',
      item: { projectId: 1, name: 'alpha', state: 'done', result: pullResult('updated') },
      done: 1,
      total: 3,
    })
    source.emit({
      type: 'item',
      item: { projectId: 2, name: 'beta', state: 'done', result: pullResult('updated') },
      done: 2,
      total: 3,
    })
    source.emit({
      type: 'item',
      item: { projectId: 3, name: 'gamma', state: 'done', result: pullResult('already_up_to_date') },
      done: 3,
      total: 3,
    })
    source.emit({
      type: 'finished',
      summary: { updated: 2, commits: 2, upToDate: 1, skipped: 0, failed: 0 },
      total: 3,
    })
    source.emit({ type: 'closed' })
    await waitFor(() => expect(screen.queryByText(/已选 \d+ 个/)).toBeNull())
  })
})

// ── 阈值确认 ────────────────────────────────────────────────────────────────

describe('批量更新的阈值确认', () => {
  it('更新全部超过阈值先确认；取消不发请求也不污染选择集；确认后按全部目标更新', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha'), project(2, 'beta'), project(3, 'gamma')]
    const api = installListApi({ rows: () => rows, confirmThreshold: 2 })

    const applyIds: number[][] = []
    server.use(
      http.post('/api/updates/apply', async ({ request }) => {
        const body = (await request.json()) as { ids: number[] }
        applyIds.push(body.ids)
        return HttpResponse.json(
          runningTask(
            `apply-${applyIds.length}`,
            'apply',
            body.ids.map((id) => ({ id, name: `#${id}` })),
          ),
          { status: 202 },
        )
      }),
    )

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（3）' })
    await waitFor(() => expect(api.settingsLoaded()).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: '更新全部可更新（3）' }))

    // 先弹确认：标题/说明/按钮都带着目标数量；此时不能已经发出 apply
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('要更新 3 个仓库')
    expect(dialog.textContent).toContain('超过确认阈值 2 个')
    expect(applyIds).toHaveLength(0)
    expect(screen.queryByText(/已选 \d+ 个/)).toBeNull()

    // 取消：不更新、也不把目标并进选择集（弹窗关闭即复位）
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(applyIds).toHaveLength(0)
    expect(screen.queryByText(/已选 \d+ 个/)).toBeNull()
    expect(
      (screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }) as HTMLInputElement).checked,
    ).toBe(false)

    // 再来一次并确认：发 [1,2,3]，并把它们并入选择集（进度/清理围绕这批）
    fireEvent.click(screen.getByRole('button', { name: '更新全部可更新（3）' }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '更新 3 个' }))

    await waitFor(() => expect(applyIds).toEqual([[1, 2, 3]]))
    await waitFor(() => expect(screen.getByText('已选 3 个')).toBeTruthy())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    // 收尾：全部已更新 → 选择集清空
    const source = lastSource()
    source.emit({
      type: 'item',
      item: {
        projectId: 1,
        name: 'alpha',
        state: 'done',
        result: pullResult('updated', { newCommits: 1 }),
      },
      done: 1,
      total: 3,
    })
    source.emit({
      type: 'item',
      item: { projectId: 2, name: 'beta', state: 'done', result: pullResult('updated') },
      done: 2,
      total: 3,
    })
    source.emit({
      type: 'item',
      item: { projectId: 3, name: 'gamma', state: 'done', result: pullResult('updated') },
      done: 3,
      total: 3,
    })
    source.emit({
      type: 'finished',
      summary: { updated: 3, commits: 4, upToDate: 0, skipped: 0, failed: 0 },
      total: 3,
    })
    source.emit({ type: 'closed' })
    await waitFor(() => expect(screen.queryByText(/已选 \d+ 个/)).toBeNull())
  })

  it('「更新选中的」超过阈值：确认后执行弹出来那一刻记下的目标 ids（不是确认时的 picked）', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha'), project(2, 'beta')]
    const api = installListApi({ rows: () => rows, confirmThreshold: 1 })

    const applyIds: number[][] = []
    server.use(
      http.post('/api/updates/apply', async ({ request }) => {
        const body = (await request.json()) as { ids: number[] }
        applyIds.push(body.ids)
        return HttpResponse.json(runningTask('apply-captured', 'apply', []), { status: 202 })
      }),
    )

    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })
    await waitFor(() => expect(api.settingsLoaded()).toBe(true))

    // 先勾 beta 再勾 alpha → 选择集顺序 [2, 1]
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 beta' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 alpha' }))
    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '更新选中的 2 个' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('要更新 2 个仓库')

    /*
      弹窗开着的时候把 beta 取消勾选（真实用户被遮罩挡住，但键盘/辅助技术或并发
      状态变化都可能让 picked 变）。确认后执行的必须仍是弹出来那一刻的目标 [2, 1]，
      不能变成确认时 picked 里的 [1]——这正是 `confirmingBulk` 要记 ids 的原因。
    */
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 beta' }))
    await screen.findByText('已选 1 个')

    fireEvent.click(screen.getByRole('button', { name: '更新 2 个' }))

    await waitFor(() => expect(applyIds).toEqual([[2, 1]]))
    // 确认后选择集就是用户当前勾的 1 个（beta 已被取消勾选），不会把 2 又塞回去
    expect(screen.getByText('已选 1 个')).toBeTruthy()
  })
})

// ── 选择集跨筛选 / 隐藏提示 / 清掉筛选外 ────────────────────────────────────

describe('选择集跨筛选保留与清理', () => {
  const rows = (): ProjectListItem[] => [
    project(1, 'alpha'),
    project(2, 'beta'),
    project(3, 'gamma', { category: 'backups' }),
  ]

  it('切筛选后已选保留并提示「其中 M 个在当前筛选外」；清掉筛选外只保留当前筛选里的', async () => {
    installListApi({ rows })

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（3）' })

    // 全选当前 3 个可更新项
    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }))
    await waitFor(() => expect(screen.getByText('已选 3 个')).toBeTruthy())

    // 只看 tools：gamma（backups）被筛掉，但选择集跨筛选保留
    act(() => useUiStore.getState().setCategory('tools'))
    await screen.findByText('其中 1 个在当前筛选外')
    expect(screen.getByText('已选 3 个')).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: '选中 gamma' })).toBeNull()
    expect(
      (screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }) as HTMLInputElement).checked,
    ).toBe(true)

    // 清掉筛选外：只留下当前筛选里的 alpha、beta
    fireEvent.click(screen.getByRole('button', { name: '清掉筛选外' }))
    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())
    expect(screen.queryByText(/在当前筛选外/)).toBeNull()
    expect(screen.queryByRole('button', { name: '清掉筛选外' })).toBeNull()
    expect(
      (screen.getByRole('checkbox', { name: '选中 alpha' }) as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (screen.getByRole('checkbox', { name: '选中 beta' }) as HTMLInputElement).checked,
    ).toBe(true)

    // 清掉筛选后 gamma 回来、仍未选中；当前 3 个可更新只选了 2 个 → 表头呈部分选中
    fireEvent.click(screen.getByRole('button', { name: '清掉筛选' }))
    await screen.findByRole('button', { name: '更新全部可更新（3）' })
    await waitFor(() => {
      const header = screen.getByRole('checkbox', {
        name: '全选当前可更新的仓库',
      }) as HTMLInputElement
      expect(header.indeterminate).toBe(true)
      expect(header.checked).toBe(false)
    })
    expect(screen.getByText('已选 2 个')).toBeTruthy()
    expect(
      (screen.getByRole('checkbox', { name: '选中 gamma' }) as HTMLInputElement).checked,
    ).toBe(false)
  })

  it('表头取消全选只取消当前可更新项，保留筛选外的已选；随后「清掉筛选外」再清空', async () => {
    installListApi({ rows })

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（3）' })

    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }))
    await waitFor(() => expect(screen.getByText('已选 3 个')).toBeTruthy())

    act(() => useUiStore.getState().setCategory('tools'))
    await screen.findByText('其中 1 个在当前筛选外')

    // 当前筛选里可更新的是 alpha、beta，且都已选中 → 点表头取消它们，gamma 留在选择集
    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }))
    await waitFor(() => expect(screen.getByText('已选 1 个')).toBeTruthy())
    expect(
      (screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(
      (screen.getByRole('checkbox', { name: '选中 alpha' }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(
      (screen.getByRole('checkbox', { name: '选中 beta' }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(screen.getByText('其中 1 个在当前筛选外')).toBeTruthy()

    // 筛选外的那个还在选择集里：清掉筛选外之后选择集才真正空
    fireEvent.click(screen.getByRole('button', { name: '清掉筛选外' }))
    await waitFor(() => expect(screen.queryByText(/已选 \d+ 个/)).toBeNull())
    expect(screen.queryByText(/在当前筛选外/)).toBeNull()
  })
})

// ── 移到回收站：回收选择集、撤销条 ──────────────────────────────────────────

describe('移到回收站：回收选择集与撤销条', () => {
  it('移出成功后从选择集删掉、亮出撤销条；剩下的已选项保持勾选', async () => {
    const rows: ProjectListItem[] = [
      project(1, 'alpha'),
      project(2, 'beta'),
      project(3, 'gamma'),
    ]
    installListApi({ rows: () => rows })
    server.use(
      http.delete('/api/projects/:id', ({ params }) => {
        const id = Number(params.id)
        const at = rows.findIndex((r) => r.id === id)
        if (at >= 0) rows.splice(at, 1)
        return HttpResponse.json({ removed: id, trashId: 900 + id })
      }),
    )

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（3）' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }))
    await waitFor(() => expect(screen.getByText('已选 3 个')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '移到回收站 alpha' }))
    await screen.findByRole('dialog')
    // 弹窗终于改为「移到回收站」：说清可恢复、磁盘与历史不动，不再说记录被清掉
    const dialogText = screen.getByRole('dialog').textContent ?? ''
    expect(dialogText).toContain('把 alpha 移到回收站？')
    expect(dialogText).toContain('磁盘上的')
    expect(dialogText).toContain('恢复')
    expect(dialogText).not.toContain('一起清掉')
    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 撤销条摆在表格上方：说明移到了哪里、可以撤销、可以去看回收站
    const bar = await screen.findByTestId('undo-removal')
    expect(bar.textContent).toContain('已把 alpha 移到回收站')
    expect(bar.textContent).toContain('可恢复')
    expect(screen.getByRole('button', { name: '撤销' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '打开回收站' })).toBeTruthy()
    // 已移出的 alpha 不能继续留在批量目标里：3 → 2
    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '更新全部可更新（2）' })).toBeTruthy(),
    )
    expect(screen.queryByRole('checkbox', { name: '选中 alpha' })).toBeNull()
    expect(
      (screen.getByRole('checkbox', { name: '选中 beta' }) as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (screen.getByRole('checkbox', { name: '选中 gamma' }) as HTMLInputElement).checked,
    ).toBe(true)
  })

  it('移出失败不回收：选择集原样保留，错误在弹窗里可见', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha'), project(2, 'beta')]
    installListApi({ rows: () => rows })
    server.use(
      http.delete('/api/projects/:id', () =>
        HttpResponse.json({ message: '移出不掉：数据库正忙' }, { status: 500 }),
      ),
    )

    renderProjectsPage()
    await screen.findByRole('button', { name: '更新全部可更新（2）' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前可更新的仓库' }))
    await waitFor(() => expect(screen.getByText('已选 2 个')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '移到回收站 alpha' }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))

    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('移出不掉'))
    // 仍在弹窗里、没删成功：选择集不能被清掉
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('已选 2 个')).toBeTruthy()
    expect(screen.queryByTestId('undo-removal')).toBeNull()
  })

  it('撤销：POST /trash/:trashId/restore；成功后清掉撤销条，清单重取后项目回来', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha'), project(2, 'beta')]
    installListApi({ rows: () => rows })
    const restoreIds: number[] = []
    server.use(
      http.delete('/api/projects/:id', ({ params }) => {
        const id = Number(params.id)
        const at = rows.findIndex((r) => r.id === id)
        if (at >= 0) rows.splice(at, 1)
        return HttpResponse.json({ removed: id, trashId: 42 })
      }),
      http.post('/api/trash/:id/restore', ({ params }) => {
        restoreIds.push(Number(params.id))
        rows.push(project(1, 'alpha'))
        rows.sort((a, b) => a.id - b.id)
        return HttpResponse.json({ project: { id: 1, name: 'alpha' } })
      }),
    )

    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })
    fireEvent.click(screen.getByRole('button', { name: '移到回收站 alpha' }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))
    await screen.findByTestId('undo-removal')
    // 先等清单重取完（alpha 的行没了），再点撤销
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: '选中 alpha' })).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))

    await waitFor(() => expect(restoreIds).toEqual([42]))
    await waitFor(() => expect(screen.queryByTestId('undo-removal')).toBeNull())
    // 失效查询（useInvalidate）让清单重取：alpha 又回到列表里
    expect(await screen.findByRole('checkbox', { name: '选中 alpha' })).toBeTruthy()
    expect(screen.getByText('beta')).toBeTruthy()
  })

  it('撤销失败：原因可见、撤销条留着可重试；不冒充恢复成功', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha')]
    installListApi({ rows: () => rows })
    server.use(
      http.delete('/api/projects/:id', ({ params }) => {
        const id = Number(params.id)
        const at = rows.findIndex((r) => r.id === id)
        if (at >= 0) rows.splice(at, 1)
        return HttpResponse.json({ removed: id, trashId: 7 })
      }),
      http.post('/api/trash/:id/restore', () =>
        HttpResponse.json(
          { code: 'conflict', message: '这个路径已经在清单里了：D:/repos/alpha' },
          { status: 409 },
        ),
      ),
    )

    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })
    fireEvent.click(screen.getByRole('button', { name: '移到回收站 alpha' }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))
    await screen.findByTestId('undo-removal')

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('撤销失败：这个路径已经在清单里了：D:/repos/alpha')
    expect(screen.getByTestId('undo-removal')).toBeTruthy()
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '撤销' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
  })

  it('撤销条：「打开回收站」打开全局弹窗；「关闭」收起条子且不发写请求', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha')]
    installListApi({ rows: () => rows })
    let restores = 0
    server.use(
      http.delete('/api/projects/:id', ({ params }) => {
        const id = Number(params.id)
        const at = rows.findIndex((r) => r.id === id)
        if (at >= 0) rows.splice(at, 1)
        return HttpResponse.json({ removed: id, trashId: 3 })
      }),
      http.post('/api/trash/:id/restore', () => {
        restores += 1
        return HttpResponse.json({ project: { id: 1 } })
      }),
    )

    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })
    fireEvent.click(screen.getByRole('button', { name: '移到回收站 alpha' }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))
    await screen.findByTestId('undo-removal')

    fireEvent.click(screen.getByRole('button', { name: '打开回收站' }))
    expect(useUiStore.getState().trashOpen).toBe(true)
    // 只是打开回收站看一眼，撤销条还在（关掉回收站回来仍可撤销）
    expect(screen.getByTestId('undo-removal')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '关闭撤销提示' }))
    expect(screen.queryByTestId('undo-removal')).toBeNull()
    expect(restores).toBe(0)
  })
})

// ── 顶部「检查更新」与任务中心 ──────────────────────────────────────────────

describe('顶部检查更新（任务式）与任务中心', () => {
  it('点击「检查更新」：POST /updates/check（空 body）、打开任务中心、进行中禁用；不再走 auto-fetch 刷新', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha'), project(2, 'beta')]
    installListApi({ rows: () => rows })

    let autoFetchPosts = 0
    const checkBodies: unknown[] = []
    server.use(
      http.post('/api/auto-fetch', () => {
        autoFetchPosts += 1
        return HttpResponse.json({ summary: { at: new Date().toISOString(), projects: 0, checked: 0, skipped: 0, failed: 0 } })
      }),
      http.post('/api/updates/check', async ({ request }) => {
        checkBodies.push(await request.json())
        return HttpResponse.json(
          runningTask('check-1', 'check', [
            { id: 1, name: 'alpha' },
            { id: 2, name: 'beta' },
          ]),
          { status: 202 },
        )
      }),
    )

    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })

    // 先勾一个：检查任务不是更新任务，不能顺手把选择集清掉
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 alpha' }))
    await waitFor(() => expect(screen.getByText('已选 1 个')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))

    // 点击即打开任务中心（store 的 tasksOpen），不等任务启动完成
    await waitFor(() => expect(useUiStore.getState().tasksOpen).toBe(true))
    await waitFor(() => expect(checkBodies).toEqual([{}]))
    expect(autoFetchPosts).toBe(0)

    // checking：按钮禁用并转圈（避免连点造出多个任务）
    const checkingButton = () =>
      screen.getByRole('button', { name: '检查更新' }) as HTMLButtonElement
    await waitFor(() => expect(checkingButton().disabled).toBe(true))
    expect(checkingButton().querySelector('svg')?.getAttribute('class') ?? '').toContain(
      'animate-spin',
    )
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    // 任务收尾：检查不是 apply，选择集不受影响
    const source = lastSource()
    source.emit({
      type: 'finished',
      summary: { behind: 2, upToDate: 0, ahead: 0, diverged: 0, skipped: 0, failed: 0 },
      total: 2,
    })
    source.emit({ type: 'closed' })

    await waitFor(() => expect(checkingButton().disabled).toBe(false))
    expect(screen.getByText('已选 1 个')).toBeTruthy()
    expect(
      (screen.getByRole('checkbox', { name: '选中 alpha' }) as HTMLInputElement).checked,
    ).toBe(true)
  })

  it('检查启动失败：原因在按钮旁可见（role=alert），任务中心仍被打开', async () => {
    const rows: ProjectListItem[] = [project(1, 'alpha')]
    installListApi({ rows: () => rows })
    server.use(
      http.post('/api/updates/check', () =>
        HttpResponse.json({ message: '连不上后端，确认 apps/server 还在跑' }, { status: 500 }),
      ),
    )

    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('连不上后端')
    expect(useUiStore.getState().tasksOpen).toBe(true)
    // 启动失败后按钮恢复可点（用户能再试），且不会留下一个假「检查中」
    await waitFor(() => {
      const button = screen.getByRole('button', { name: '检查更新' }) as HTMLButtonElement
      expect(button.disabled).toBe(false)
      expect(button.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('animate-spin')
    })
    expect(FakeEventSource.instances).toHaveLength(0)
  })
})

// ── 暂停 / 归档 / 批量设置（第 2 批） ─────────────────────────────────────────

describe('每仓控制与批量设置', () => {
  it('已归档行不算可更新：不参与表头全选 / 更新全部，也不出现在批量选择里', async () => {
    const rows = () => [
      project(1, 'alpha'),
      project(2, 'archived-one', { archived: true }),
      project(3, 'paused-one', { paused: true }),
    ]
    installListApi({ rows })
    renderProjectsPage()

    // 归档隐藏时由服务端过滤；这里显式让列表返回归档行，页面自己也不能把它算进可更新
    await screen.findByRole('checkbox', { name: '选中 alpha' })
    expect(screen.queryByRole('checkbox', { name: '选中 archived-one' })).toBeNull()
    // 暂停行仍可手动勾选 / 更新
    expect(screen.getByRole('checkbox', { name: '选中 paused-one' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /更新全部可更新（2）/ })).toBeTruthy()
    expect(screen.getByText('已暂停')).toBeTruthy()
    expect(screen.getByText('已归档')).toBeTruthy()
  })

  it('勾选后打开「批量设置…」：弹窗针对已选的这批仓库', async () => {
    const rows = () => [project(1, 'alpha'), project(2, 'beta')]
    installListApi({ rows })
    server.use(
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )
    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 alpha' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选中 beta' }))
    fireEvent.click(screen.getByRole('button', { name: '批量设置…' }))

    expect(await screen.findByRole('dialog', { name: '批量设置 2 个仓库' })).toBeTruthy()
    // 默认什么都不改 → 应用按钮禁用（不会一打开就把标签/归档全盖掉）
    const apply = screen.getByRole('button', { name: '应用到 2 个仓库' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
  })

  it('打开「显示归档」后，列表查询带 includeArchived=1', async () => {
    const queries: string[] = []
    installListApi({ rows: () => [project(1, 'alpha')] })
    server.use(
      http.get('/api/projects', ({ request }) => {
        queries.push(new URL(request.url).search)
        return HttpResponse.json({
          projects: [project(1, 'alpha'), project(2, 'archived-one', { archived: true })],
        })
      }),
    )
    useUiStore.setState({ showArchived: true })
    renderProjectsPage()
    await screen.findByRole('checkbox', { name: '选中 alpha' })
    await waitFor(() => expect(queries.some((q) => q.includes('includeArchived=1'))).toBe(true))
    // 归档行不渲染勾选框（不参与批量）
    expect(screen.queryByRole('checkbox', { name: '选中 archived-one' })).toBeNull()
  })
})
