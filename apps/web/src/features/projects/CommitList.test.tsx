import { describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { server } from '@/test/mocks/server'
import { CommitList } from './CommitList'

/**
 * 详情页「提交」页（第 2 批：完整提交列表入口）。
 *
 * 两件事要钉住：
 * 1. **只在切到这一页时才请求**：`active=false` 时绝不能打 `/log`，否则一打开
 *    任何详情就凭空多一次 git 进程；
 * 2. 读到什么就如实显示什么：分支、提交号、主题、作者与时间；空历史与读失败
 *    分开说，不能把失败说成「没有提交」。
 */
function renderList(active = true, id = 5) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <CommitList projectId={id} active={active} />
    </QueryClientProvider>,
  )
}

const entries = [
  {
    hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    shortHash: 'aaaaaaa',
    parents: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    authorName: '作者甲',
    authorEmail: 'a@example.com',
    date: new Date().toISOString(),
    committerDate: new Date().toISOString(),
    authorDate: new Date().toISOString(),
    branch: 'main',
    subject: '修一个很长的提交主题',
    refs: ['HEAD', 'origin/main'],
  },
  {
    hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    shortHash: 'bbbbbbb',
    parents: [],
    authorName: '作者乙',
    authorEmail: 'b@example.com',
    date: new Date(Date.now() - 86_400_000).toISOString(),
    committerDate: new Date(Date.now() - 86_400_000).toISOString(),
    authorDate: new Date(Date.now() - 86_400_000).toISOString(),
    branch: 'main',
    subject: '初始提交',
    refs: [],
  },
]

describe('CommitList', () => {
  it('未选中这一页时不请求 /log；切过来之后才取并显示提交', async () => {
    let gets = 0
    server.use(
      http.get('/api/projects/5/log', () => {
        gets += 1
        return HttpResponse.json({ entries, branch: 'main' })
      }),
    )

    const first = renderList(false)
    // 给一个微任务/宏任务的机会：如果实现里无条件请求，这里会看到 gets=1
    await new Promise((r) => setTimeout(r, 30))
    expect(gets).toBe(0)
    first.unmount()

    renderList(true)
    await waitFor(() => expect(screen.getByTestId('commit-list')).toBeTruthy())
    expect(gets).toBe(1)
    expect(screen.getByText('修一个很长的提交主题')).toBeTruthy()
    expect(screen.getByText('aaaaaaa')).toBeTruthy()
    expect(screen.getByText('作者甲', { exact: false })).toBeTruthy()
    expect(screen.getByText('HEAD')).toBeTruthy()
    expect(screen.getByText('origin/main')).toBeTruthy()
    expect(screen.getByText(/当前分支/)).toBeTruthy()
    expect(screen.getByText('main')).toBeTruthy()
  })

  it('空历史说「还没有提交」，不是报错', async () => {
    server.use(
      http.get('/api/projects/7/log', () => HttpResponse.json({ entries: [], branch: 'main' })),
    )
    renderList(true, 7)
    await waitFor(() => expect(screen.getByText(/这个分支还没有提交/)).toBeTruthy())
    expect(screen.queryByTestId('commit-list')).toBeNull()
  })

  it('读失败时显示错误与重试，不冒充空历史', async () => {
    server.use(
      http.get('/api/projects/8/log', () =>
        HttpResponse.json({ message: '目录不在了，读不到提交记录' }, { status: 400 }),
      ),
    )
    renderList(true, 8)
    await waitFor(() => expect(screen.getByText(/目录不在了/)).toBeTruthy())
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
    expect(screen.queryByText(/这个分支还没有提交/)).toBeNull()
  })

  it('达到 200 条上限时在顶部标题行直接说明「接口上限」，不再单独加底部提示', async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({
      ...entries[0],
      hash: `c${String(i).padStart(6, '0')}`,
      shortHash: `c${String(i).padStart(6, '0')}`,
      subject: `提交 ${i}`,
      parents: [],
      refs: [],
    }))
    server.use(
      http.get('/api/projects/9/log', () => HttpResponse.json({ entries: many, branch: 'main' })),
    )
    renderList(true, 9)
    await waitFor(() => expect(screen.getByTestId('commit-list')).toBeTruthy())

    const header = screen.getByText(/当前分支/)
    expect(header.textContent).toContain('接口上限')
    expect(header.textContent).toContain('只列本机已有的历史，不联网')
    expect(screen.queryByText(/只显示最近 200 个提交/)).toBeNull()
  })
})
