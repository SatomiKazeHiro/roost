import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { ScanSection } from './ScanSection'

/**
 * 扫描结果里的移除（第 3 批）：与清单页共用同一个动作——**移到回收站**，
 * 不再是硬删。
 *
 * 这条钉两件容易在字面上漏掉的事：
 * 1. 确认弹窗的文案要说「移到回收站」、可恢复、磁盘与历史不动（不能再写记录被清掉）；
 * 2. 成功提示「可在设置 → 回收站恢复」必须**真的看得见**——移除后会立刻重扫一遍
 *    让置灰状态跟上，而重扫成功会清掉错误横幅；所以成功提示不能住在那个横幅里。
 */

const settings = {
  gitTimeoutMs: 120_000,
  concurrency: 4,
  confirmThreshold: 20,
  readmeImages: false,
  scanDirs: ['D:/Git'],
  imageHosts: [],
}

let scanCalls: number
let deleteCalls: number
let repo: Record<string, unknown>

beforeEach(() => {
  scanCalls = 0
  deleteCalls = 0
  repo = {
    dir: 'D:/Git/alpha',
    name: 'alpha',
    remoteUrl: null,
    summary: null,
    summarySource: 'none',
    alreadyTracked: true,
    projectId: 5,
    projectName: 'alpha',
    projectCategory: 'tools',
  }
  server.use(
    http.get('/api/settings', () => HttpResponse.json({ settings })),
    http.post('/api/scan', () => {
      scanCalls += 1
      return HttpResponse.json({
        dir: 'D:/Git',
        candidates: 1,
        truncated: false,
        found: [repo],
      })
    }),
    http.delete('/api/projects/:id', ({ params }) => {
      deleteCalls += 1
      // 重扫之后这一条变成「还没添加」，置灰状态跟得上（与真服务端一致）
      repo = { ...repo, alreadyTracked: false, projectId: null, projectName: null, projectCategory: null }
      return HttpResponse.json({ removed: Number(params.id), trashId: 77 })
    }),
  )
})

function renderSection() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ScanSection />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('ScanSection 里的移到回收站', () => {
  it('确认文案改成「移到回收站」；成功后提示可在设置 → 回收站恢复，重扫不会把它擦掉', async () => {
    renderSection()

    // 常用目录一点就扫（无需手输）
    fireEvent.click(await screen.findByRole('button', { name: 'D:/Git' }))
    await screen.findByText('alpha')

    fireEvent.click(screen.getByRole('button', { name: '移到回收站 alpha' }))
    const dialog = await screen.findByRole('dialog', { name: '把 alpha 移到回收站？' })
    const text = dialog.textContent ?? ''
    expect(text).toContain('移到回收站')
    expect(text).toContain('D:/Git/alpha')
    expect(text).toContain('磁盘上的')
    expect(text).toContain('git 历史都不动')
    expect(text).toContain('恢复')
    expect(text).not.toContain('一起清掉')
    expect(screen.getByRole('button', { name: '移到回收站' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '移到回收站' }))

    const status = await screen.findByRole('status')
    expect(status.textContent).toBe(
      '已把 alpha 移到回收站（可在设置 → 回收站恢复；磁盘仓库没动）',
    )
    expect(deleteCalls).toBe(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // 移除成功后会自动重扫一次（让「已在清单」的置灰状态跟上）
    await waitFor(() => expect(scanCalls).toBe(2))
    // 重扫成功清掉的是错误横幅；成功提示仍留在页面上
    expect(screen.getByRole('status').textContent).toContain('已把 alpha 移到回收站')
  })
})
