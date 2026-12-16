import { describe, expect, it, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router'
import type { RepoStatus, UpdateReport } from '@git-nest/core'
import { server } from '@/test/mocks/server'
import { FakeEventSource } from '@/test/setup'
import { formatRelative } from '@/lib/format'
import { ApiError } from '@/lib/api'
import { ProjectDetailPage } from '@/pages/ProjectDetailPage'
import { ProjectFormDialog } from '@/features/projects/ProjectFormDialog'
import {
  REWRITE_STILL_PENDING_MESSAGE,
  confirmRewriteErrorMessage,
  confirmRewriteMessage,
} from '@/features/updates/rewrite'
import { useUiStore } from '@/store/ui'

/**
 * 「编辑资料 → 保存」这条链路的回归。
 *
 * 踩过的坑：`useInvalidate()` 里用 `queryKeys.project(0)`（＝`['project', 0]`）
 * 当「所有详情」的前缀。TanStack 的失效是**前缀匹配**，`['project', 0]` 匹配不到
 * `['project', 5]`（那是「没选中项目」时 `enabled: false` 的占位键），
 * 于是**任何写操作都失效不掉详情缓存**：保存成功后服务端已经返回新数据，
 * 详情页却一直显示旧记录，用户会以为改动丢了。
 *
 * 所以这里用真实渲染 + msw 走一遍，并数一次详情接口被取了几次：
 * 只改数据结构的测试（比如直接断言 key 数组）挡不住这类「键写得看着对、
 * 前缀匹配却不成立」的错误。
 */

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { refetchOnWindowFocus: false, retry: false, staleTime: 10_000, gcTime: 0 },
    },
  })
}

const baseProject = {
  id: 5,
  name: 'canvas-editor',
  path: 'D:/repos/canvas-editor',
  remoteUrl: 'https://example.invalid/canvas-editor.git',
  category: 'tools',
  record: '旧记录：在 B 站看到的',
  addedAt: '2026-10-01T00:00:00Z',
  sortOrder: 1,
  tags: [] as { id: number; name: string; color: string | null }[],
  latestCheck: null,
  // 「最近一次尝试」；详情页的用例不关心它，但接口形状里它是必有的
  lastAttempt: null,
}

const okStatus: RepoStatus = {
  path: baseProject.path,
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
  remoteUrl: baseProject.remoteUrl,
  lastCommit: null,
  recommendation: null,
  status: 'up_to_date',
  error: null,
}

function renderDetail(client = makeClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/projects/5']}>
        {/* 「编辑资料」弹窗挂在窗口外壳上（整个应用只此一份），
            这里按应用现在的真实接法把它带上——测的是保存后的失效链路，
            不是弹窗挂在哪一层。 */}
        <ProjectFormDialog />
        <Routes>
          <Route path="/projects/:id" element={<ProjectDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  useUiStore.setState({ formOpen: false, editingId: null })
  /*
    详情页两个标签页都挂载（README 只是 hidden），所以即使切在概览也会读一次 readme。
    不给这条兜底，每个用例都会在 stderr 打一条 msw「未处理的请求」错误——测试仍过，
    但真正漏 mock 的错误会被淹没在这堆噪音里。
  */
  server.use(
    http.get('/api/projects/5/readme', () =>
      HttpResponse.json({ file: null, content: null, truncated: false, bytes: 0 }),
    ),
  )
})

describe('编辑资料保存后，详情页要跟着更新', () => {
  it('保存成功后重新取数，页面显示新记录', async () => {
    let current = { ...baseProject }
    let detailGets = 0

    server.use(
      http.get('/api/projects/5', () => {
        detailGets += 1
        return HttpResponse.json({ project: current })
      }),
      http.patch('/api/projects/5', async ({ request }) => {
        current = { ...current, ...((await request.json()) as object) }
        return HttpResponse.json({ project: current })
      }),
      http.get('/api/projects/5/status', () => HttpResponse.json({ status: okStatus })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )

    renderDetail()
    await waitFor(() => expect(screen.getByText(/旧记录/)).toBeTruthy())
    const getsBefore = detailGets

    // 「编辑资料」已收成纯图标按钮，文字在 title 里（可访问名认 title 兜底）
    fireEvent.click(screen.getByRole('button', { name: /编辑资料/ }))
    const box = (await screen.findByDisplayValue(/旧记录/)) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '新记录：改过了' } })
    fireEvent.click(screen.getByText('保存改动'))

    // 保存后必须**重新取一次**详情（失效键前缀对不上时不会取）
    await waitFor(() => expect(detailGets).toBeGreaterThan(getsBefore))
    await waitFor(() => expect(screen.getByText(/新记录/)).toBeTruthy())
    expect(screen.queryByText(/旧记录/)).toBeNull()
  })
})

describe('详情卡里的「更新」只在该出现的时候出现', () => {
  /*
    判据是 `canPull`（判决 safe **且**确实落后）：不是「落后 > 0」，也不是「判决 safe」
    ——「已是最新」也是 safe，但它没有东西可拉。

    不该出现的时候**不出现禁用态**：一个按下去只会被服务端跳过的按钮就是死控件。
    所以这里断言的是「按钮在不在」，不是「disabled 是不是 true」。
  */
  function renderWithRecommendation(recommendation: RepoStatus['recommendation']) {
    server.use(
      http.get('/api/projects/5', () => HttpResponse.json({ project: baseProject })),
      http.get('/api/projects/5/status', () =>
        HttpResponse.json({
          status: {
            ...okStatus,
            behind: recommendation?.behind ?? 0,
            ahead: recommendation?.ahead ?? 0,
            status: recommendation?.canPull ? 'behind' : 'up_to_date',
            recommendation,
          },
        }),
      ),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )
    return renderDetail()
  }

  it('能干净快进（safe + 落后）：给「更新」，而且是主按钮（蓝）', async () => {
    renderWithRecommendation({
      verdict: 'safe',
      ahead: 0,
      behind: 22,
      canPull: true,
      reason: '可以直接快进到远程的 22 个提交。',
    })

    const update = await screen.findByRole('button', { name: '更新' })
    expect(update.className).toContain('bg-accent')
    // 三枚动作都在，顺序是「动手的 → 先问远程的 → 只重读的」
    expect(screen.getByRole('button', { name: /联网同步/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /重读本地状态/ })).toBeTruthy()
  })

  it('已是最新（safe 但不能拉）：不给「更新」，免得按下去只会被跳过', async () => {
    renderWithRecommendation({
      verdict: 'safe',
      ahead: 0,
      behind: 0,
      canPull: false,
      reason: '已是最新，没有要拉的。',
    })

    await screen.findByTestId('status-summary')
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })

  it('别拉（rewritten）：不给「更新」', async () => {
    renderWithRecommendation({
      verdict: 'rewritten',
      ahead: null,
      behind: null,
      canPull: false,
      reason: '上游历史被改写过。',
    })

    await screen.findByTestId('status-summary')
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })
})

describe('「不用动」的时候，同一句话不说两遍', () => {
  /*
    状态卡的依据行写着「已是最新」，而 core 给这一档的理由也叫「已是最新，没有要拉的。」
    ——同一件事在两张字号上各写一遍，读起来像界面重复渲染了一次。判据是数据
    （`safe` + 不能拉 + 两边都没多出提交），不是匹配文案，所以这条测试钉的是
    「那一条数据组合下不出现理由」，不是某个字符串。
  */
  it('已是最新：状态词已经说了，理由那句不再出现', async () => {
    server.use(
      http.get('/api/projects/5', () =>
        HttpResponse.json({
          project: {
            ...baseProject,
            latestCheck: { checkedAt: '2026-10-18T06:30:00Z', status: 'up_to_date' },
          },
        }),
      ),
      http.get('/api/projects/5/status', () =>
        HttpResponse.json({
          status: {
            ...okStatus,
            recommendation: {
              verdict: 'safe',
              ahead: 0,
              behind: 0,
              canPull: false,
              reason: '已是最新，没有要拉的。',
            },
          },
        }),
      ),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )

    renderDetail()
    const card = await screen.findByTestId('status-summary')
    // 卡顶那个词走行动分类那一套（和清单的药丸、左栏同一份词表）：
    // 「safe 但没有可拉的」是**已同步**，不是判决表里的「可更新」
    // 这次检查已是 7 天前（stale），状态词要带限定语「上次看是最新」（text.ts 的
    // 话术降级：陈旧的远程结论不许说成肯定的「已是最新」）
    expect(card.textContent).toContain('已同步')
    expect(card.textContent).toContain('上次看是最新')
    expect(card.textContent).not.toContain('没有要拉的')
  })
  it('分叉：卡顶说「需要确认」，和清单那枚药丸同一个词', async () => {
    server.use(
      http.get('/api/projects/5', () => HttpResponse.json({ project: baseProject })),
      http.get('/api/projects/5/status', () =>
        HttpResponse.json({
          status: {
            ...okStatus,
            ahead: 3,
            behind: 2,
            status: 'diverged',
            recommendation: {
              verdict: 'diverged',
              ahead: 3,
              behind: 2,
              canPull: false,
              reason: '上游和本地都往前走了，不能快进，需要你自己决定怎么合。',
            },
          },
        }),
      ),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )

    renderDetail()
    const card = await screen.findByTestId('status-summary')
    // 判决表里这一档叫「要你决定」，但卡顶跟清单、左栏共用行动分类的词
    expect(card.textContent).toContain('需要确认')
    expect(card.textContent).not.toContain('要你决定')
    // 事实那句还在，两个方向都写清楚
    expect(card.textContent).toContain('已分叉')
  })
})

describe('目录不在了 / 读不出来，不许说成「不是 git 仓库」', () => {
  function renderWithStatus(status: RepoStatus) {
    server.use(
      http.get('/api/projects/5', () => HttpResponse.json({ project: baseProject })),
      http.get('/api/projects/5/status', () => HttpResponse.json({ status })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )
    return renderDetail()
  }

  it('missing：摘要行说的是「目录不在了」，与页面顶部横幅一致', async () => {
    renderWithStatus({
      ...okStatus,
      isRepo: false,
      branch: null,
      upstream: null,
      ahead: null,
      behind: null,
      status: 'missing',
      error: { kind: 'missing', message: '目录不在了' },
    })

    const line = await screen.findByTestId('status-summary')
    expect(line.textContent).toContain('目录不在了')
    expect(line.textContent).not.toContain('不是 git 仓库')
  })

  it('error（路径过长 / 读不出来）：照原样说「读不出状态」，不冒充确定结论', async () => {
    renderWithStatus({
      ...okStatus,
      isRepo: false,
      branch: null,
      upstream: null,
      ahead: null,
      behind: null,
      status: 'error',
      error: { kind: 'path_too_long', message: '路径 258 个字符，git 进不去' },
    })

    const line = await screen.findByTestId('status-summary')
    expect(line.textContent).toContain('读不出状态')
    expect(line.textContent).not.toContain('不是 git 仓库')
  })

  it('目录不在了、库里还留着上次远程检查：不许把那次检查的时间挂上来', async () => {
    // 那次检查属于「这个目录还在」的时候。挂在「目录不在了」旁边，读起来像刚查过它。
    server.use(
      http.get('/api/projects/5', () =>
        HttpResponse.json({
          project: {
            ...baseProject,
            latestCheck: { checkedAt: '2026-10-18T06:30:00Z', status: 'up_to_date' },
          },
        }),
      ),
      http.get('/api/projects/5/status', () =>
        HttpResponse.json({
          status: {
            ...okStatus,
            isRepo: false,
            branch: null,
            upstream: null,
            ahead: null,
            behind: null,
            lastCommit: null,
            status: 'missing',
            error: { kind: 'missing', message: '目录不在了' },
          },
        }),
      ),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )

    renderDetail()
    const line = await screen.findByTestId('status-summary')
    expect(line.textContent).toContain('目录不在了')
    expect(line.textContent).not.toContain('联网查的')
  })
})

/**
 * 「更新 / 检查结果」在详情页的接线：`project.lastAttempt` 要真的传进状态卡；
 * 检查和更新是两种任务（`sync.checking` vs apply 结果），互不冒充。
 */
describe('详情页 · 更新结果与检查失败可见', () => {
  const recommendation = {
    verdict: 'safe' as const,
    ahead: 0,
    behind: 22,
    canPull: true,
    reason: '可以直接快进到远程的 22 个提交。',
  }

  const behindStatus: RepoStatus = {
    ...okStatus,
    behind: 22,
    status: 'behind',
    recommendation,
  }

  const runningTask = (kind: 'check' | 'apply') => ({
    id: `task-${kind}`,
    kind,
    status: 'running',
    total: 1,
    done: 0,
    items: [{ projectId: 5, name: 'canvas-editor', state: 'pending' }],
  })

  function mockDetail(
    project: Record<string, unknown> = baseProject,
    status: RepoStatus = behindStatus,
  ) {
    server.use(
      http.get('/api/projects/5', () => HttpResponse.json({ project })),
      http.get('/api/projects/5/status', () => HttpResponse.json({ status })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )
  }

  it('检查失败（lastAttempt）在详情卡可见，显示的检查时间仍是更早那次成功', async () => {
    const lastSuccess = new Date(Date.now() - 2 * 86_400_000).toISOString()
    const failedAt = new Date(Date.now() - 5 * 60_000).toISOString()
    mockDetail(
      {
        ...baseProject,
        latestCheck: { checkedAt: lastSuccess, status: 'behind' },
        lastAttempt: {
          at: failedAt,
          status: 'error',
          error: { kind: 'network', message: '连不上远程。检查网络、代理或 DNS' },
        },
      },
      behindStatus,
    )

    renderDetail()
    const card = await screen.findByTestId('status-summary')
    const failure = screen.getByTestId('check-failure')
    expect(failure.textContent).toContain('最近一次检查失败')
    expect(failure.textContent).toContain('连不上远程。检查网络、代理或 DNS')
    expect(failure.textContent).toContain('更早一次成功')

    // 检查时间来自更早那次成功，不是失败时间——不能拿失败刷新 latestCheck
    const successRel = formatRelative(lastSuccess)
    const failedRel = formatRelative(failedAt)
    expect(successRel).not.toBe(failedRel)
    expect(card.textContent).toContain(`${successRel}联网查的`)
    expect(card.textContent).not.toContain(`${failedRel}联网查的`)
  })

  it('联网同步（check）只让同步按钮忙，更新按钮不显示更新中；check 任务不产出更新结果', async () => {
    mockDetail()
    server.use(
      http.post('/api/updates/check', () =>
        HttpResponse.json(runningTask('check'), { status: 202 }),
      ),
    )

    renderDetail()
    await screen.findByRole('button', { name: '更新' })
    fireEvent.click(screen.getByRole('button', { name: /联网同步/ }))

    const syncButton = (await screen.findByRole('button', { name: '同步中…' })) as HTMLButtonElement
    expect(syncButton.disabled).toBe(true)
    // 检查中：更新按钮仍是「更新」，不能误显示「更新中…」，也没有更新结果行
    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '更新中…' })).toBeNull()
    expect(screen.queryByTestId('update-result')).toBeNull()

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const source = FakeEventSource.instances[0]!
    source.emit({
      type: 'item',
      item: {
        projectId: 5,
        name: 'canvas-editor',
        state: 'done',
        result: {
          status: 'behind',
          ahead: 0,
          behind: 22,
          incoming: [],
          outgoing: [],
          tags: [],
          recommendation,
          upstreamSha: null,
          error: null,
        },
      },
      done: 1,
      total: 1,
    })
    source.emit({ type: 'finished', summary: { behind: 1 }, total: 1 })
    source.emit({ type: 'closed' })

    // 检查收尾后：同步按钮复位；check 结果不会被当成更新结果显示（stateOf 只认 apply）
    await waitFor(() => expect(screen.getByRole('button', { name: /联网同步/ })).toBeTruthy())
    expect(screen.queryByTestId('update-result')).toBeNull()
    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy()
  })

  it('更新失败：按钮按 phase 显示「更新失败」，原因在卡内可见（不只 title）', async () => {
    const message = '连不上远程。检查网络、代理或 DNS'
    mockDetail()
    server.use(
      http.post('/api/updates/apply', () =>
        HttpResponse.json(runningTask('apply'), { status: 202 }),
      ),
    )

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: '更新' }))

    const busy = (await screen.findByRole('button', { name: '更新中…' })) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(screen.queryByTestId('update-result')).toBeNull()

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const source = FakeEventSource.instances[0]!
    source.emit({
      type: 'item',
      item: {
        projectId: 5,
        name: 'canvas-editor',
        state: 'done',
        result: {
          outcome: 'failed',
          newCommits: 0,
          status: 'error',
          reason: null,
          error: { kind: 'network', message },
          summary: `失败：${message}`,
        },
      },
      done: 1,
      total: 1,
    })
    source.emit({ type: 'finished', summary: { failed: 1 }, total: 1 })
    source.emit({ type: 'closed' })

    // 按钮按 phase 显示「更新失败」（告警红），不是「已更新」
    const failedButton = await screen.findByRole('button', { name: '更新失败' })
    expect(failedButton.getAttribute('title')).toBe(`更新失败：${message}`)
    expect(failedButton.className).toContain('text-signal-bad')
    // 结果行可见，不只 title
    const result = screen.getByTestId('update-result')
    expect(result.textContent).toBe(`更新失败：${message}`)
    expect(result.className).toContain('text-signal-bad')
    expect(screen.getByTestId('status-summary').textContent).not.toContain('已更新')
  })
})

/**
 * 待确认改写告警：「我已确认，继续」在详情页的完整链路。
 *
 * 告警未确认时：更新入口关闭、告警块可见；**只有点确认按钮**才发
 * `POST /projects/:id/confirm-rewrite`。确认成功（`acknowledged=true`）→ hook
 * 失效清单 / 详情 / 状态 → 页面重取 → 告警消失、更新入口按服务端新状态出现。
 * 确认失败（`acknowledged=false` 且非 `alreadyConfirmed`，或请求本身失败）→
 * 告警保留，原因以可见 ErrorNote 贴在卡下。
 */
const rewriteAlertFixture = {
  remote: 'origin',
  upstreamRef: 'refs/heads/main',
  baselineSha: '1111111111111111111111111111111111111111',
  observedSha: '2222222222222222222222222222222222222222',
  verdict: 'rewritten' as const,
  detectedAt: '2026-10-06T00:00:00Z',
}

describe('详情页 · 待确认改写告警与「我已确认，继续」', () => {
  const alertProject = {
    ...baseProject,
    attention: 'blocked',
    rewriteAlert: rewriteAlertFixture,
  }
  const readyProject = {
    ...baseProject,
    attention: 'ready',
    rewriteAlert: null,
  }
  /** 现场状态仍算得出 canPull：用来证明「告警在时更新按钮必须收起」 */
  const canPullStatus: RepoStatus = {
    ...okStatus,
    behind: 2,
    status: 'behind',
    recommendation: {
      verdict: 'safe',
      ahead: 0,
      behind: 2,
      canPull: true,
      reason: '可以直接快进到远程的 2 个提交。',
    },
  }

  function mockAlertDetail(project: () => Record<string, unknown> = () => alertProject) {
    server.use(
      http.get('/api/projects/5', () => HttpResponse.json({ project: project() })),
      http.get('/api/projects/5/status', () => HttpResponse.json({ status: canPullStatus })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    )
  }

  it('点「我已确认，继续」→ POST 一次 → 成功后重取详情，告警消失、更新入口出现', async () => {
    let confirmed = false
    let detailGets = 0
    let posts = 0
    server.use(
      http.get('/api/projects/5', () => {
        detailGets += 1
        return HttpResponse.json({ project: confirmed ? readyProject : alertProject })
      }),
      http.get('/api/projects/5/status', () => HttpResponse.json({ status: canPullStatus })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
      http.post('/api/projects/5/confirm-rewrite', () => {
        posts += 1
        confirmed = true
        return HttpResponse.json({ acknowledged: true })
      }),
    )

    renderDetail()
    await screen.findByTestId('rewrite-alert')
    const card = await screen.findByTestId('status-summary')
    expect(card.textContent).toContain('待确认：上游历史被改写')
    // 告警未确认：即使现场状态算得出 canPull，也不给更新入口；也没发过 POST
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
    expect(posts).toBe(0)
    const getsBefore = detailGets

    fireEvent.click(screen.getByTestId('confirm-rewrite'))

    await waitFor(() => expect(posts).toBe(1))
    await waitFor(() => expect(detailGets).toBeGreaterThan(getsBefore))
    await waitFor(() => expect(screen.queryByTestId('rewrite-alert')).toBeNull())
    // 告警解除后按服务端状态恢复：可更新 → 更新按钮回来
    expect(await screen.findByRole('button', { name: '更新' })).toBeTruthy()
    // 成功不弹错误横幅
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('acknowledged=false 且服务端给了原因：告警保留，原因可见（ErrorNote）', async () => {
    let posts = 0
    mockAlertDetail()
    server.use(
      http.post('/api/projects/5/confirm-rewrite', () => {
        posts += 1
        return HttpResponse.json({
          acknowledged: false,
          report: { error: { kind: 'network', message: '连不上远程。检查网络、代理或 DNS' } },
        })
      }),
    )

    renderDetail()
    await screen.findByTestId('rewrite-alert')
    fireEvent.click(screen.getByTestId('confirm-rewrite'))

    await waitFor(() => expect(posts).toBe(1))
    const note = await screen.findByRole('alert')
    expect(note.textContent).toBe('连不上远程。检查网络、代理或 DNS')
    // 告警保留；更新入口仍关着
    expect(screen.getByTestId('rewrite-alert')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })

  it('acknowledged=false 且没有具体原因：显示兜底提示「确认后告警仍未解除…」', async () => {
    mockAlertDetail()
    server.use(
      http.post('/api/projects/5/confirm-rewrite', () => HttpResponse.json({ acknowledged: false })),
    )

    renderDetail()
    await screen.findByTestId('rewrite-alert')
    fireEvent.click(screen.getByTestId('confirm-rewrite'))

    const note = await screen.findByRole('alert')
    expect(note.textContent).toBe(REWRITE_STILL_PENDING_MESSAGE)
    expect(note.textContent).toContain('确认后告警仍未解除')
    expect(note.textContent).toContain('上游可能又被改写了')
    // 告警还在，更新入口仍关着
    expect(screen.getByTestId('rewrite-alert')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })

  it('alreadyConfirmed：不算失败（不弹错误），失效后告警照常消失', async () => {
    let confirmed = false
    server.use(
      http.get('/api/projects/5', () =>
        HttpResponse.json({ project: confirmed ? readyProject : alertProject }),
      ),
      http.get('/api/projects/5/status', () => HttpResponse.json({ status: canPullStatus })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
      http.post('/api/projects/5/confirm-rewrite', () => {
        confirmed = true
        return HttpResponse.json({ acknowledged: false, alreadyConfirmed: true })
      }),
    )

    renderDetail()
    await screen.findByTestId('rewrite-alert')
    fireEvent.click(screen.getByTestId('confirm-rewrite'))

    await waitFor(() => expect(screen.queryByTestId('rewrite-alert')).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('请求本身失败（HTTP 500）：ErrorNote 显示服务端原因，告警保留', async () => {
    mockAlertDetail()
    server.use(
      http.post('/api/projects/5/confirm-rewrite', () =>
        HttpResponse.json({ code: 'internal', message: '服务端出错了' }, { status: 500 }),
      ),
    )

    renderDetail()
    await screen.findByTestId('rewrite-alert')
    fireEvent.click(screen.getByTestId('confirm-rewrite'))

    const note = await screen.findByRole('alert')
    expect(note.textContent).toBe('服务端出错了')
    expect(screen.getByTestId('rewrite-alert')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '更新' })).toBeNull()
  })

  it('确认进行中：按钮禁用并显示「正在确认…」', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    mockAlertDetail()
    server.use(
      http.post('/api/projects/5/confirm-rewrite', async () => {
        await gate
        return HttpResponse.json({ acknowledged: true })
      }),
    )

    renderDetail()
    await screen.findByTestId('rewrite-alert')
    fireEvent.click(screen.getByTestId('confirm-rewrite'))

    await waitFor(() => {
      const button = screen.getByTestId('confirm-rewrite') as HTMLButtonElement
      expect(button.disabled).toBe(true)
      expect(button.textContent).toBe('正在确认…')
    })

    release()
    await waitFor(() => {
      const button = screen.getByTestId('confirm-rewrite') as HTMLButtonElement
      expect(button.textContent).toBe('我已确认，继续')
      expect(button.disabled).toBe(false)
    })
  })
})

/**
 * 确认响应的错误判定是纯函数，单独钉住——界面上的 ErrorNote 全从它来。
 */
describe('confirmRewriteMessage · 何时算确认成功', () => {
  it('acknowledged=true → 无错误', () => {
    expect(confirmRewriteMessage({ acknowledged: true })).toBeNull()
  })

  it('alreadyConfirmed=true → 不算失败（哪怕 acknowledged=false）', () => {
    expect(confirmRewriteMessage({ acknowledged: false, alreadyConfirmed: true })).toBeNull()
  })

  it('acknowledged=false 且 report 带 error：用服务端的具体原因', () => {
    const report = {
      error: { kind: 'network', message: '连不上远程' },
    } as unknown as UpdateReport
    expect(confirmRewriteMessage({ acknowledged: false, report })).toBe('连不上远程')
  })

  it('acknowledged=false 且没有原因：兜底提示说清「上游可能又被改写了」', () => {
    expect(confirmRewriteMessage({ acknowledged: false })).toBe(REWRITE_STILL_PENDING_MESSAGE)
    expect(confirmRewriteMessage({ acknowledged: false, report: null })).toBe(
      REWRITE_STILL_PENDING_MESSAGE,
    )
  })

  it('confirmRewriteErrorMessage：ApiError 用 message，未知错误用兜底文案', () => {
    expect(confirmRewriteErrorMessage(new ApiError(500, 'internal', '服务端出错了'))).toBe(
      '服务端出错了',
    )
    expect(confirmRewriteErrorMessage(new Error('boom'))).toBe('确认改写失败，请重试。')
  })
})
