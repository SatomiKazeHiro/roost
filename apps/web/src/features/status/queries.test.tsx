import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import type { RepoStatus } from '@git-nest/core'
import { server } from '@/test/mocks/server'
import {
  mergeWorktreeIntoStatuses,
  useReadyWorktrees,
  type WorktreeFlag,
} from './queries'

/**
 * ready 行的「工作区脏不脏」补充查询。
 *
 * 列表主状态故意是 lean 档（不含 dirty）；但不能因此让 ready 行在脏工作区上继续
 * 显示「可更新」。这一组钉住：只查 ready ids、分块/归一后的请求、null（未知）保留，
 * 以及合并时只覆盖 dirty 四个字段、不就地改缓存。
 */

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
}

const flag = (over: Partial<WorktreeFlag> = {}): WorktreeFlag => ({
  dirty: true,
  dirtyCount: 1,
  dirtyTracked: 1,
  dirtyUntracked: 0,
  ...over,
})

const baseStatus = (id: number, over: Partial<RepoStatus> = {}): RepoStatus =>
  ({
    path: `D:/repos/${id}`,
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
    behind: 2,
    remoteUrl: null,
    lastCommit: null,
    recommendation: null,
    status: 'behind',
    error: null,
    ...over,
  }) as RepoStatus

describe('useReadyWorktrees', () => {
  it('归一 id 后请求 /status/worktree，并把未知（null）原样保留', async () => {
    const urls: string[] = []
    server.use(
      http.get('/api/status/worktree', ({ request }) => {
        urls.push(request.url)
        return HttpResponse.json({
          worktrees: [
            { projectId: 3, worktree: null },
            { projectId: 5, worktree: flag() },
          ],
        })
      }),
    )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
    })

    const { result } = renderHook(() => useReadyWorktrees([5, 3]), {
      wrapper: wrapper(client),
    })

    await waitFor(() => expect(result.current.data?.get(5)?.dirty).toBe(true))
    expect(urls[0]).toContain('/api/status/worktree?ids=3,5')
    expect(result.current.data?.get(3)).toBeNull()
  })

  it('没有 ready 行时不发请求（空列表不该白跑 git）', async () => {
    let asked = 0
    server.use(
      http.get('/api/status/worktree', () => {
        asked += 1
        return HttpResponse.json({ worktrees: [] })
      }),
    )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
    })
    renderHook(() => useReadyWorktrees([]), { wrapper: wrapper(client) })
    await new Promise((r) => setTimeout(r, 50))
    expect(asked).toBe(0)
  })
})

describe('mergeWorktreeIntoStatuses', () => {
  it('只覆盖 dirty 四个字段；null/缺失保持原样；不修改入参', () => {
    const statuses = new Map<number, RepoStatus>([
      [1, baseStatus(1, { behind: 2 })],
      [2, baseStatus(2, { behind: 2 })],
    ])
    const worktrees = new Map<number, WorktreeFlag | null>([
      [1, flag({ dirty: true, dirtyCount: 2, dirtyTracked: 1, dirtyUntracked: 1 })],
      [2, null],
      [9, flag()],
    ])

    const merged = mergeWorktreeIntoStatuses(statuses, worktrees)!
    expect(merged.get(1)).toMatchObject({
      behind: 2,
      dirty: true,
      dirtyCount: 2,
      dirtyTracked: 1,
      dirtyUntracked: 1,
    })
    // 未知 ≠ 干净也 ≠ 脏：保留 lean 的默认值
    expect(merged.get(2)).toMatchObject({ dirty: false })
    // 没有对应 status 的 id 不凭空造一行
    expect(merged.has(9)).toBe(false)
    // 入参不被就地改写
    expect(statuses.get(1)?.dirty).toBe(false)
  })

  it('没有 worktree 数据时原样返回（不复制、不丢状态）', () => {
    const statuses = new Map<number, RepoStatus>([[1, baseStatus(1)]])
    expect(mergeWorktreeIntoStatuses(statuses, undefined)).toBe(statuses)
    expect(mergeWorktreeIntoStatuses(undefined, undefined)).toBeUndefined()
  })
})
