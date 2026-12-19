import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { queryKeys } from '@/lib/queryKeys'
import { useUiStore } from '@/store/ui'
import { TrashDialog } from './TrashDialog'
import type { TrashItem } from './queries'

/**
 * 回收站弹窗。
 *
 * 它要回答用户最担心的三件事，所以用例也围着这三件：
 * 1. 移出清单的项目在这里列得清楚（名称 / 路径 / 分类 / 标签 / 删除时间 / 记录预览）；
 * 2. 恢复能成功、失败原因可见（409 路径冲突、404 已不在列表里要刷新），
 *    且恢复 / 彻底删除之后让清单、标签、分类、设置等查询失效；
 * 3. 彻底删除必须先二次确认（不可恢复、磁盘不动）；彻底删除前会自动做一次数据库
 *    备份（文案里说清，成功后备份列表也失效）；关着的时候一个请求都不发。
 */

function makeItem(overrides: Partial<TrashItem> & { id: number; name: string }): TrashItem {
  const { id, name, ...rest } = overrides
  return {
    id,
    originalId: id + 100,
    name,
    path: `D:/repos/${name}`,
    category: 'tools',
    record: '',
    tags: [],
    paused: false,
    archived: false,
    addedAt: '2026-12-01T00:00:00Z',
    deletedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    ...rest,
  }
}

function makeClient(gcTime = 0) {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime } } })
}

function renderDialog(client = makeClient()) {
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <TrashDialog />
      </QueryClientProvider>,
    ),
  }
}

/** 只依赖 `vi.spyOn(client, 'invalidateQueries')` 的 `mock.calls`（不绑死 Vitest 的 Mock 泛型）。 */
type InvalidateSpy = { mock: { calls: ReadonlyArray<readonly unknown[]> } }

/** 把 `invalidateQueries` 的调用整理成 queryKey 字符串数组（真实调用是 `{ queryKey }`）。 */
function invalidatedKeys(spy: InvalidateSpy): string[] {
  return spy.mock.calls.map((call) => {
    const filters = call[0] as { queryKey?: unknown } | undefined
    return JSON.stringify(filters?.queryKey ?? null)
  })
}

beforeEach(() => {
  useUiStore.setState({ trashOpen: false })
})

describe('关闭与空态', () => {
  it('关着的时候什么都不渲染，也不发任何请求', async () => {
    let requests = 0
    server.use(
      http.get('/api/trash', () => {
        requests += 1
        return HttpResponse.json({ items: [] })
      }),
      http.get('/api/categories', () => {
        requests += 1
        return HttpResponse.json({ categories: [] })
      }),
    )

    const { container } = renderDialog()
    expect(container.firstChild).toBeNull()
    await new Promise((r) => setTimeout(r, 30))
    expect(requests).toBe(0)
  })

  it('点关闭只关掉弹窗，不再发新的请求', async () => {
    const items = [makeItem({ id: 1, name: 'alpha' })]
    let gets = 0
    let writes = 0
    server.use(
      http.get('/api/trash', () => {
        gets += 1
        return HttpResponse.json({ items })
      }),
      http.post('/api/trash/:id/restore', () => {
        writes += 1
        return HttpResponse.json({ project: { id: 1 } })
      }),
      http.delete('/api/trash/:id', () => {
        writes += 1
        return HttpResponse.json({ removed: 1 })
      }),
    )

    useUiStore.setState({ trashOpen: true })
    renderDialog()
    await screen.findByText('alpha')
    const getsAfterLoad = gets

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(useUiStore.getState().trashOpen).toBe(false)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 30))

    expect(gets).toBe(getsAfterLoad)
    expect(writes).toBe(0)
  })

  it('空态：说明移出清单的项目先落这里，并明确「回收站是空的」', async () => {
    server.use(http.get('/api/trash', () => HttpResponse.json({ items: [] })))
    useUiStore.setState({ trashOpen: true })
    renderDialog()

    const dialog = await screen.findByRole('dialog', { name: '回收站' })
    expect(await screen.findByText('回收站是空的')).toBeTruthy()
    // 说明说清了两条边界：恢复带走什么、彻底删除不动磁盘
    expect(dialog.textContent).toContain('恢复会把记录、标签、分类')
    expect(dialog.textContent).toContain('彻底删除不可恢复')
    expect(dialog.textContent).toContain('磁盘上的仓库始终不动')
    // 彻底删除前会自动备份：这句话必须在弹窗里，不能只藏在别处
    expect(dialog.textContent).toContain('彻底删除前会自动做一次数据库备份')
  })

  it('加载态：读取中…', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/trash', async () => {
        await gate
        return HttpResponse.json({ items: [makeItem({ id: 1, name: 'alpha' })] })
      }),
    )
    useUiStore.setState({ trashOpen: true })
    renderDialog()

    expect(await screen.findByText('读取中…')).toBeTruthy()
    await act(async () => {
      release()
    })
    expect(await screen.findByText('alpha')).toBeTruthy()
  })
})

describe('读取失败与列表', () => {
  it('读取失败：ErrorNote + 重试；重试成功后列出项目', async () => {
    let gets = 0
    server.use(
      http.get('/api/trash', () => {
        gets += 1
        if (gets === 1) {
          return HttpResponse.json({ code: 'internal', message: '数据库正忙' }, { status: 500 })
        }
        return HttpResponse.json({ items: [makeItem({ id: 5, name: 'alpha' })] })
      }),
    )
    useUiStore.setState({ trashOpen: true })
    renderDialog()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('读不到回收站：数据库正忙')
    // 不是「空」——错误态不能显示成「回收站是空的」
    expect(screen.queryByText('回收站是空的')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('alpha')).toBeTruthy()
    expect(gets).toBeGreaterThanOrEqual(2)
  })

  it('列表：名称、路径、分类显示名、标签、相对删除时间、记录预览（空则「没有记录」，过长截断）', async () => {
    const longRecord = '长'.repeat(200)
    const items = [
      makeItem({
        id: 1,
        name: 'alpha',
        path: 'D:/repos/alpha',
        category: 'tools',
        record: longRecord,
        tags: [
          { name: '后端', color: '#14506E' },
          { name: '学习', color: null },
        ],
        paused: true,
        archived: true,
      }),
      makeItem({
        id: 2,
        name: 'beta',
        path: 'D:/repos/beta',
        category: '',
        record: '   ',
        deletedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      }),
    ]
    server.use(http.get('/api/trash', () => HttpResponse.json({ items })))
    useUiStore.setState({ trashOpen: true })
    renderDialog()

    await screen.findByText('alpha')
    expect(screen.getByText('D:/repos/alpha')).toBeTruthy()
    expect(screen.getByText('工具')).toBeTruthy()
    expect(screen.getByText('未分类')).toBeTruthy()
    expect(screen.getByText('后端')).toBeTruthy()
    expect(screen.getByText('学习')).toBeTruthy()
    expect(screen.getByText('删除于 2 小时前')).toBeTruthy()
    expect(screen.getByText('删除于 3 天前')).toBeTruthy()
    expect(screen.getByText('已暂停')).toBeTruthy()
    expect(screen.getByText('已归档')).toBeTruthy()
    // 记录预览：截断到 120 字 + 省略号，完整内容只在 title 里
    expect(screen.getByText(`${'长'.repeat(120)}…`)).toBeTruthy()
    expect(screen.queryByText(longRecord)).toBeNull()
    // 空记录不假装有内容
    expect(screen.getByText('没有记录')).toBeTruthy()
    // 每项都有「恢复」「彻底删除」两个动作（可访问名带项目名，免得两个同名按钮分不清）
    expect(screen.getByRole('button', { name: '恢复 alpha' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '彻底删除 alpha' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '恢复 beta' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '彻底删除 beta' })).toBeTruthy()
  })
})

describe('恢复', () => {
  it('成功后从列表移除，并失效清单 / 详情 / 状态 / 标签 / 分类 / 设置 / README', async () => {
    let items = [makeItem({ id: 1, name: 'alpha' }), makeItem({ id: 2, name: 'beta' })]
    const restoreIds: number[] = []
    server.use(
      http.get('/api/trash', () => HttpResponse.json({ items })),
      http.post('/api/trash/:id/restore', ({ params }) => {
        const id = Number(params.id)
        restoreIds.push(id)
        items = items.filter((item) => item.id !== id)
        return HttpResponse.json({ project: { id: 10, name: 'alpha' } })
      }),
    )

    const client = makeClient(60_000)
    client.setQueryData(queryKeys.projects({ q: '' }), [])
    client.setQueryData(queryKeys.project(10), { id: 10 })
    client.setQueryData(queryKeys.statusBatch([10]), new Map())
    client.setQueryData(queryKeys.tags, [])
    client.setQueryData(queryKeys.categories, [])
    client.setQueryData(queryKeys.settings, {})
    client.setQueryData(queryKeys.readme(10, false), '')
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')

    useUiStore.setState({ trashOpen: true })
    renderDialog(client)
    await screen.findByText('alpha')

    fireEvent.click(screen.getByRole('button', { name: '恢复 alpha' }))

    await waitFor(() => expect(restoreIds).toEqual([1]))
    await waitFor(() => expect(screen.queryByText('alpha')).toBeNull())
    expect(screen.getByText('beta')).toBeTruthy()

    // 分类这条在弹窗里是**活跃**查询，失效后会立刻重取（isInvalidated 随即变回 false），
    // 所以“分类也被失效了”只能从 invalidateQueries 的调用上看；其余几族是闲置缓存，直接看状态。
    await waitFor(() => {
      const keys = invalidatedKeys(invalidateSpy)
      for (const key of [
        '["projects"]',
        '["project"]',
        '["status"]',
        '["tags"]',
        '["categories"]',
        '["settings"]',
        '["readme"]',
      ]) {
        expect(keys, `应该失效 ${key}`).toContain(key)
      }
    })

    await waitFor(() => {
      expect(client.getQueryState(queryKeys.projects({ q: '' }))?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.project(10))?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.statusBatch([10]))?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.tags)?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.settings)?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.readme(10, false))?.isInvalidated).toBe(true)
    })
  })

  it('409 路径冲突：服务端原因可见，项目仍留在回收站里', async () => {
    const items = [makeItem({ id: 1, name: 'alpha', path: 'D:/repos/alpha' })]
    server.use(
      http.get('/api/trash', () => HttpResponse.json({ items })),
      http.post('/api/trash/:id/restore', () =>
        HttpResponse.json(
          { code: 'conflict', message: '这个路径已经在清单里了：D:/repos/alpha' },
          { status: 409 },
        ),
      ),
    )
    useUiStore.setState({ trashOpen: true })
    renderDialog()
    await screen.findByText('alpha')

    fireEvent.click(screen.getByRole('button', { name: '恢复 alpha' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(
      '恢复「alpha」失败：这个路径已经在清单里了：D:/repos/alpha',
    )
    expect(screen.getByText('alpha')).toBeTruthy()
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '恢复 alpha' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
  })

  it('404：提示这条已经不在回收站里、列表已刷新，并重新取列表', async () => {
    let items = [makeItem({ id: 1, name: 'alpha' })]
    let gets = 0
    server.use(
      http.get('/api/trash', () => {
        gets += 1
        return HttpResponse.json({ items })
      }),
      http.post('/api/trash/:id/restore', () => {
        items = []
        return HttpResponse.json(
          { code: 'not_found', message: '回收站里没有这一条' },
          { status: 404 },
        )
      }),
    )
    useUiStore.setState({ trashOpen: true })
    renderDialog()
    await screen.findByText('alpha')
    const getsBefore = gets

    fireEvent.click(screen.getByRole('button', { name: '恢复 alpha' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('列表已刷新')
    expect(alert.textContent).toContain('可能已经在别处恢复或删除')
    await waitFor(() => expect(gets).toBeGreaterThan(getsBefore))
    // 刷新后列表变空，且错误说明仍留在上面（不是默默消失）
    expect(await screen.findByText('回收站是空的')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('列表已刷新')
  })
})

describe('彻底删除', () => {
  it('先二次确认（说明不可恢复、磁盘不动）；取消不删；确认后从列表移除并失效备份列表', async () => {
    let items = [makeItem({ id: 1, name: 'alpha' }), makeItem({ id: 2, name: 'beta' })]
    const deleteIds: number[] = []
    server.use(
      http.get('/api/trash', () => HttpResponse.json({ items })),
      http.delete('/api/trash/:id', ({ params }) => {
        const id = Number(params.id)
        deleteIds.push(id)
        items = items.filter((item) => item.id !== id)
        return HttpResponse.json({ removed: id })
      }),
    )
    // 这条用例要等 backups 键被失效，所以不能用 gcTime: 0（空闲查询会被立刻回收）
    const client = makeClient(60_000)
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')
    useUiStore.setState({ trashOpen: true })
    renderDialog(client)
    await screen.findByText('alpha')

    fireEvent.click(screen.getByRole('button', { name: '彻底删除 alpha' }))
    const confirm = await screen.findByRole('dialog', { name: '彻底删除「alpha」？' })
    expect(confirm.textContent).toContain('不可恢复')
    expect(confirm.textContent).toContain('磁盘上的')
    expect(confirm.textContent).toContain('D:/repos/alpha')
    expect(confirm.textContent).toContain('git 历史始终不动')
    // 还没确认：一个 DELETE 都不该发
    expect(deleteIds).toHaveLength(0)

    // 取消：什么都不删，项目还在
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '彻底删除「alpha」？' })).toBeNull(),
    )
    expect(deleteIds).toHaveLength(0)
    expect(screen.getByText('alpha')).toBeTruthy()

    // 再来一次并确认
    fireEvent.click(screen.getByRole('button', { name: '彻底删除 alpha' }))
    await screen.findByRole('dialog', { name: '彻底删除「alpha」？' })
    fireEvent.click(screen.getByRole('button', { name: '彻底删除' }))

    await waitFor(() => expect(deleteIds).toEqual([1]))
    await waitFor(() => expect(screen.queryByText('alpha')).toBeNull())
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '彻底删除「alpha」？' })).toBeNull(),
    )
    expect(screen.getByRole('dialog', { name: '回收站' })).toBeTruthy()
    expect(screen.getByText('beta')).toBeTruthy()

    // 彻底删除前服务端会自动留一份 pre-purge 备份 → 备份列表也要失效
    await waitFor(() => expect(invalidatedKeys(invalidateSpy)).toContain('["backups"]'))
  })

  it('彻底删除失败：原因可见，项目仍在回收站里', async () => {
    const items = [makeItem({ id: 1, name: 'alpha' })]
    let deletes = 0
    server.use(
      http.get('/api/trash', () => HttpResponse.json({ items })),
      http.delete('/api/trash/:id', () => {
        deletes += 1
        return HttpResponse.json(
          { code: 'internal', message: '删不掉：数据库正忙' },
          { status: 500 },
        )
      }),
    )
    useUiStore.setState({ trashOpen: true })
    renderDialog()
    await screen.findByText('alpha')

    fireEvent.click(screen.getByRole('button', { name: '彻底删除 alpha' }))
    await screen.findByRole('dialog', { name: '彻底删除「alpha」？' })
    fireEvent.click(screen.getByRole('button', { name: '彻底删除' }))

    await waitFor(() => expect(deletes).toBe(1))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('彻底删除「alpha」失败：删不掉：数据库正忙')
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '彻底删除「alpha」？' })).toBeNull(),
    )
    expect(screen.getByRole('dialog', { name: '回收站' })).toBeTruthy()
    expect(screen.getByText('alpha')).toBeTruthy()
  })
})
