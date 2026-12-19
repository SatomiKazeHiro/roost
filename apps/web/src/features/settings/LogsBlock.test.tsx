import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { resetClientLog } from '@/lib/clientLog'
import { formatBytes, formatRelative } from '@/lib/format'
import type { LogFileInfo, LogsInfo } from '@/features/data/queries'
import { DIAGNOSTICS_NOTE_MAX, LogsBlock } from './LogsBlock'

/**
 * 设置 →「数据」→「排查与日志」区块。
 *
 * 这块是「让用户不必手动翻日志」的落点，所以用例盯的是：
 * 1. 加载 / 空 / 读取失败重试 / `dir === null` 四种状态都**如实**显示，不把不可用装成空；
 * 2. 日志目录可打开，文件列表给出文件名、大小、更新时间与总占用，轮转上限按服务端数字说；
 * 3. 导出诊断包：带用户说明（去首尾空白）、空说明不带 note、成功后显示文件名 + 完整路径 +
 *    可打开目录并刷新日志列表；失败原因可见；忙碌态禁用；说明超长本地拦下；
 * 4. `diagnosticsDir === null` 时禁用导出并说明原因（不让用户点了才吃 409）。
 */

const logsDir = 'D:/data/git-nest/logs'
const diagnosticsDir = 'D:/data/git-nest/diagnostics'
const limits = { maxBytes: 2 * 1024 * 1024, keepFiles: 3 }

function logsFixture(overrides: Partial<LogsInfo> = {}): LogsInfo {
  return {
    dir: logsDir,
    appLog: `${logsDir}/app.log`,
    shellLog: `${logsDir}/git-nest.log`,
    diagnosticsDir,
    files: [],
    limits,
    ...overrides,
  }
}

function logFile(name: string, size: number, agoMs: number): LogFileInfo {
  return { name, size, updatedAt: new Date(Date.now() - agoMs).toISOString() }
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
}

function renderBlock(client = makeClient()) {
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <LogsBlock />
      </QueryClientProvider>,
    ),
  }
}

function installTauri(invoke: ReturnType<typeof vi.fn>) {
  ;(globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } }
}

beforeEach(() => {
  server.use(http.get('/api/data/logs', () => HttpResponse.json(logsFixture())))
})

afterEach(() => {
  delete (globalThis as { __TAURI__?: unknown }).__TAURI__
  // 失败路径（500）会触发 api.response 的客户端上报；别把定时器与队列带进下一个用例
  resetClientLog()
  vi.restoreAllMocks()
})

describe('日志信息：加载 / 空 / 失败 / 不可用', () => {
  it('加载态：显示读取中；读到之前不先下「空」或「不可用」的结论；读到后显示目录、空态与轮转上限', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/data/logs', async () => {
        await gate
        return HttpResponse.json(logsFixture())
      }),
    )

    renderBlock()

    // 标题与说明始终在（不是等数据回来才画整个区块）
    expect(screen.getByRole('heading', { name: '排查与日志' })).toBeTruthy()
    expect(await screen.findByText('读取日志信息中…')).toBeTruthy()
    expect(screen.queryByTestId('logs-empty')).toBeNull()
    expect(screen.queryByTestId('logs-unavailable')).toBeNull()
    // 导出入口也在，但不会假装日志已经读完
    expect(screen.getByRole('button', { name: '导出诊断包' })).toBeTruthy()

    await act(async () => {
      release()
    })

    expect((await screen.findByTestId('logs-empty')).textContent).toContain('还没有日志文件')
    expect(screen.getByText('还没有日志文件')).toBeTruthy()
    expect(screen.getByText(logsDir)).toBeTruthy()
    expect(screen.queryByTestId('logs-loading')).toBeNull()
    // 轮转上限来自服务端 limits，不写死
    expect(screen.getByTestId('logs-block').textContent).toContain('单份最多 2.0 MB')
    expect(screen.getByTestId('logs-block').textContent).toContain('保留最近 3 份')
    // 空不是错：导出按钮仍可用
    expect((screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('有空文件时：说明从哪来；空态不显示文件列表', async () => {
    renderBlock()
    expect(await screen.findByTestId('logs-empty')).toBeTruthy()
    expect(screen.queryByTestId('log-file-list')).toBeNull()
    expect(screen.getByTestId('logs-empty').textContent).toContain('还没写入')
  })

  it('读取失败：ErrorNote + 重试；不显示成空态或不可用；重试成功后列出日志', async () => {
    let gets = 0
    const appLog = logFile('app.log', 2048, 60_000)
    server.use(
      http.get('/api/data/logs', () => {
        gets += 1
        if (gets === 1) {
          return HttpResponse.json(
            { code: 'internal', message: '日志目录读不到：EACCES' },
            { status: 500 },
          )
        }
        return HttpResponse.json(logsFixture({ files: [appLog] }))
      }),
    )

    renderBlock()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('读不到日志信息：日志目录读不到：EACCES')
    // 错误态不能显示成「还没有日志文件」或「日志目录不可用」
    expect(screen.queryByTestId('logs-empty')).toBeNull()
    expect(screen.queryByTestId('logs-unavailable')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(appLog.name)).toBeTruthy()
    await waitFor(() => expect(gets).toBeGreaterThanOrEqual(2))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('dir=null：如实说日志目录不可用（不显示空态 / 列表 / 打开目录），导出诊断包禁用并说明原因', async () => {
    installTauri(vi.fn().mockResolvedValue(undefined))
    server.use(
      http.get('/api/data/logs', () =>
        HttpResponse.json(
          logsFixture({
            dir: null,
            appLog: null,
            shellLog: null,
            files: [],
          }),
        ),
      ),
    )

    renderBlock()

    expect(await screen.findByTestId('logs-unavailable')).toBeTruthy()
    expect(screen.getByText('日志目录不可用')).toBeTruthy()
    const blockText = screen.getByTestId('logs-block').textContent ?? ''
    expect(blockText).toContain('当前没有可用的日志目录')
    expect(blockText).toContain('无法打开日志目录')
    expect(blockText).toContain('「导出诊断包」也暂时不可用')
    expect(screen.queryByTestId('logs-empty')).toBeNull()
    expect(screen.queryByTestId('log-file-list')).toBeNull()
    // 没有目录可打开，不给一枚点了必然失败的按钮
    expect(
      within(screen.getByTestId('logs-block')).queryByRole('button', {
        name: '在文件资源管理器中打开',
      }),
    ).toBeNull()

    const exportButton = screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement
    expect(exportButton.disabled).toBe(true)
    expect(exportButton.getAttribute('title')).toContain('没有可用的日志目录')
    expect(blockText).toContain('日志目录不可用，暂时无法导出')
  })

  it('diagnosticsDir=null 但日志可读：日志照常展示，只禁用导出并说明', async () => {
    server.use(
      http.get('/api/data/logs', () =>
        HttpResponse.json(
          logsFixture({
            diagnosticsDir: null,
            files: [logFile('app.log', 1024, 60_000)],
          }),
        ),
      ),
    )

    renderBlock()

    expect(await screen.findByText('app.log')).toBeTruthy()
    expect(screen.getByText(logsDir)).toBeTruthy()
    expect(screen.queryByTestId('logs-unavailable')).toBeNull()
    const exportButton = screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement
    expect(exportButton.disabled).toBe(true)
    expect(screen.getByTestId('logs-block').textContent).toContain('诊断包目录不可用，暂时无法导出')
  })
})

describe('日志目录与文件列表', () => {
  it('展示文件名、大小、相对时间（title 给 ISO）、总占用与服务端 limits；打开日志目录交给平台层', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    installTauri(invoke)

    const appLog = logFile('app.log', 2048, 2 * 60_000)
    const shellLog = logFile('git-nest.log', 1024, 3 * 3_600_000)
    server.use(
      http.get('/api/data/logs', () =>
        HttpResponse.json(
          logsFixture({
            files: [appLog, shellLog],
            // 数字换成另一组：证明界面读的是服务端字段，不是写死的 2MB / 3 份
            limits: { maxBytes: 1024 * 1024, keepFiles: 2 },
          }),
        ),
      ),
    )

    renderBlock()

    const list = await screen.findByRole('list', { name: '日志文件列表' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toContain('app.log')
    expect(rows[1]?.textContent).toContain('git-nest.log')

    // 大小与相对时间（title 给 ISO）
    expect(within(list).getByText(formatBytes(2048))).toBeTruthy()
    expect(within(list).getByText(formatBytes(1024))).toBeTruthy()
    const time = within(list).getByTitle(appLog.updatedAt)
    expect(time.textContent).toBe(formatRelative(appLog.updatedAt))
    expect(time.textContent).toBe('2 分钟前')

    const blockText = screen.getByTestId('logs-block').textContent ?? ''
    // 总占用
    expect(blockText).toContain('共 2 个日志文件，合计 3.0 KB')
    // 轮转上限跟着服务端走
    expect(blockText).toContain('单份最多 1.0 MB')
    expect(blockText).toContain('保留最近 2 份')
    expect(blockText).toContain('自动轮转裁剪')
    // 说明：日志在哪、诊断包包含什么、为什么便于排查
    expect(blockText).toContain('logs/app.log')
    expect(blockText).toContain('logs/git-nest.log')
    expect(blockText).toContain('运行环境')
    expect(blockText).toContain('数据库结构指纹')
    expect(blockText).toContain('当前设置')
    expect(blockText).toContain('数据计数')
    expect(blockText).toContain('最近任务摘要')
    expect(blockText).toContain('命令日志')
    expect(blockText).toContain('日志的尾部')
    expect(blockText).toContain('不会自动上传')

    // 日志目录显示（可选中）+ 打开目录走平台层
    expect(screen.getByText(logsDir)).toBeTruthy()
    fireEvent.click(
      within(screen.getByTestId('logs-block')).getByRole('button', {
        name: '在文件资源管理器中打开',
      }),
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('open_directory', { path: logsDir }),
    )
  })
})

describe('导出诊断包', () => {
  const created = {
    path: `${diagnosticsDir}/git-nest-diag-20261219-153000.json`,
    dir: diagnosticsDir,
    bytes: 32_768,
    generatedAt: '2026-12-19T07:30:00.000Z',
  }

  it('成功：带 note（去首尾空白）、忙碌时禁用并显示「正在生成…」；结果给文件名 + 完整路径 + 大小 + 打开目录，并刷新日志列表', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    installTauri(invoke)

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let gets = 0
    const posts: unknown[] = []
    const appLog = logFile('app.log', 2048, 60_000)
    server.use(
      http.get('/api/data/logs', () => {
        gets += 1
        return HttpResponse.json(logsFixture({ files: [appLog] }))
      }),
      http.post('/api/data/diagnostics', async ({ request }) => {
        posts.push(await request.json())
        await gate
        return HttpResponse.json(created)
      }),
    )

    renderBlock()
    expect(await screen.findByText(appLog.name)).toBeTruthy()
    const getsBefore = gets

    const note = screen.getByLabelText('这次遇到的问题（可选）') as HTMLTextAreaElement
    expect(note.getAttribute('maxlength')).toBe(String(DIAGNOSTICS_NOTE_MAX))
    fireEvent.change(note, { target: { value: '  点「现在跑一轮」后卡住  ' } })

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }))

    // 请求还没回：按钮禁用并换成「正在生成…」，不提前显示成功
    const busy = (await screen.findByRole('button', { name: '正在生成…' })) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(screen.queryByTestId('diagnostics-result')).toBeNull()

    await act(async () => {
      release()
    })

    const result = await screen.findByTestId('diagnostics-result')
    await waitFor(() => expect(result.textContent).toContain('已生成：'))
    expect(result.textContent).toContain('git-nest-diag-20261219-153000.json')
    expect(result.textContent).toContain(created.path)
    expect(result.textContent).toContain(formatBytes(created.bytes))

    // 请求体：note 去掉首尾空白
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toEqual({ note: '点「现在跑一轮」后卡住' })

    // 成功后刷新日志列表（invalidate logs）
    await waitFor(() => expect(gets).toBeGreaterThan(getsBefore))

    // 打开诊断包所在目录（响应里的 dir，不是文件本身）
    fireEvent.click(
      within(result).getByRole('button', { name: '在文件资源管理器中打开' }),
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('open_directory', { path: diagnosticsDir }),
    )

    await waitFor(() =>
      expect((screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
  })

  it('空 note：不发 note 字段（请求体为 {}），照样成功', async () => {
    const posts: unknown[] = []
    server.use(
      http.post('/api/data/diagnostics', async ({ request }) => {
        posts.push(await request.json())
        return HttpResponse.json(created)
      }),
    )

    renderBlock()
    expect(await screen.findByTestId('logs-empty')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }))

    expect(await screen.findByTestId('diagnostics-result')).toBeTruthy()
    expect(posts).toEqual([{}])
  })

  it('失败（500）：显示「导出诊断包失败：<原因>」，不留下假结果，按钮恢复可用', async () => {
    const posts: unknown[] = []
    server.use(
      http.post('/api/data/diagnostics', async ({ request }) => {
        posts.push(await request.json())
        // 实际服务端的 500 message 自带「导出诊断包失败：」前缀；界面不能叠成两遍
        return HttpResponse.json(
          { code: 'diagnostics_failed', message: '导出诊断包失败：写不进诊断包：磁盘满了' },
          { status: 500 },
        )
      }),
    )

    renderBlock()
    expect(await screen.findByTestId('logs-empty')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('导出诊断包失败：写不进诊断包：磁盘满了')
    expect(posts).toEqual([{}])
    expect(screen.queryByTestId('diagnostics-result')).toBeNull()
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
  })

  it('失败（409 无可用目录）：服务端原因可见，不假装成功', async () => {
    server.use(
      http.post('/api/data/diagnostics', () =>
        HttpResponse.json(
          { code: 'diagnostics_unavailable', message: '当前没有可用的数据目录，无法生成诊断包' },
          { status: 409 },
        ),
      ),
    )

    renderBlock()
    expect(await screen.findByTestId('logs-empty')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      '导出诊断包失败：当前没有可用的数据目录，无法生成诊断包',
    )
    expect(screen.queryByTestId('diagnostics-result')).toBeNull()
  })

  it('说明超长：本地就拦下（内联错误 + 计数标红 + 禁用导出），不发请求', async () => {
    let posts = 0
    server.use(
      http.post('/api/data/diagnostics', () => {
        posts += 1
        return HttpResponse.json(created)
      }),
    )

    renderBlock()
    expect(await screen.findByTestId('logs-empty')).toBeTruthy()

    const note = screen.getByLabelText('这次遇到的问题（可选）') as HTMLTextAreaElement
    fireEvent.change(note, { target: { value: 'a'.repeat(DIAGNOSTICS_NOTE_MAX + 1) } })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(`问题说明最多 ${DIAGNOSTICS_NOTE_MAX} 字`)
    expect(alert.textContent).toContain(`现在 ${DIAGNOSTICS_NOTE_MAX + 1} 字`)
    expect(screen.getByText(`${DIAGNOSTICS_NOTE_MAX + 1} / ${DIAGNOSTICS_NOTE_MAX}`)).toBeTruthy()

    const exportButton = screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement
    expect(exportButton.disabled).toBe(true)
    expect(exportButton.getAttribute('title')).toContain('最多 1000 字')
    fireEvent.click(exportButton)
    // 禁用按钮不会触发 POST
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(posts).toBe(0)
    expect(screen.queryByTestId('diagnostics-result')).toBeNull()

    // 删短后错误消失、按钮恢复可用
    fireEvent.change(note, { target: { value: '短说明' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })
})
