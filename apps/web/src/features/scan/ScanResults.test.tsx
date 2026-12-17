import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { ScanResults } from './ScanResults'
import type { ScanResponse } from './scanQueries'

/**
 * 扫描结果 · 导入选项与导入后自动检查（第 2 批）。
 *
 * 两条用户价值：
 * 1. 扫出来的几十个仓库可以在导入时**显式**选分类/标签（不按目录名猜），
 *    不必导入后再逐个编辑；
 * 2. 导入成功后立刻对新建的仓库发起一次检查并打开任务中心——「导入后直接有结论」，
 *    而不是全部显示「没查过」等着用户一个一个点。
 */
const result: ScanResponse = {
  dir: 'D:/Git',
  candidates: 2,
  truncated: false,
  found: [
    {
      dir: 'D:/Git/alpha',
      name: 'alpha',
      remoteUrl: 'git@github.com:me/alpha.git',
      summary: 'alpha 摘要',
      summarySource: 'readme',
      alreadyTracked: false,
      projectId: null,
      projectName: null,
      projectCategory: null,
    },
    {
      dir: 'D:/Git/beta',
      name: 'beta',
      remoteUrl: null,
      summary: null,
      summarySource: 'none',
      alreadyTracked: false,
      projectId: null,
      projectName: null,
      projectCategory: null,
    },
  ],
}

function renderResults(overrides: Partial<Parameters<typeof ScanResults>[0]> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  })
  const onNotice = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ScanResults
          result={result}
          confirmThreshold={20}
          onNotice={onNotice}
          onRemove={vi.fn()}
          {...overrides}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { onNotice }
}

beforeEach(() => {
  useUiStore.setState({ tasksOpen: false })
})

describe('ScanResults · 导入选项与自动检查', () => {
  it('导入时发送显式分类/标签；成功后自动发起检查并打开任务中心', async () => {
    let importBody: Record<string, unknown> | null = null
    let checkBody: Record<string, unknown> | null = null
    server.use(
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
      http.get('/api/tags', () =>
        HttpResponse.json({ tags: [{ id: 1, name: '已有标签', color: null, projectCount: 0 }] }),
      ),
      http.post('/api/projects/import', async ({ request }) => {
        importBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({
          created: [
            { id: 11, name: 'alpha', path: 'D:/Git/alpha' },
            { id: 12, name: 'beta', path: 'D:/Git/beta' },
          ],
          skipped: [],
        })
      }),
      http.post('/api/updates/check', async ({ request }) => {
        checkBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({
          id: 'task-1',
          kind: 'check',
          status: 'running',
          total: 2,
          done: 0,
          items: [
            { projectId: 11, name: 'alpha', state: 'pending' },
            { projectId: 12, name: 'beta', state: 'pending' },
          ],
        })
      }),
      http.post('/api/updates/apply', () => HttpResponse.json({})),
    )

    const { onNotice } = renderResults()
    fireEvent.click(screen.getByText('全选'))
    // 分类下拉：选「工具」
    fireEvent.click(screen.getByRole('button', { name: '导入分类' }))
    fireEvent.click(screen.getByRole('option', { name: /工具/ }))
    // 标签：点一个已有标签
    fireEvent.click(await screen.findByRole('button', { name: '+ 已有标签' }))
    fireEvent.click(screen.getByRole('button', { name: /添加选中的 2 个/ }))

    await waitFor(() => expect(importBody).not.toBeNull())
    expect(importBody).toMatchObject({
      paths: ['D:/Git/alpha', 'D:/Git/beta'],
      category: 'tools',
      tagNames: ['已有标签'],
    })
    await waitFor(() => expect(checkBody).not.toBeNull())
    expect(checkBody).toEqual({ ids: [11, 12] })
    await waitFor(() => expect(useUiStore.getState().tasksOpen).toBe(true))
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('正在自动检查这 2 个仓库'))
  }, 20_000)

  it('导入成功但自动检查启动失败：明确说出来，不假装有结论', async () => {
    server.use(
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
      http.post('/api/projects/import', () =>
        HttpResponse.json({ created: [{ id: 11, name: 'alpha', path: 'D:/Git/alpha' }], skipped: [] }),
      ),
      http.post('/api/updates/check', () =>
        HttpResponse.json({ message: '没有可检查的项目' }, { status: 400 }),
      ),
    )
    const { onNotice } = renderResults()
    fireEvent.click(screen.getByText('全选'))
    fireEvent.click(screen.getByRole('button', { name: /添加选中的 2 个/ }))
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('自动检查没能启动')),
    )
    expect(useUiStore.getState().tasksOpen).toBe(false)
  })

  it('只选分类、不碰标签时不会把 tagNames 一起发出去', async () => {
    let importBody: Record<string, unknown> | null = null
    server.use(
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
      http.post('/api/projects/import', async ({ request }) => {
        importBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ created: [], skipped: [] })
      }),
    )
    renderResults()
    fireEvent.click(screen.getByText('全选'))
    fireEvent.click(screen.getByRole('button', { name: '导入分类' }))
    fireEvent.click(screen.getByRole('option', { name: /工具/ }))
    fireEvent.click(screen.getByRole('button', { name: /添加选中的 2 个/ }))
    await waitFor(() => expect(importBody).not.toBeNull())
    expect(importBody).toEqual({
      paths: ['D:/Git/alpha', 'D:/Git/beta'],
      category: 'tools',
      tagNames: [],
    })
  })
})
