import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import type { ProjectListItem } from '@git-nest/core'
import { server } from '@/test/mocks/server'
import { RemoveDialog } from './RemoveDialog'

/**
 * 移到回收站的确认弹窗。
 *
 * 它把旧「移出清单」的硬删说法换成了「移到回收站」：**能恢复、磁盘与历史不动**。
 * 用例钉三件事：
 * 1. 标题 / 说明 / 确认按钮说的是「移到回收站」，不再说「记录和标签关联会一起清掉」；
 * 2. 成功后 `onRemoved` 收到 `{ id, trashId }`（撤销条要靠 trashId 调恢复）；
 * 3. 失败时错误可见、不调 `onRemoved` / `onClose`（成功才通知）。
 */

const project: ProjectListItem = {
  id: 3,
  name: 'alpha',
  path: 'D:/repos/alpha',
  remoteUrl: null,
  isOwn: false,
  category: 'tools',
  record: '一条记录',
  addedAt: '2026-10-01T00:00:00Z',
  sortOrder: 3,
  tags: [],
  latestCheck: null,
  lastAttempt: null,
  attention: 'unchecked',
  rewriteAlert: null,
  hasLogo: false,
  projectType: null,
}

function renderDialog(overrides: Partial<Parameters<typeof RemoveDialog>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const onClose = vi.fn()
  const onRemoved = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <RemoveDialog project={project} onClose={onClose} onRemoved={onRemoved} {...overrides} />
    </QueryClientProvider>,
  )
  return { onClose, onRemoved }
}

beforeEach(() => {
  server.use(
    http.delete('/api/projects/:id', () =>
      HttpResponse.json({ removed: 3, trashId: 42 }),
    ),
  )
})

describe('RemoveDialog', () => {
  it('标题 / 说明 / 确认按钮都改成「移到回收站」：可恢复、磁盘与历史不动', () => {
    renderDialog()

    const dialog = screen.getByRole('dialog', { name: '把 alpha 移到回收站？' })
    const text = dialog.textContent ?? ''
    expect(text).toContain('移到回收站')
    expect(text).toContain('D:/repos/alpha')
    expect(text).toContain('git 历史都不动')
    expect(text).toContain('恢复')
    expect(text).not.toContain('一起清掉')
    expect(screen.getByRole('button', { name: '移到回收站' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '留下' })).toBeTruthy()
  })

  it('成功：onRemoved 收到 { id, trashId }，然后关掉弹窗', async () => {
    const { onRemoved, onClose } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))

    await waitFor(() => expect(onRemoved).toHaveBeenCalledWith({ id: 3, trashId: 42 }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('失败：错误在弹窗里可见，不调 onRemoved / onClose（不假装成功）', async () => {
    server.use(
      http.delete('/api/projects/:id', () =>
        HttpResponse.json({ code: 'internal', message: '移出不掉：数据库正忙' }, { status: 500 }),
      ),
    )
    const { onRemoved, onClose } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('移出不掉：数据库正忙')
    expect(screen.getByRole('dialog', { name: '把 alpha 移到回收站？' })).toBeTruthy()
    expect(onRemoved).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})
