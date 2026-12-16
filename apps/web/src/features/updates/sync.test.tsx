import { describe, expect, it } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import type { ReactNode } from 'react'
import { server } from '@/test/mocks/server'
import { FakeEventSource } from '@/test/setup'
import { useSync } from './sync'

/**
 * `useSync` 的两条边界：
 *
 * 1. **check 与 apply 的忙分开**：`checking` 只认联网同步、`updating`（以及兼容别名
 *    `busy`）只认更新。否则详情页点「联网同步」时更新按钮会变成「更新中…」，
 *    批量选择区也会误显示「更新中」。
 * 2. **`stateOf` 只描述 apply**：check 任务一律 null；apply 结果严格按 outcome 映射，
 *    跳过/失败不再靠「有 text」冒充已更新。
 */

const task = (kind: 'check' | 'apply') => ({
  id: `task-${kind}`,
  kind,
  status: 'running' as const,
  total: 1,
  done: 0,
  items: [{ projectId: 5, name: 'canvas-editor', state: 'pending' as const }],
})

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function lastSource(): FakeEventSource {
  const source = FakeEventSource.instances[FakeEventSource.instances.length - 1]
  if (!source) throw new Error('还没建立进度流')
  return source
}

const checkReport = {
  status: 'behind' as const,
  ahead: 0,
  behind: 1,
  incoming: [],
  outgoing: [],
  tags: [],
  recommendation: null,
  upstreamSha: null,
  error: null,
}

describe('useSync · 检查与更新的忙分开', () => {
  it('联网同步（check）：checking=true，updating/busy=false，stateOf 不产出更新结果', async () => {
    server.use(
      http.post('/api/updates/check', () => HttpResponse.json(task('check'), { status: 202 })),
    )
    const { result } = renderHook(() => useSync(), { wrapper })

    act(() => {
      void result.current.syncOne(5)
    })
    await waitFor(() => expect(result.current.checking).toBe(true))
    expect(result.current.updating).toBe(false)
    // 批量选择区读的 busy 是 apply-only：检查中不能让它显示「更新中」
    expect(result.current.busy).toBe(false)
    expect(result.current.stateOf(5)).toBeNull()

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    lastSource().emit({
      type: 'item',
      item: { projectId: 5, name: 'canvas-editor', state: 'done', result: checkReport },
      done: 1,
      total: 1,
    })
    // 检查结果（UpdateReport）绝不能被当成更新结果显示
    expect(result.current.stateOf(5)).toBeNull()

    lastSource().emit({ type: 'finished', summary: { behind: 1 }, total: 1 })
    lastSource().emit({ type: 'closed' })
    await waitFor(() => expect(result.current.checking).toBe(false))
    expect(result.current.stateOf(5)).toBeNull()
  })

  it('更新（apply）：updating/busy=true，checking=false；stateOf 按 outcome 映射（跳过不显示已更新）', async () => {
    const reason = '有 1 个已跟踪文件被改过，更新可能覆盖它们'
    server.use(
      http.post('/api/updates/apply', () => HttpResponse.json(task('apply'), { status: 202 })),
    )
    const { result } = renderHook(() => useSync(), { wrapper })

    act(() => {
      void result.current.updateOne(5)
    })
    await waitFor(() => expect(result.current.updating).toBe(true))
    expect(result.current.busy).toBe(true)
    expect(result.current.checking).toBe(false)
    // 任务快照（POST 返回）到了之后，item 才是 pending/running → updating
    await waitFor(() =>
      expect(result.current.stateOf(5)).toMatchObject({ phase: 'updating', failed: false }),
    )

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    lastSource().emit({
      type: 'item',
      item: {
        projectId: 5,
        name: 'canvas-editor',
        state: 'done',
        result: {
          outcome: 'skipped',
          newCommits: 0,
          status: 'dirty',
          reason,
          error: null,
          summary: `跳过：${reason}`,
        },
      },
      done: 1,
      total: 1,
    })
    await waitFor(() => expect(result.current.stateOf(5)?.phase).toBe('skipped'))
    expect(result.current.stateOf(5)).toEqual({ phase: 'skipped', failed: false, text: reason })

    lastSource().emit({ type: 'finished', summary: { skipped: 1 }, total: 1 })
    lastSource().emit({ type: 'closed' })
    await waitFor(() => expect(result.current.updating).toBe(false))
    expect(result.current.busy).toBe(false)
    // 关闭后结果仍留着给界面显示（直到下一次任务覆盖）
    expect(result.current.stateOf(5)?.phase).toBe('skipped')
  })

  it('失败（failed）映射成 failed/failed=true，不是 skipped；未轮到 / 别的项目返回 null', async () => {
    const message = '连不上远程。检查网络、代理或 DNS'
    server.use(
      http.post('/api/updates/apply', () => HttpResponse.json(task('apply'), { status: 202 })),
    )
    const { result } = renderHook(() => useSync(), { wrapper })

    act(() => {
      void result.current.updateMany([5])
    })
    await waitFor(() => expect(result.current.updating).toBe(true))

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    lastSource().emit({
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
    await waitFor(() => expect(result.current.stateOf(5)?.phase).toBe('failed'))
    expect(result.current.stateOf(5)).toEqual({ phase: 'failed', failed: true, text: message })
    // 没轮到 / 不存在的项目：null（不是「已更新」）
    expect(result.current.stateOf(99)).toBeNull()

    lastSource().emit({ type: 'finished', summary: { failed: 1 }, total: 1 })
    lastSource().emit({ type: 'closed' })
    await waitFor(() => expect(result.current.updating).toBe(false))
  })

  it('apply 之后再联网同步：检查任务一开始，旧 apply 结果不再被 stateOf 当作当前更新状态', async () => {
    server.use(
      http.post('/api/updates/apply', () => HttpResponse.json(task('apply'), { status: 202 })),
      http.post('/api/updates/check', () => HttpResponse.json(task('check'), { status: 202 })),
    )
    const { result } = renderHook(() => useSync(), { wrapper })

    act(() => {
      void result.current.updateOne(5)
    })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    lastSource().emit({
      type: 'item',
      item: {
        projectId: 5,
        name: 'canvas-editor',
        state: 'done',
        result: {
          outcome: 'updated',
          newCommits: 2,
          status: 'up_to_date',
          reason: null,
          error: null,
          summary: '已更新 2 个提交',
        },
      },
      done: 1,
      total: 1,
    })
    lastSource().emit({ type: 'finished', summary: { updated: 1, commits: 2 }, total: 1 })
    lastSource().emit({ type: 'closed' })
    await waitFor(() => expect(result.current.updating).toBe(false))
    expect(result.current.stateOf(5)?.phase).toBe('updated')

    act(() => {
      void result.current.syncAll()
    })
    await waitFor(() => expect(result.current.checking).toBe(true))
    expect(result.current.updating).toBe(false)
    expect(result.current.busy).toBe(false)
    // 任务已经是 check：不再把上一轮 apply 的结果当成本次更新状态
    await waitFor(() => expect(result.current.stateOf(5)).toBeNull())
  })
})
