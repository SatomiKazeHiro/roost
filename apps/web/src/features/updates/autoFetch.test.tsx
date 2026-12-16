import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { queryKeys } from '@/lib/queryKeys'
import { useProject, useProjects } from '@/features/projects/queries'
import {
  AUTO_FETCH_POLL_MS,
  useAutoFetchStatus,
  useAutoFetchWatch,
  type AutoFetchStatus,
} from './autoFetch'

/**
 * 自动检查结果到达界面（watcher 的边界）。
 *
 * 验收要求「不点按钮，auto-fetch 完成后 ≤60 秒列表与详情更新」。Watcher 的职责
 * 不是自己一直刷新，而是**只在 `last.at` 变成新的非空值时**失效清单/详情/状态：
 *
 * - 首次拿到状态不失效（页面刚打开时数据本来就是新的）；
 * - `running` 变了但 `last.at` 没变（一轮还在跑）不失效；
 * - 同一轮被轮询重复看到不失效；
 * - 服务重启让 `last` 变回 null 不失效，之后首轮跑完仍会触发；
 * - 失效范围只有 repo_state 三族（清单 / 详情 / 状态），不碰设置/标签/README。
 *
 * 这里不等真实的 12 秒轮询：手动 `refetchQueries` 触发与轮询**完全相同的**
 * 数据更新路径（useQuery 收到新响应 → effect 看见 `last.at` 变化），
 * 所以测的是 watcher 的判断，不受定时器抖动影响。轮询间隔本身单独断言在
 * 10–15 秒之间。
 */

function statusOf(at: string | null, running = false, failed = 0): AutoFetchStatus {
  return {
    last: at
      ? { at, projects: 2, checked: 2 - failed, skipped: 0, failed }
      : null,
    running,
    nextAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  }
}

describe('自动检查状态轮询', () => {
  it('轮询间隔在 10–15 秒之间：最迟 15 秒就能发现后台跑完的一轮', () => {
    expect(AUTO_FETCH_POLL_MS).toBeGreaterThanOrEqual(10_000)
    expect(AUTO_FETCH_POLL_MS).toBeLessThanOrEqual(15_000)
    // 远小于 60 秒验收预算（发现变化后失效重取是毫秒级）
    expect(AUTO_FETCH_POLL_MS).toBeLessThanOrEqual(60_000)
  })
})

describe('useAutoFetchWatch', () => {
  it('只在 last.at 变成新的非空值且非首次时失效 repo_state 三族', async () => {
    let payload: AutoFetchStatus = statusOf(null, false)
    server.use(http.get('/api/auto-fetch', () => HttpResponse.json(payload)))

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 60_000 } },
    })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    /** 走与轮询同一条路径：重新取一次 `GET /api/auto-fetch`，让 hook 收到新数据 */
    const poll = async () => {
      await act(async () => {
        await client.refetchQueries({ queryKey: queryKeys.autoFetch })
      })
    }

    const { result } = renderHook(
      () => {
        useAutoFetchWatch()
        return useAutoFetchStatus()
      },
      { wrapper },
    )

    // ① 首次观测（还没跑过）：不该失效任何缓存
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(invalidate).not.toHaveBeenCalled()

    // ② running 从 false → true，但 last.at 还是 null（一轮还在跑）：不失效
    payload = statusOf(null, true)
    await poll()
    await waitFor(() => expect(result.current.data?.running).toBe(true))
    expect(invalidate).not.toHaveBeenCalled()

    // ③ 首轮完成：last 从 null → A，失效清单 / 详情 / 状态三族
    const first = new Date(Date.now() - 60_000).toISOString()
    payload = statusOf(first, false, 1)
    await poll()
    await waitFor(() => expect(result.current.data?.last?.at).toBe(first))
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(3))
    const keysOf = () =>
      invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey))
    expect(keysOf()).toEqual([
      JSON.stringify(['projects']),
      JSON.stringify(['project']),
      JSON.stringify(['status']),
    ])

    // ④ 同一轮被再次看到（running 变了但 at 没变）：不重复失效
    invalidate.mockClear()
    payload = statusOf(first, true, 1)
    await poll()
    await waitFor(() => expect(result.current.data?.running).toBe(true))
    expect(invalidate).not.toHaveBeenCalled()

    // ⑤ 下一轮完成：at 从 A → B，再失效一次三族
    const second = new Date(Date.now() - 10_000).toISOString()
    payload = statusOf(second, false, 0)
    await poll()
    await waitFor(() => expect(result.current.data?.last?.at).toBe(second))
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(3))
    expect(keysOf()).toEqual([
      JSON.stringify(['projects']),
      JSON.stringify(['project']),
      JSON.stringify(['status']),
    ])

    // ⑥ 服务重启让 last 变回 null：不是「跑完了一轮」，不失效
    invalidate.mockClear()
    payload = statusOf(null, false)
    await poll()
    await waitFor(() => expect(result.current.data?.last).toBeNull())
    expect(invalidate).not.toHaveBeenCalled()

    // ⑦ 重启后的首轮跑完（last 从 null → C）：仍然要失效，
    //    不能因为上一次见过 A 就漏掉这次
    const third = new Date(Date.now() - 5_000).toISOString()
    payload = statusOf(third, false)
    await poll()
    await waitFor(() => expect(result.current.data?.last?.at).toBe(third))
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(3))
  })

  /**
   * 验收口径的集成版：挂载中的清单与详情查询，在自动检查完成（`last.at` 变化）
   * 之后**不点任何按钮**自己重取到新数据。`staleTime` 刻意设成 60 秒——
   * 数据不是「放久了变旧」才重取的，而是 watcher 失效触发的。
   */
  it('不点按钮：自动检查完成后清单与详情自动重取到新数据', async () => {
    let autoStatus: AutoFetchStatus = statusOf(null, false)
    let projectName = '旧名字'
    let listGets = 0
    let detailGets = 0
    server.use(
      http.get('/api/auto-fetch', () => HttpResponse.json(autoStatus)),
      http.get('/api/projects', () => {
        listGets += 1
        return HttpResponse.json({ projects: [{ id: 1, name: projectName }] })
      }),
      http.get('/api/projects/1', () => {
        detailGets += 1
        return HttpResponse.json({ project: { id: 1, name: projectName } })
      }),
    )

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 60_000 } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(
      () => {
        useAutoFetchWatch()
        return { list: useProjects({}), detail: useProject(1) }
      },
      { wrapper },
    )

    await waitFor(() => expect(result.current.list.data?.[0]?.name).toBe('旧名字'))
    await waitFor(() => expect(result.current.detail.data?.name).toBe('旧名字'))
    const listBefore = listGets
    const detailBefore = detailGets

    // 后台跑完一轮：服务端数据变了，自动状态里的 last.at 也变成新的
    projectName = '新名字'
    autoStatus = statusOf(new Date().toISOString(), false)
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.autoFetch })
    })

    await waitFor(() => expect(result.current.list.data?.[0]?.name).toBe('新名字'))
    await waitFor(() => expect(result.current.detail.data?.name).toBe('新名字'))
    expect(listGets).toBeGreaterThan(listBefore)
    expect(detailGets).toBeGreaterThan(detailBefore)
  })
})
