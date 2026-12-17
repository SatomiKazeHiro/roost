import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { http, HttpResponse } from 'msw'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { App } from './App'

/**
 * ErrorBoundary 接进 App 之后的行为。
 *
 * 单独测 ErrorBoundary 组件只能证明它自己能用；这条测的是**接线**：
 * 页面渲染抛错时，外壳（标题栏）还得在，用户不能只看到白屏。
 *
 * 用 `vi.mock` 让项目详情页抛错来触发（它是最容易拿到意外数据的那个页面）。
 */

vi.mock('@/pages/ProjectDetailPage', () => ({
  ProjectDetailPage: () => {
    throw new Error('详情页炸了')
  },
}))

/**
 * 「编辑资料」弹窗挂在组合根上（`App.tsx`），整个应用只此一份；它在
 * `ErrorBoundary` 之外，所以页面炸了它也还在。它无条件拉一次标签列表。
 *
 * 不 mock 的话 msw 会报「拦截到没有 handler 的请求」——而这个报错**不一定
 * 让用例变红**（查询失败被 react-query 吞掉，测试可能已经结束了）。
 * 也就是说过日子它会变成一条「测试通过但压根没打到接口」的假绿，
 * 而这里恰恰要证明的是外壳的接线。加一条空的标签列表把这条路堵上。
 *
 * App 渲染清单工作区（`Workspace` → `ProjectsPage`），所以它还会打：
 * - `GET /api/projects`：清单（空清单，避免再触发 `/api/status`）；
 * - `GET /api/auto-fetch`：`ProjectsPage` 挂载的自动检查 watcher 与工具条常驻状态
 *   都会订阅它（同一条缓存）。
 *
 * 同一条道理：新增请求也必须在这里显式兜住，否则就是假绿。
*/
beforeEach(() => {
  // 全局弹窗的开关住在 store 里（模块单例）：每个用例从"都关着"开始
  useUiStore.setState({ trashOpen: false, settingsOpen: false })
  server.use(
    http.get('/api/tags', () => HttpResponse.json({ tags: [] })),
    http.get('/api/projects', () => HttpResponse.json({ projects: [] })),
    http.get('/api/auto-fetch', () =>
      HttpResponse.json({ last: null, running: false, nextAt: null }),
    ),
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderApp(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('App 的异常兜底', () => {
  it('页面抛错时给出降级界面，而不是白屏', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp('/projects/1')

    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText(/这一页崩了/)).toBeTruthy()
    expect(screen.getByText(/详情页炸了/)).toBeTruthy()
  })

  it('外壳还在：顶栏仍然可用，回得去清单', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp('/projects/1')

    // 标题栏还在（说明崩的是内容区，不是整个应用）。品牌名大小写不钉——那是文案，不是行为
    expect(screen.getByText(/git.?nest/i)).toBeTruthy()
    // 降级界面自己也提供回清单的入口
    expect(screen.getAllByRole('link', { name: /清单/ }).length).toBeGreaterThan(0)
  })

  it('没崩的路由照常渲染', () => {
    renderApp('/')
    expect(screen.queryByText(/这一页崩了/)).toBeNull()
  })

  it('/settings 这条旧路由已经删了，走的是兜底页', () => {
    renderApp('/settings')
    expect(screen.getByText(/没有这个页面/)).toBeTruthy()
  })

  it('/preview 这条开发路由已经删了，走的是兜底页', () => {
    renderApp('/preview')
    expect(screen.getByText(/没有这个页面/)).toBeTruthy()
  })
})

/**
 * 回收站与任务中心一样是**全局弹窗**：入口在设置 → 数据与清单页撤销条，
 * 所以只能在组合根上挂一份。这里钉住「store 打开它 → 组合根真的渲染出来」。
 */
describe('组合根上的回收站弹窗', () => {
  it('store 打开 trashOpen 时出现，且全应用只有一份', async () => {
    server.use(http.get('/api/trash', () => HttpResponse.json({ items: [] })))
    renderApp('/')

    act(() => useUiStore.getState().openTrash())

    expect(await screen.findByRole('dialog', { name: '回收站' })).toBeTruthy()
    expect(screen.getAllByRole('dialog', { name: '回收站' })).toHaveLength(1)
  })
})
