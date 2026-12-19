import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { server } from '@/test/mocks/server'
import { queryKeys } from '@/lib/queryKeys'
import { formatBytes, formatRelative } from '@/lib/format'
import type { BackupInfo } from '@/features/data/queries'
import { useUiStore } from '@/store/ui'
import { DataSection } from './DataSection'

/**
 * 设置 →「数据」组。
 *
 * 这一组是「记录 / 标签 / 分类是你自己的资产」那条承诺的落点，所以用例盯的是
 * 几件用户真会依赖的事：
 * 1. 导出 JSON / Markdown 打到对应格式，成功给出**文件名 / 项目数 / 大小 / 完整路径**
 *    （路径可选中、可打开目录），失败原因可见；
 * 2. 导入先在本地 `JSON.parse`——非法 JSON **不发请求**；成功给摘要、前几条跳过原因，
 *    并让清单 / 详情 / 状态 / 标签 / 分类 / 设置 / README 一起失效；同一个文件能再选一次；
 * 3. 结构指纹截短显示、`title` 给全量、带迁移数；读不到就说读不到；
 * 4. 回收站入口显示真实数量（空就不显示数量）并打开全局弹窗；
 * 5. 数据库备份：说明整库快照 / 自动触发点 / 保留策略 / 恢复步骤（不做应用内一键恢复），
 *    手动备份成功与失败（409/500）都如实显示；列表含 label / 文件名 / 大小 / 相对时间，
 *    备份目录可打开；读取失败可重试；`dir === null` 时说明不可用并禁用按钮。
 * 6. 排查与日志：挂在数据组最底部（不打断上面的顺序），日志目录 / 空态 / 打开目录 /
 *    导出诊断包在数据组里也能正常跑通（细节由 `LogsBlock.test.tsx` 覆盖）。
 */

const fingerprint = '0123456789abcdef'.repeat(4)

const schema = {
  ok: true,
  fingerprint,
  migrations: [{ id: '001' }, { id: '009' }, { id: '010' }],
  applied: [
    { id: '001', appliedAt: '2026-12-01T00:00:00Z' },
    { id: '009', appliedAt: '2026-12-01T00:00:00Z' },
    { id: '010', appliedAt: '2026-12-01T00:00:00Z' },
  ],
  storedFingerprint: fingerprint,
}

const backupsDir = 'D:/data/git-nest/backups'
const retention = { manual: 10, 'pre-migration': 5, 'pre-import': 5, 'pre-purge': 3 }

function backupItem(name: string, overrides: Partial<BackupInfo> = {}): BackupInfo {
  return {
    name,
    path: `${backupsDir}/${name}`,
    size: 2048,
    reason: 'manual',
    label: '手动备份',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  }
}

function trashItem(id: number, name: string) {
  return {
    id,
    originalId: id,
    name,
    path: `D:/repos/${name}`,
    category: '',
    record: '',
    tags: [],
    paused: false,
    archived: false,
    addedAt: '2026-12-01T00:00:00Z',
    deletedAt: '2026-12-17T00:00:00Z',
  }
}

function makeClient(gcTime = 0) {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime } },
  })
}

function renderSection(client = makeClient()) {
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <DataSection />
      </QueryClientProvider>,
    ),
  }
}

function fileInput(): HTMLInputElement {
  const el = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!el) throw new Error('还没渲染出文件输入框')
  return el
}

beforeEach(() => {
  useUiStore.setState({ trashOpen: false })
  server.use(
    http.get('/api/trash', () => HttpResponse.json({ items: [] })),
    http.get('/api/schema', () => HttpResponse.json(schema)),
    http.get('/api/data/backups', () =>
      HttpResponse.json({ dir: backupsDir, items: [], retention }),
    ),
  )
})

afterEach(() => {
  delete (globalThis as { __TAURI__?: unknown }).__TAURI__
})

describe('导出', () => {
  it('JSON / Markdown 各自打对应格式；结果显示文件名、项目数、大小与完整路径，并可打开所在目录', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    ;(globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } }

    const formats: string[] = []
    server.use(
      http.post('/api/data/export', async ({ request }) => {
        const body = (await request.json()) as { format: 'json' | 'markdown' }
        formats.push(body.format)
        const json = body.format === 'json'
        return HttpResponse.json({
          format: body.format,
          path: json
            ? 'D:/data/git-nest/exports/git-nest-export-20261218-010203.json'
            : 'D:/data/git-nest/exports/git-nest-export-20261218-010204.md',
          dir: 'D:/data/git-nest/exports',
          bytes: json ? 2048 : 1024,
          projects: json ? 3 : 0,
          categories: json ? 1 : 0,
          tags: json ? 2 : 0,
          exportedAt: '2026-12-18T01:02:03.000Z',
          schemaFingerprint: fingerprint,
        })
      }),
    )

    renderSection()
    // 组说明把边界说清楚：资产、exports/、JSON 恢复 / Markdown 阅读、不含派生状态
    expect(screen.getByRole('heading', { name: '数据' })).toBeTruthy()
    expect(screen.getByText(/JSON 才是恢复用的格式/)).toBeTruthy()
    expect(screen.getByText(/检查结论与回收站属于派生状态/)).toBeTruthy()
    expect(screen.getByText(/导入不覆盖已有项目/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '导出 JSON' }))

    const result = await screen.findByTestId('export-result')
    await waitFor(() => expect(result.textContent).toContain('已导出 JSON'))
    expect(result.textContent).toContain('git-nest-export-20261218-010203.json')
    expect(result.textContent).toContain('3 个项目')
    expect(result.textContent).toContain('1 个分类')
    expect(result.textContent).toContain('2 个标签')
    expect(result.textContent).toContain('2.0 KB')
    expect(result.textContent).toContain(
      'D:/data/git-nest/exports/git-nest-export-20261218-010203.json',
    )

    // 桌面壳里路径旁的「打开目录」打开的是响应里的 dir（不是文件本身）。
    // 页面里还有备份目录的同类按钮，所以限定在导出结果块里找。
    fireEvent.click(within(result).getByRole('button', { name: '在文件资源管理器中打开' }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('open_directory', { path: 'D:/data/git-nest/exports' }),
    )

    // 换 Markdown：调的是 markdown，结果换成新的那一条
    fireEvent.click(screen.getByRole('button', { name: '导出 Markdown' }))
    await waitFor(() =>
      expect(screen.getByTestId('export-result').textContent).toContain('已导出 Markdown'),
    )
    const md = screen.getByTestId('export-result')
    expect(md.textContent).toContain('git-nest-export-20261218-010204.md')
    expect(md.textContent).toContain('0 个项目')
    expect(md.textContent).toContain('1.0 KB')
    expect(formats).toEqual(['json', 'markdown'])
  })

  it('导出失败：ApiError.message 可见，不留下一个假结果', async () => {
    server.use(
      http.post('/api/data/export', () =>
        HttpResponse.json(
          { code: 'internal', message: '写不进导出目录：EACCES' },
          { status: 500 },
        ),
      ),
    )

    renderSection()
    fireEvent.click(screen.getByRole('button', { name: '导出 JSON' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('导出失败：写不进导出目录：EACCES')
    expect(screen.queryByTestId('export-result')).toBeNull()
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '导出 JSON' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
  })
})

describe('导入', () => {
  const payload = {
    format: 'git-nest-export',
    version: 1,
    projects: [{ name: 'alpha', path: 'D:/repos/alpha', record: '一条记录' }],
  }

  const skipped = Array.from({ length: 6 }, (_, i) => ({
    path: `D:/repos/skip-${i + 1}`,
    reason: '已经在清单里（保留现有记录）',
  }))

  const importedResult = {
    projectsCreated: 2,
    projectsSkipped: 6,
    categoriesCreated: 1,
    tagsCreated: 2,
    skipped,
    categoriesMapped: { ai: 'ai' },
    schemaFingerprint: fingerprint,
  }

  it('非法 JSON：本地就拦下、不发请求，错误可见', async () => {
    let posts = 0
    server.use(
      http.post('/api/data/import', () => {
        posts += 1
        return HttpResponse.json(importedResult)
      }),
    )

    renderSection()
    const input = fileInput()
    fireEvent.change(input, {
      target: { files: [new File(['{ 这不是 JSON'], 'broken.json', { type: 'application/json' })] },
    })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('不是合法的 JSON')
    expect(posts).toBe(0)
    expect(screen.queryByTestId('import-result')).toBeNull()
  })

  it('成功：POST {data}、摘要含新增/跳过/新建与跳过原因（只列前 5 条）、失效相关查询、可再次选同一个文件', async () => {
    const posts: unknown[] = []
    let backupGets = 0
    server.use(
      http.get('/api/data/backups', () => {
        backupGets += 1
        return HttpResponse.json({ dir: backupsDir, items: [], retention })
      }),
      http.post('/api/data/import', async ({ request }) => {
        posts.push(await request.json())
        return HttpResponse.json(importedResult)
      }),
    )

    // 这条用例要预置缓存并等它们被标脏，所以不能沿用 `gcTime: 0`
    const client = makeClient(60_000)
    client.setQueryData(queryKeys.projects({ q: '' }), [])
    client.setQueryData(queryKeys.project(1), { id: 1 })
    client.setQueryData(queryKeys.statusBatch([1]), new Map())
    client.setQueryData(queryKeys.tags, [])
    client.setQueryData(queryKeys.categories, [])
    client.setQueryData(queryKeys.settings, {})
    client.setQueryData(queryKeys.readme(1, false), '')

    renderSection(client)
    // 等初始备份列表读完，才能确认导入后确实又取了一次（导入前会自动留备份）
    expect(await screen.findByText('还没有数据库备份')).toBeTruthy()
    const backupGetsBefore = backupGets
    const input = fileInput()
    // 可访问名：读屏 / 测试都按它找那个文件输入
    expect(screen.getByLabelText('选择要导入的 JSON 文件')).toBe(input)

    const file = new File([JSON.stringify(payload)], 'export.json', { type: 'application/json' })
    fireEvent.change(input, { target: { files: [file] } })

    const result = await screen.findByTestId('import-result')
    expect(result.textContent).toContain(
      '导入完成：新增 2 个项目，跳过 6 个；新建分类 1 个、标签 2 个。',
    )
    for (let i = 1; i <= 5; i += 1) {
      expect(result.textContent).toContain(`D:/repos/skip-${i}`)
      expect(result.textContent).toContain('已经在清单里（保留现有记录）')
    }
    // 只列前 5 条，第 6 条不铺满界面，但如实说还有几条没列
    expect(result.textContent).not.toContain('D:/repos/skip-6')
    expect(result.textContent).toContain('还有 1 条未列出')

    // 请求体就是 { data: 解析后的导出对象 }
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toEqual({ data: payload })

    // 清单 / 详情 / 状态 / 标签 / 分类 / 设置 / README 全部标脏
    await waitFor(() => {
      expect(client.getQueryState(queryKeys.projects({ q: '' }))?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.project(1))?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.statusBatch([1]))?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.tags)?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.categories)?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.settings)?.isInvalidated).toBe(true)
      expect(client.getQueryState(queryKeys.readme(1, false))?.isInvalidated).toBe(true)
    })

    // 导入前服务端会自动留一份 pre-import 备份 → 备份列表也要失效并重取
    await waitFor(() => expect(backupGets).toBeGreaterThan(backupGetsBefore))

    // 同一个文件再选一次：还能触发导入（输入在选完后被清空）
    expect(input.value).toBe('')
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(posts).toHaveLength(2))
    expect(posts[1]).toEqual({ data: payload })
  })

  it('服务端拒绝（422）：错误可见，不显示摘要', async () => {
    server.use(
      http.post('/api/data/import', () =>
        HttpResponse.json(
          { code: 'validation_failed', message: '导入文件格式不对：缺少 format' },
          { status: 422 },
        ),
      ),
    )

    renderSection()
    fireEvent.change(fileInput(), {
      target: { files: [new File([JSON.stringify(payload)], 'export.json')] },
    })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('导入失败：导入文件格式不对：缺少 format')
    expect(screen.queryByTestId('import-result')).toBeNull()
  })
})

describe('数据库备份', () => {
  it('空态：说明整库快照范围、运行中可备份、自动触发点与保留策略；恢复步骤写在界面上且不提供应用内恢复', async () => {
    renderSection()

    expect(await screen.findByText('还没有数据库备份')).toBeTruthy()
    const block = screen.getByTestId('backup-block')
    const text = block.textContent ?? ''

    // 快照范围与安全性：说清「整库」到底包含什么、为什么运行中也能做
    expect(text).toContain('整库快照')
    expect(text).toContain('检查结论')
    expect(text).toContain('基线')
    expect(text).toContain('待确认改写告警')
    expect(text).toContain('回收站')
    expect(text).toContain('运行中也能安全备份')
    expect(text).toContain('一致性快照')
    expect(text).toContain('不依赖')
    expect(text).toContain('-wal')

    // 自动触发点：迁移前 / 导入前 / 彻底删除回收站项目前
    expect(text).toContain('迁移（升级前）')
    expect(text).toContain('导入 JSON 前')
    expect(text).toContain('彻底删除回收站项目前')
    expect(text).toContain('备份失败时对应操作会被取消')

    // 保留策略的数字来自服务端 retention，不在前端写死
    expect(text).toContain('手动 10 份')
    expect(text).toContain('迁移前 5 份')
    expect(text).toContain('导入前 5 份')
    expect(text).toContain('清空回收站前 3 份')

    // 恢复步骤完整：关应用 → 替换 git-nest.db + 删 -wal/-shm → 重开
    expect(text).toContain('先关闭应用')
    expect(text).toContain('替换数据目录里的 git-nest.db')
    expect(text).toContain('git-nest.db-wal')
    expect(text).toContain('git-nest.db-shm')
    expect(text).toContain('重新打开应用')
    // 明确不做应用内一键恢复，且页面上没有恢复按钮
    expect(text).toContain('不做应用内一键恢复')
    expect(screen.queryByRole('button', { name: /恢复/ })).toBeNull()

    // 空态说清第一次备份怎么来
    expect(text).toContain('立即备份数据库')
    expect(text).toContain('自动留一份')
    // 有备份目录就显示出来，且按钮可用
    expect(screen.getByText(backupsDir)).toBeTruthy()
    const button = screen.getByRole('button', { name: '立即备份数据库' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
  })

  it('位置：备份区块在导出 / 导入之后、回收站之前', async () => {
    renderSection()
    await screen.findByText('还没有数据库备份')

    const backup = screen.getByTestId('backup-block')
    const importButton = screen.getByRole('button', { name: '导入 JSON…' })
    const trashButton = screen.getByRole('button', { name: '回收站' })

    expect(
      importButton.compareDocumentPosition(backup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      backup.compareDocumentPosition(trashButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('保留策略数字来自服务端 retention 字段，不在前端写死', async () => {
    server.use(
      http.get('/api/data/backups', () =>
        HttpResponse.json({
          dir: backupsDir,
          items: [],
          retention: { manual: 2, 'pre-migration': 1, 'pre-import': 1, 'pre-purge': 1 },
        }),
      ),
    )

    renderSection()
    expect(await screen.findByText('还没有数据库备份')).toBeTruthy()
    const text = screen.getByTestId('backup-block').textContent ?? ''
    expect(text).toContain('手动 2 份')
    expect(text).toContain('迁移前 1 份')
    expect(text).not.toContain('手动 10 份')
  })

  it('加载态：读取中…；读到之前不先下「空」或「不可用」的结论', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/data/backups', async () => {
        await gate
        return HttpResponse.json({ dir: backupsDir, items: [], retention })
      }),
    )

    renderSection()
    expect(await screen.findByText('读取中…')).toBeTruthy()
    expect(screen.queryByText('还没有数据库备份')).toBeNull()
    expect(screen.queryByText('备份不可用')).toBeNull()

    await act(async () => {
      release()
    })
    expect(await screen.findByText('还没有数据库备份')).toBeTruthy()
    expect(screen.queryByText('读取中…')).toBeNull()
  })

  it('列表：label、文件名（title 全路径）、大小、相对时间（title ISO）与目录打开；不提供逐条删除或恢复按钮', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    ;(globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } }

    const preMigration = backupItem('git-nest-pre-migration-20261219-100000.db', {
      reason: 'pre-migration',
      label: '迁移前自动备份',
      size: 4096,
      createdAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    })
    const manual = backupItem('git-nest-manual-20261218-090000.db', {
      size: 1024,
      createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    })
    server.use(
      http.get('/api/data/backups', () =>
        HttpResponse.json({ dir: backupsDir, items: [preMigration, manual], retention }),
      ),
    )

    renderSection()

    expect(await screen.findByText('迁移前自动备份')).toBeTruthy()
    expect(screen.getByText('手动备份')).toBeTruthy()
    expect(screen.getByText(preMigration.name)).toBeTruthy()
    expect(screen.getByText(manual.name)).toBeTruthy()

    // 文件名 title 给完整路径
    expect(screen.getByTitle(preMigration.path)).toBeTruthy()
    expect(screen.getByTitle(manual.path)).toBeTruthy()

    // 大小用 formatBytes；相对时间的 title 是 ISO
    expect(screen.getByText(formatBytes(4096))).toBeTruthy()
    expect(screen.getByText(formatBytes(1024))).toBeTruthy()
    const time = screen.getByTitle(preMigration.createdAt)
    expect(time.textContent).toBe(formatRelative(preMigration.createdAt))
    expect(time.textContent).toBe('2 小时前')

    // 列表按服务端顺序（新→旧）
    const list = screen.getByRole('list', { name: '数据库备份列表' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      expect.stringContaining(preMigration.name),
      expect.stringContaining(manual.name),
    ])
    // 没有逐条删除 / 恢复按钮：保留策略自动裁剪，恢复必须关应用手动做
    expect(within(list).queryByRole('button')).toBeNull()

    // 备份目录显示（可选中）+ 打开目录交给平台层
    expect(screen.getByText(backupsDir)).toBeTruthy()
    fireEvent.click(
      within(screen.getByTestId('backup-block')).getByRole('button', {
        name: '在文件资源管理器中打开',
      }),
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('open_directory', { path: backupsDir }),
    )
  })

  it('立即备份：忙碌时「正在备份…」禁用；成功显示「已备份：<文件名>」并刷新列表', async () => {
    let items: BackupInfo[] = []
    let gets = 0
    let posts = 0
    const created = backupItem('git-nest-manual-20261219-150000.db', {
      size: 8192,
      createdAt: new Date().toISOString(),
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/data/backups', () => {
        gets += 1
        return HttpResponse.json({ dir: backupsDir, items, retention })
      }),
      http.post('/api/data/backup', async () => {
        posts += 1
        await gate
        items = [created, ...items]
        return HttpResponse.json({ backup: created })
      }),
    )

    renderSection()
    expect(await screen.findByText('还没有数据库备份')).toBeTruthy()
    const getsBefore = gets

    fireEvent.click(screen.getByRole('button', { name: '立即备份数据库' }))

    // 请求还没回：按钮禁用并换成「正在备份…」，不提前显示成功
    const busy = (await screen.findByRole('button', { name: '正在备份…' })) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(screen.queryByTestId('backup-result')).toBeNull()

    await act(async () => {
      release()
    })

    const result = await screen.findByTestId('backup-result')
    await waitFor(() => expect(result.textContent).toContain(`已备份：${created.name}`))
    await waitFor(() => expect(posts).toBe(1))

    // 列表刷新：新备份出现、空态消失，且是重新取了一次（不是只改了本地提示）。
    // 「已备份」提示里也有同一个文件名，所以这条只在列表里找。
    await waitFor(() =>
      expect(within(screen.getByTestId('backup-list')).getByText(created.name)).toBeTruthy(),
    )
    await waitFor(() => expect(screen.queryByText('还没有数据库备份')).toBeNull())
    await waitFor(() => expect(gets).toBeGreaterThan(getsBefore))
    expect(gets).toBeGreaterThan(getsBefore)

    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: '立即备份数据库' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    )
  })

  it('手动备份失败（500）：ApiError.message 可见，不显示成功、列表不变', async () => {
    const existing = backupItem('git-nest-manual-20261218-090000.db')
    server.use(
      http.get('/api/data/backups', () =>
        HttpResponse.json({ dir: backupsDir, items: [existing], retention }),
      ),
      http.post('/api/data/backup', () =>
        HttpResponse.json(
          { code: 'backup_failed', message: '数据库备份失败：磁盘写满了' },
          { status: 500 },
        ),
      ),
    )

    renderSection()
    await screen.findByText(existing.name)

    fireEvent.click(screen.getByRole('button', { name: '立即备份数据库' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('备份失败：数据库备份失败：磁盘写满了')
    expect(screen.queryByTestId('backup-result')).toBeNull()
    // 列表还是原来那一份，没有凭空多出一条
    expect(within(screen.getByTestId('backup-list')).getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText(existing.name)).toBeTruthy()
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: '立即备份数据库' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    )
  })

  it('手动备份遇到 409（无可用目录）：原因可见，不假装成功', async () => {
    server.use(
      http.get('/api/data/backups', () =>
        HttpResponse.json({ dir: backupsDir, items: [], retention }),
      ),
      http.post('/api/data/backup', () =>
        HttpResponse.json(
          { code: 'backup_unavailable', message: '当前数据库没有文件路径，无法做数据库备份' },
          { status: 409 },
        ),
      ),
    )

    renderSection()
    expect(await screen.findByText('还没有数据库备份')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '立即备份数据库' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('备份失败：当前数据库没有文件路径，无法做数据库备份')
    expect(screen.queryByTestId('backup-result')).toBeNull()
    // 空态还在，没有假装多了一份备份
    expect(screen.getByText('还没有数据库备份')).toBeTruthy()
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: '立即备份数据库' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    )
  })

  it('读取失败：ErrorNote + 重试；不显示成空态，重试成功后列出备份', async () => {
    let gets = 0
    const item = backupItem('git-nest-manual-20261219-140000.db')
    server.use(
      http.get('/api/data/backups', () => {
        gets += 1
        if (gets === 1) {
          return HttpResponse.json(
            { code: 'internal', message: '备份目录读不到：EACCES' },
            { status: 500 },
          )
        }
        return HttpResponse.json({ dir: backupsDir, items: [item], retention })
      }),
    )

    renderSection()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('读不到备份列表：备份目录读不到：EACCES')
    // 错误态不能显示成「还没有备份」
    expect(screen.queryByText('还没有数据库备份')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(item.name)).toBeTruthy()
    await waitFor(() => expect(gets).toBeGreaterThanOrEqual(2))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('dir=null：说明当前数据库没有文件路径、备份不可用；按钮禁用，不显示成「还没有备份」', async () => {
    server.use(
      http.get('/api/data/backups', () => HttpResponse.json({ dir: null, items: [], retention })),
    )

    renderSection()

    expect(await screen.findByText('备份不可用')).toBeTruthy()
    expect(screen.getByTestId('backup-block').textContent).toContain('当前数据库没有文件路径')
    expect(screen.queryByText('还没有数据库备份')).toBeNull()

    const button = screen.getByRole('button', { name: '立即备份数据库' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('title')).toContain('没有文件路径')
    // 没有目录可打开
    expect(
      within(screen.getByTestId('backup-block')).queryByRole('button', {
        name: '在文件资源管理器中打开',
      }),
    ).toBeNull()
  })
})

describe('数据库结构指纹', () => {
  it('截短显示 + title 给全量 + 迁移数', async () => {
    renderSection()

    const short = await screen.findByTitle(fingerprint)
    expect(short.textContent).toBe(`${fingerprint.slice(0, 12)}…`)
    expect(short.getAttribute('title')).toBe(fingerprint)
    expect(screen.getByText('3 个迁移')).toBeTruthy()
    expect(screen.queryByText('不一致')).toBeNull()
  })

  it('库里的指纹与当前程序不一致时标出来（不只显示一个漂亮哈希）', async () => {
    server.use(
      http.get('/api/schema', () =>
        HttpResponse.json({
          ...schema,
          ok: false,
          storedFingerprint: 'ff'.repeat(32),
        }),
      ),
    )

    renderSection()
    await screen.findByTitle(fingerprint)
    expect(screen.getByText('不一致')).toBeTruthy()
  })

  it('读不到就如实说读不到，不显示假指纹', async () => {
    server.use(
      http.get('/api/schema', () =>
        HttpResponse.json({ code: 'internal', message: 'schema 读不出来' }, { status: 500 }),
      ),
    )

    renderSection()

    const failed = await screen.findByText('读不到结构指纹')
    expect(failed.getAttribute('title')).toContain('schema 读不出来')
    expect(screen.queryByTitle(fingerprint)).toBeNull()
    expect(screen.queryByText(/个迁移/)).toBeNull()
  })
})

describe('回收站入口', () => {
  it('数量来自 GET /api/trash，点击打开全局回收站弹窗', async () => {
    server.use(
      http.get('/api/trash', () =>
        HttpResponse.json({ items: [trashItem(1, 'alpha'), trashItem(2, 'beta')] }),
      ),
    )

    renderSection()
    const button = await screen.findByRole('button', { name: '回收站（2）' })
    fireEvent.click(button)
    expect(useUiStore.getState().trashOpen).toBe(true)
  })

  it('回收站为空时只显示「回收站」，不编一个（0）', async () => {
    renderSection()
    const button = await screen.findByRole('button', { name: '回收站' })
    expect(button.textContent).toBe('回收站')
    fireEvent.click(button)
    expect(useUiStore.getState().trashOpen).toBe(true)
  })
})

/**
 * 排查与日志挂在数据组最底部：它是排查工具，不该插断导出 / 导入 / 备份 / 回收站 /
 * 结构指纹的阅读顺序。日志列表与诊断包导出的细节由 `LogsBlock.test.tsx` 盯住；
 * 这里只钉「确实挂进来了、位置对、默认兜底能跑通」。
 */
describe('排查与日志', () => {
  it('位置：在数据库备份、回收站与结构指纹之后；默认日志目录与空态可用，打开目录交给平台层', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    ;(globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } }

    renderSection()

    expect(await screen.findByTestId('logs-empty')).toBeTruthy()
    const logsBlock = screen.getByTestId('logs-block')
    expect(within(logsBlock).getByRole('heading', { name: '排查与日志' })).toBeTruthy()

    // 位置：备份块、回收站入口、结构指纹行都在它前面
    const earlier = [
      screen.getByTestId('backup-block'),
      screen.getByRole('button', { name: '回收站' }),
      screen.getByText('数据库结构'),
    ]
    for (const node of earlier) {
      expect(
        node.compareDocumentPosition(logsBlock) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    }

    // 默认 mock（test/mocks/server.ts）兜底：有日志目录、暂时没有文件
    const blockText = logsBlock.textContent ?? ''
    expect(blockText).toContain('D:/data/git-nest/logs')
    expect(blockText).toContain('还没有日志文件')
    // 服务端默认 2,000,000 字节，经 formatBytes（1024 进制）显示为 1.9 MB
    expect(blockText).toContain('单份最多 1.9 MB')
    expect(blockText).toContain('保留最近 5 份')
    expect(within(logsBlock).getByRole('button', { name: '导出诊断包' })).toBeTruthy()

    fireEvent.click(
      within(logsBlock).getByRole('button', { name: '在文件资源管理器中打开' }),
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('open_directory', {
        path: 'D:/data/git-nest/logs',
      }),
    )
  })

  it('默认兜底也能导出诊断包：显示已生成文件名与完整路径', async () => {
    renderSection()
    expect(await screen.findByTestId('logs-empty')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }))

    const result = await screen.findByTestId('diagnostics-result')
    expect(result.textContent).toContain('已生成：')
    expect(result.textContent).toContain('git-nest-diag-20261219-120000.json')
    expect(result.textContent).toContain(
      'D:/data/git-nest/diagnostics/git-nest-diag-20261219-120000.json',
    )
  })
})
