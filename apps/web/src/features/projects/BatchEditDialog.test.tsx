import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { server } from '@/test/mocks/server'
import { BatchEditDialog } from './BatchEditDialog'

/**
 * 批量设置弹窗（第 2 批）。
 *
 * 钉住「只改用户显式选的项目」：默认三项都是「不修改」，一打开就点应用是被禁用的；
 * 勾了什么才发什么（分类 / 标签整体替换 / 暂停 / 归档），不把没碰的字段一起覆盖。
 */
function renderDialog(ids = [1, 2], onClose = vi.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  })
  render(
    <QueryClientProvider client={client}>
      <BatchEditDialog ids={ids} onClose={onClose} />
    </QueryClientProvider>,
  )
  return { onClose }
}

describe('BatchEditDialog', () => {
  it('默认什么都不改，应用按钮禁用；不会在没选分类时顺手改标签/归档', () => {
    server.use(
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
    )
    renderDialog()
    const apply = screen.getByRole('button', { name: '应用到 2 个仓库' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
  })

  it('只发用户显式改的字段：分类 + 暂停 + 归档 + 标签整体替换', async () => {
    let body: Record<string, unknown> | null = null
    server.use(
      http.get('/api/tags', () =>
        HttpResponse.json({ tags: [{ id: 1, name: '旧标签', color: null, projectCount: 1 }] }),
      ),
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
      http.post('/api/projects/batch', async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ updated: [1, 2], missing: [] })
      }),
    )
    const { onClose } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '批量分类' }))
    fireEvent.click(screen.getByRole('option', { name: /工具/ }))

    fireEvent.click(screen.getByLabelText(/同时设置标签/))
    fireEvent.change(screen.getByLabelText('新标签'), { target: { value: '批量标签' } })
    fireEvent.keyDown(screen.getByLabelText('新标签'), { key: 'Enter' })

    fireEvent.click(screen.getByRole('button', { name: '自动检查设置' }))
    fireEvent.click(screen.getByRole('option', { name: '暂停自动检查' }))
    fireEvent.click(screen.getByRole('button', { name: '归档设置' }))
    fireEvent.click(screen.getByRole('option', { name: '归档（隐藏）' }))

    const apply = screen.getByRole('button', { name: '应用到 2 个仓库' })
    expect((apply as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(apply)

    await waitFor(() => expect(body).not.toBeNull())
    expect(body).toEqual({
      ids: [1, 2],
      category: 'tools',
      tagNames: ['批量标签'],
      paused: true,
      archived: true,
    })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('只改暂停时不带分类/标签/归档字段', async () => {
    let body: Record<string, unknown> | null = null
    server.use(
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
      http.post('/api/projects/batch', async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ updated: [1, 2], missing: [] })
      }),
    )
    renderDialog()
    fireEvent.click(screen.getByRole('button', { name: '自动检查设置' }))
    fireEvent.click(screen.getByRole('option', { name: '恢复自动检查' }))
    fireEvent.click(screen.getByRole('button', { name: '应用到 2 个仓库' }))
    await waitFor(() => expect(body).toEqual({ ids: [1, 2], paused: false }))
  })

  it('服务端失败时把原因显示出来，不关闭弹窗', async () => {
    server.use(
      http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
      http.get('/api/categories', () => HttpResponse.json({ categories: [] })),
      http.post('/api/projects/batch', () =>
        HttpResponse.json({ message: '没有这个分类：nope' }, { status: 400 }),
      ),
    )
    const onClose = vi.fn()
    renderDialog([1], onClose)
    fireEvent.click(screen.getByRole('button', { name: '归档设置' }))
    fireEvent.click(screen.getByRole('option', { name: '归档（隐藏）' }))
    fireEvent.click(screen.getByRole('button', { name: '应用到 1 个仓库' }))
    await waitFor(() => expect(screen.getByText(/没有这个分类/)).toBeTruthy())
    expect(onClose).not.toHaveBeenCalled()
  })
})
