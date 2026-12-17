import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { schemaFingerprint } from '../src/db/schema.ts'
import * as projectRepo from '../src/repos/projects.ts'

/**
 * 导出 / 导入（第 3 批）。
 *
 * 要钉住的行为：
 * - **导出**：JSON 形状（format/version/…）+ Markdown 人读版；写进注入的临时 exportsDir，
 *   不覆盖同名（同秒冲突加 `-2`）、目录自动建；JSON 不含派生状态（repo_state/回收站）；
 *   非法 format → 422；
 * - **导入**：往返还原（导出 → 新库导入 → 再导出，项目/记录/标签含颜色/分类/暂停归档/
 *   加入时间/排序全部一致）；只合并不覆盖（已有路径保留现有记录）；不要求目录存在；
 *   批内重复跳过；幂等（同一份再导一次 created=0、全 skipped）；分类 key/label 映射与
 *   未知分类归空串；非法标签名跳过、坏颜色/超限/坏格式 422；项目上限 2000；
 *   请求体 >1MB（默认上限）仍能导入；整批一个事务（中途失败不留半截）。
 *
 * 导出目录全部注入临时目录（每个 app 一个），绝不写仓库里的 `data/`。
 */

const json = { 'content-type': 'application/json' }
const slashed = (p: string) => p.replace(/\\/g, '/')
const SKIP_REASON = '已经在清单里（保留现有记录）'

let root: string
let dirSeq = 0

interface Ctx {
  db: DB
  app: ReturnType<typeof buildApp>['app']
  exportsDir: string
}

const openCtxs: Ctx[] = []

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-export-import-')))
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (openCtxs.length > 0) {
    const ctx = openCtxs.pop()!
    await ctx.app.close()
    ctx.db.close()
  }
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/** 每个用例一个干净的内存库 + 独立导出目录（目录一开始不存在，顺手验证自动创建）。 */
async function freshApp(tag: string): Promise<Ctx> {
  const db = openDatabase(':memory:')
  const exportsDir = path.join(root, `${tag}-exports`)
  const app = buildApp({ db, logger: false, exportsDir }).app
  const ctx: Ctx = { db, app, exportsDir }
  openCtxs.push(ctx)
  return ctx
}

function makeDir(name: string): string {
  dirSeq += 1
  const dir = path.join(root, `${name}-${dirSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

interface ApiProject {
  id: number
  name: string
  path: string
  remoteUrl: string | null
  isOwn: boolean
  paused: boolean
  archived: boolean
  category: string
  record: string
  addedAt: string
  sortOrder: number
  tags: { id: number; name: string; color: string | null }[]
}

interface CreateProjectOptions {
  dir?: string
  category?: string
  record?: string
  isOwn?: boolean
  sortOrder?: number
  remoteUrl?: string
}

async function createProject(
  ctx: Ctx,
  name: string,
  opts: CreateProjectOptions = {},
): Promise<ApiProject> {
  const dir = opts.dir ?? makeDir(name)
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: json,
    payload: {
      name,
      path: dir,
      // 显式给 remoteUrl：不让用例去跑 git 读 origin
      remoteUrl: opts.remoteUrl ?? 'https://example.com/x.git',
      category: opts.category ?? 'tools',
      record: opts.record ?? '',
      isOwn: opts.isOwn ?? false,
      ...(opts.sortOrder === undefined ? {} : { sortOrder: opts.sortOrder }),
    },
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json().project as ApiProject
}

async function getProject(ctx: Ctx, id: number): Promise<ApiProject> {
  const res = await ctx.app.inject({ method: 'GET', url: `/api/projects/${id}` })
  expect(res.statusCode, res.body).toBe(200)
  return res.json().project as ApiProject
}

async function createCategory(ctx: Ctx, label: string, icon?: string): Promise<{ key: string }> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/categories',
    headers: json,
    payload: { label, ...(icon === undefined ? {} : { icon }) },
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json().category as { key: string }
}

async function createTag(ctx: Ctx, name: string, color?: string): Promise<void> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/tags',
    headers: json,
    payload: { name, ...(color === undefined ? {} : { color }) },
  })
  expect(res.statusCode, res.body).toBe(201)
}

async function setProjectTagNames(ctx: Ctx, id: number, tagNames: string[]): Promise<void> {
  const res = await ctx.app.inject({
    method: 'PUT',
    url: `/api/projects/${id}/tags`,
    headers: json,
    payload: { tagNames },
  })
  expect(res.statusCode, res.body).toBe(200)
}

async function patchProject(ctx: Ctx, id: number, patch: Record<string, unknown>): Promise<void> {
  const res = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/projects/${id}`,
    headers: json,
    payload: patch,
  })
  expect(res.statusCode, res.body).toBe(200)
}

interface ExportResponse {
  format: 'json' | 'markdown'
  path: string
  dir: string
  bytes: number
  projects: number
  categories: number
  tags: number
  exportedAt: string
  schemaFingerprint: string
}

interface ExportProject {
  name: string
  path: string
  remoteUrl: string | null
  isOwn: boolean
  category: string
  record: string
  addedAt: string
  sortOrder: number
  paused: boolean
  archived: boolean
  tags: { name: string; color: string | null }[]
}

interface ExportData {
  format: 'git-nest-export'
  version: 1
  exportedAt: string
  schemaFingerprint: string
  categories: { key: string; label: string; icon: string | null }[]
  tags: { name: string; color: string | null }[]
  projects: ExportProject[]
}

async function exportRaw(
  ctx: Ctx,
  format: 'json' | 'markdown' = 'json',
): Promise<{ body: ExportResponse; content: string }> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/data/export',
    headers: json,
    payload: { format },
  })
  expect(res.statusCode, res.body).toBe(200)
  const body = res.json() as ExportResponse
  const content = fs.readFileSync(body.path, 'utf8')
  return { body, content }
}

async function exportJson(ctx: Ctx): Promise<ExportData> {
  const { body, content } = await exportRaw(ctx, 'json')
  expect(body.format).toBe('json')
  return JSON.parse(content) as ExportData
}

async function importData(
  ctx: Ctx,
  data: unknown,
  expectStatus = 200,
): Promise<Record<string, unknown>> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/data/import',
    headers: json,
    payload: { data },
  })
  expect(res.statusCode, res.body).toBe(expectStatus)
  return res.json() as Record<string, unknown>
}

/** 一份合法导出载荷（不传的字段用空数组）；项目字段可以只写 name/path（其余有安全默认）。 */
function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 'git-nest-export',
    version: 1,
    categories: [],
    tags: [],
    projects: [],
    ...overrides,
  }
}

let ghostSeq = 0
function ghostPath(name: string): string {
  ghostSeq += 1
  // 刻意**不创建目录**：导入不要求路径存在（换机器恢复时路径可能暂时不在）
  return path.join(root, 'ghost', `${name}-${ghostSeq}`)
}

/* ====================================================================== 导出 */

describe('POST /api/data/export · JSON', () => {
  it('默认导出 JSON：写进注入的 exportsDir、响应形状与文件内容一致、不含派生状态与回收站', async () => {
    const ctx = await freshApp('json')
    expect(fs.existsSync(ctx.exportsDir), '目录一开始不存在，由导出自动创建').toBe(false)

    const ai = await createCategory(ctx, 'AI 项目', 'brain')
    expect(ai.key).toBe('ai')
    await createTag(ctx, '重要', '#14506E')
    await createTag(ctx, '实验', '#ff0000')
    await createTag(ctx, '无颜色')

    const alpha = await createProject(ctx, 'alpha', {
      category: 'tools',
      record: '记录一\n第二行',
      isOwn: true,
      sortOrder: 10,
    })
    await setProjectTagNames(ctx, alpha.id, ['重要'])

    const beta = await createProject(ctx, 'beta', {
      category: 'ai',
      record: '',
      isOwn: false,
      sortOrder: 25,
    })
    await setProjectTagNames(ctx, beta.id, ['重要', '无颜色'])
    await patchProject(ctx, beta.id, { paused: true, archived: true })

    // 造一个「会被移出清单」的项目：它不该出现在导出里
    const gamma = await createProject(ctx, 'gamma')
    expect((await ctx.app.inject({ method: 'DELETE', url: `/api/projects/${gamma.id}` })).statusCode).toBe(
      200,
    )

    // 给 alpha 造一条派生状态（repo_state）：导出的 JSON 不能把它带出去
    const at = '2026-12-05T00:00:00.000Z'
    const derivedSha = 'f'.repeat(40)
    ctx.db
      .prepare(
        `INSERT INTO repo_state
           (project_id, checked_at, status, ahead, behind, verdict, can_pull,
            upstream_sha, incoming, attempt_at, attempt_status, error)
         VALUES (?, ?, 'behind', 0, 5, 'safe', 1, ?, '[]', ?, 'behind', NULL)`,
      )
      .run(alpha.id, at, derivedSha, at)

    // 不传 body → 默认 json
    const res = await ctx.app.inject({ method: 'POST', url: '/api/data/export' })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as ExportResponse

    // 响应形状固定
    expect(Object.keys(body).sort()).toEqual(
      [
        'bytes',
        'categories',
        'dir',
        'exportedAt',
        'format',
        'path',
        'projects',
        'schemaFingerprint',
        'tags',
      ].sort(),
    )
    expect(body.format).toBe('json')
    expect(body.dir).toBe(path.resolve(ctx.exportsDir))
    expect(fs.existsSync(ctx.exportsDir)).toBe(true)
    expect(path.dirname(body.path)).toBe(path.resolve(ctx.exportsDir))
    expect(path.basename(body.path)).toMatch(/^git-nest-export-\d{8}-\d{6}\.json$/)
    expect(body.projects).toBe(2)
    expect(body.categories).toBe(1)
    expect(body.tags).toBe(3)
    expect(body.schemaFingerprint).toBe(schemaFingerprint())
    expect(Number.isNaN(Date.parse(body.exportedAt))).toBe(false)

    const content = fs.readFileSync(body.path, 'utf8')
    expect(body.bytes).toBe(Buffer.byteLength(content, 'utf8'))
    expect(body.bytes).toBe(fs.statSync(body.path).size)
    const data = JSON.parse(content) as ExportData

    // 顶层形状（format/version 必填）
    expect(Object.keys(data).sort()).toEqual(
      ['categories', 'exportedAt', 'format', 'projects', 'schemaFingerprint', 'tags', 'version'].sort(),
    )
    expect(data.format).toBe('git-nest-export')
    expect(data.version).toBe(1)
    expect(data.exportedAt).toBe(body.exportedAt)
    expect(data.schemaFingerprint).toBe(body.schemaFingerprint)

    // 分类：只带用户自定义分类（内置四个不进导出）
    expect(data.categories).toEqual([{ key: 'ai', label: 'AI 项目', icon: 'brain' }])
    expect(data.categories.some((c) => c.key === 'tools')).toBe(false)

    // 标签：全部标签（含未挂到项目上的「实验」）+ 颜色
    expect(data.tags).toHaveLength(3)
    expect(data.tags).toEqual(
      expect.arrayContaining([
        { name: '重要', color: '#14506E' },
        { name: '实验', color: '#ff0000' },
        { name: '无颜色', color: null },
      ]),
    )

    // 项目：按 id 升序（alpha → beta）；回收站里的 gamma 不在里面
    expect(data.projects.map((p) => p.name)).toEqual(['alpha', 'beta'])
    expect(data.projects.map((p) => p.name)).not.toContain('gamma')

    const exportedAlpha = data.projects[0]!
    expect(Object.keys(exportedAlpha).sort()).toEqual(
      [
        'addedAt',
        'archived',
        'category',
        'isOwn',
        'name',
        'paused',
        'path',
        'record',
        'remoteUrl',
        'sortOrder',
        'tags',
      ].sort(),
    )
    expect(exportedAlpha).toEqual({
      name: 'alpha',
      path: slashed(alpha.path),
      remoteUrl: 'https://example.com/x.git',
      isOwn: true,
      category: 'tools',
      record: '记录一\n第二行',
      addedAt: alpha.addedAt,
      sortOrder: 10,
      paused: false,
      archived: false,
      tags: [{ name: '重要', color: '#14506E' }],
    })

    const exportedBeta = data.projects[1]!
    expect(exportedBeta).toMatchObject({
      name: 'beta',
      path: slashed(beta.path),
      category: 'ai',
      isOwn: false,
      record: '',
      addedAt: beta.addedAt,
      sortOrder: 25,
      paused: true,
      archived: true,
    })
    expect(exportedBeta.tags).toEqual(
      expect.arrayContaining([
        { name: '重要', color: '#14506E' },
        { name: '无颜色', color: null },
      ]),
    )

    // 不含派生状态 / 回收站
    const raw = JSON.stringify(data)
    expect(raw).not.toContain(derivedSha)
    expect(raw).not.toContain('repo_state')
    expect(raw).not.toContain('update_checks')
    expect(raw).not.toContain('project_trash')
    expect(raw).not.toContain('rewriteAlert')

    // 导出里带的指纹与 /api/schema 是同一个
    const schema = await ctx.app.inject({ method: 'GET', url: '/api/schema' })
    expect(schema.json().fingerprint).toBe(body.schemaFingerprint)
  })

  it('非法 format → 422，且不写任何文件', async () => {
    const ctx = await freshApp('bad-format')

    for (const format of ['xml', 'md', 'JSON', 123]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/data/export',
        headers: json,
        payload: { format },
      })
      expect(res.statusCode, `format=${String(format)}`).toBe(422)
      expect(res.json().code).toBe('validation_failed')
    }
    expect(fs.existsSync(ctx.exportsDir)).toBe(false)
  })

  it('同秒重复导出不覆盖：依次得到 `-2` / `-3`，第一份内容原样保留', async () => {
    const ctx = await freshApp('no-overwrite')
    await createProject(ctx, 'once')

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 18, 10, 30, 0))

    const first = await exportRaw(ctx, 'json')
    const second = await exportRaw(ctx, 'json')
    const third = await exportRaw(ctx, 'json')

    expect(path.basename(first.body.path)).toBe('git-nest-export-20261218-103000.json')
    expect(path.basename(second.body.path)).toBe('git-nest-export-20261218-103000-2.json')
    expect(path.basename(third.body.path)).toBe('git-nest-export-20261218-103000-3.json')
    expect(new Set([first.body.path, second.body.path, third.body.path]).size).toBe(3)

    for (const out of [first, second, third]) expect(fs.existsSync(out.body.path)).toBe(true)
    // 三份内容一致（同一时刻、同一份数据）——第二/三次没有把第一份盖掉
    expect(second.content).toBe(first.content)
    expect(third.content).toBe(first.content)
  })

  it('Markdown：文件头写明「JSON 才是恢复用格式」，内容含记录/标签/分类/暂停归档与说明', async () => {
    const ctx = await freshApp('markdown')
    await createCategory(ctx, 'AI 项目', 'brain')
    await createTag(ctx, '重要', '#14506E')
    const alpha = await createProject(ctx, 'alpha', {
      category: 'ai',
      record: '# 我的记录\n\n有 **Markdown** 正文。',
      isOwn: true,
      sortOrder: 10,
    })
    await setProjectTagNames(ctx, alpha.id, ['重要'])
    await patchProject(ctx, alpha.id, { paused: true })
    const beta = await createProject(ctx, 'beta', { category: 'tools' })
    await patchProject(ctx, beta.id, { archived: true })

    const { body, content } = await exportRaw(ctx, 'markdown')
    expect(body.format).toBe('markdown')
    expect(path.basename(body.path)).toMatch(/^git-nest-export-\d{8}-\d{6}\.md$/)
    expect(body.bytes).toBe(Buffer.byteLength(content, 'utf8'))
    expect(body.projects).toBe(2)
    expect(body.categories).toBe(1)
    expect(body.tags).toBe(1)

    // 人读版的基本结构
    expect(content).toContain('# Git Nest 数据导出')
    expect(content).toContain(`- 导出时间：${body.exportedAt}`)
    expect(content).toContain(`- schema 指纹：\`${body.schemaFingerprint}\``)
    // 文件头明确：JSON 才是恢复用格式，本文件供阅读/归档
    expect(content).toContain('JSON 才是恢复用格式')
    expect(content).toContain('本文件供阅读/归档')
    // 声明不含派生状态
    expect(content).toContain('不包含派生状态')

    // 分类 / 标签清单
    expect(content).toContain('- AI 项目（`ai`），图标：brain')
    expect(content).toContain('内置分类（程序自带，不随导出写入）')
    expect(content).toContain('- 重要（#14506E）')

    // 项目字段 + 记录正文
    expect(content).toContain('### alpha')
    expect(content).toContain(`- 路径：\`${slashed(alpha.path)}\``)
    expect(content).toContain('- 分类：AI 项目（ai）')
    expect(content).toContain('- 标签：重要（#14506E）')
    expect(content).toContain('- 远程：https://example.com/x.git')
    expect(content).toContain('- 我自己的：是')
    expect(content).toContain('- 暂停：是')
    expect(content).toContain('- 归档：否')
    expect(content).toContain(`- 加入时间：${alpha.addedAt}`)
    expect(content).toContain('# 我的记录')
    expect(content).toContain('有 **Markdown** 正文。')

    expect(content).toContain('### beta')
    expect(content).toContain('- 我自己的：否')
    expect(content).toContain('- 暂停：否')
    expect(content).toContain('- 归档：是')
    expect(content).toContain('（没有记录）')

    // Markdown 不是恢复格式：开头不是 JSON，也不能当 JSON 解析
    expect(content.startsWith('# ')).toBe(true)
    expect(() => JSON.parse(content)).toThrow()
  })
})

/* ====================================================================== 导入 */

describe('POST /api/data/import · 往返与合并', () => {
  it('导出 → 新库导入 → 再导出：项目/记录/标签颜色/分类/暂停归档/加入时间/排序全部还原', async () => {
    // ---- 源库 ----
    const src = await freshApp('roundtrip-src')
    await createCategory(src, 'AI 项目', 'brain')
    await createTag(src, '重要', '#14506E')
    await createTag(src, '实验', '#ff0000')
    await createTag(src, '无颜色')
    await createTag(src, '只建未用', '#00ff00')

    const alpha = await createProject(src, 'alpha', {
      category: 'tools',
      record: '第一行\n\n- 要点一\n- 要点二',
      isOwn: true,
      sortOrder: 10,
    })
    await setProjectTagNames(src, alpha.id, ['重要'])
    await patchProject(src, alpha.id, { paused: true })

    const beta = await createProject(src, 'beta', {
      category: 'ai',
      record: '',
      isOwn: false,
      sortOrder: 25,
    })
    await setProjectTagNames(src, beta.id, ['重要', '无颜色', '实验'])
    await patchProject(src, beta.id, { archived: true })
    // remoteUrl 为空的项目也要能往返
    src.db.prepare('UPDATE projects SET remote_url = NULL WHERE id = ?').run(beta.id)

    // 回收站里的项目不进导出
    const gamma = await createProject(src, 'gamma')
    expect((await src.app.inject({ method: 'DELETE', url: `/api/projects/${gamma.id}` })).statusCode).toBe(
      200,
    )

    const data1 = await exportJson(src)
    expect(data1.projects.map((p) => p.name)).toEqual(['alpha', 'beta'])
    expect(data1.projects[1]!.remoteUrl).toBeNull()

    // ---- 目标库：导入 ----
    const dst = await freshApp('roundtrip-dst')
    const imported = await importData(dst, data1)
    expect(imported).toMatchObject({
      projectsCreated: 2,
      projectsSkipped: 0,
      categoriesCreated: 1,
      tagsCreated: 4,
      skipped: [],
      categoriesMapped: { ai: 'ai', tools: 'tools' },
      schemaFingerprint: schemaFingerprint(),
    })

    // 逐项核对：标签/分类/记录/时间/暂停归档
    const dstProjects = (await dst.app.inject({ method: 'GET', url: '/api/projects?includeArchived=1' })).json()
      .projects as ApiProject[]
    expect(dstProjects.map((p) => p.name).sort()).toEqual(['alpha', 'beta'])
    const restoredAlpha = dstProjects.find((p) => p.name === 'alpha')!
    expect(restoredAlpha).toMatchObject({
      path: slashed(alpha.path),
      remoteUrl: 'https://example.com/x.git',
      isOwn: true,
      category: 'tools',
      record: '第一行\n\n- 要点一\n- 要点二',
      addedAt: alpha.addedAt,
      sortOrder: 10,
      paused: true,
      archived: false,
    })
    expect(restoredAlpha.tags.map((t) => ({ name: t.name, color: t.color }))).toEqual([
      { name: '重要', color: '#14506E' },
    ])

    const restoredBeta = dstProjects.find((p) => p.name === 'beta')!
    expect(restoredBeta).toMatchObject({
      path: slashed(beta.path),
      remoteUrl: null,
      isOwn: false,
      category: 'ai',
      record: '',
      addedAt: beta.addedAt,
      sortOrder: 25,
      paused: false,
      archived: true,
    })
    // 归档项目默认不列；includeArchived=1 才在（上面已经查到）
    const defaultList = (await dst.app.inject({ method: 'GET', url: '/api/projects' })).json()
      .projects as ApiProject[]
    expect(defaultList.map((p) => p.name)).toEqual(['alpha'])

    const dstCategories = (await dst.app.inject({ method: 'GET', url: '/api/categories' })).json()
      .categories as { key: string; label: string; icon: string | null; builtin: boolean }[]
    expect(dstCategories.find((c) => c.key === 'ai')).toMatchObject({
      label: 'AI 项目',
      icon: 'brain',
      builtin: false,
    })

    const dstTags = (await dst.app.inject({ method: 'GET', url: '/api/tags' })).json().tags as {
      name: string
      color: string | null
    }[]
    expect(dstTags.map((t) => ({ name: t.name, color: t.color }))).toEqual(
      expect.arrayContaining([
        { name: '重要', color: '#14506E' },
        { name: '实验', color: '#ff0000' },
        { name: '无颜色', color: null },
        { name: '只建未用', color: '#00ff00' },
      ]),
    )

    // 再导出一次：内容与源导出一致（除 exportedAt 外）
    const data2 = await exportJson(dst)
    expect(data2.projects).toEqual(data1.projects)
    expect(data2.categories).toEqual(data1.categories)
    expect(data2.tags).toEqual(data1.tags)
    expect(data2.format).toBe('git-nest-export')
    expect(data2.version).toBe(1)
    expect(data2.schemaFingerprint).toBe(data1.schemaFingerprint)
  })

  it('重复导入幂等：同一份 JSON 再导一次 → created=0、全部 skipped；已有路径不覆盖', async () => {
    const ctx = await freshApp('merge')
    const existingDir = makeDir('existing')
    const existing = await createProject(ctx, 'existing', {
      dir: existingDir,
      category: 'tools',
      record: '原有记录',
    })
    await createTag(ctx, '已有标签', '#14506E')
    await setProjectTagNames(ctx, existing.id, ['已有标签'])
    await patchProject(ctx, existing.id, { paused: true })

    const ghostA = ghostPath('ghost-a')
    const ghostB = ghostPath('ghost-b')
    const data = payload({
      tags: [
        { name: '已有标签', color: '#999999' },
        { name: '新标签', color: '#333333' },
      ],
      projects: [
        // 已有路径：记录/名字/分类/暂停/标签全都要保留现有值
        {
          name: '覆盖尝试',
          path: existingDir,
          record: '新记录不该进来',
          category: 'backups',
          paused: false,
          tags: [{ name: '已有标签', color: '#111111' }],
        },
        { name: 'ghost-a', path: ghostA, category: 'tools', tags: [{ name: '新标签', color: '#333333' }] },
        // 批内重复（同一路径）：第二份跳过，保留先出现的
        { name: 'ghost-a-dup', path: ghostA, category: 'tools' },
        // 目录不存在也行
        { name: 'ghost-b', path: ghostB, category: 'tools' },
      ],
    })

    const first = await importData(ctx, data)
    expect(first).toMatchObject({
      projectsCreated: 2,
      projectsSkipped: 2,
      categoriesCreated: 0,
      tagsCreated: 1,
      categoriesMapped: { tools: 'tools' },
      schemaFingerprint: schemaFingerprint(),
    })
    expect(first.skipped).toEqual([
      { path: slashed(existingDir), reason: SKIP_REASON },
      { path: slashed(ghostA), reason: SKIP_REASON },
    ])

    // 已有项目：一个字都没被覆盖
    const unchanged = await getProject(ctx, existing.id)
    expect(unchanged).toMatchObject({
      name: 'existing',
      category: 'tools',
      record: '原有记录',
      paused: true,
    })
    expect(unchanged.tags.map((t) => ({ name: t.name, color: t.color }))).toEqual([
      { name: '已有标签', color: '#14506E' },
    ])

    // 已有标签保留原颜色；新标签按快照颜色创建
    const tags = (await ctx.app.inject({ method: 'GET', url: '/api/tags' })).json().tags as {
      name: string
      color: string | null
    }[]
    expect(tags.find((t) => t.name === '已有标签')?.color).toBe('#14506E')
    expect(tags.find((t) => t.name === '新标签')?.color).toBe('#333333')

    // 不存在的目录照样进清单
    const ghostRow = ctx.db
      .prepare('SELECT id, path FROM projects WHERE name = ?')
      .get('ghost-a') as { id: number; path: string }
    expect(ghostRow.path).toBe(slashed(ghostA))
    expect(fs.existsSync(ghostA)).toBe(false)
    const ghostProject = await getProject(ctx, ghostRow.id)
    expect(ghostProject.tags.map((t) => ({ name: t.name, color: t.color }))).toEqual([
      { name: '新标签', color: '#333333' },
    ])

    // ---- 再导入同一份：全部跳过，库不再变化 ----
    const projectCountBefore = (ctx.db.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n
    const tagCountBefore = (ctx.db.prepare('SELECT COUNT(*) AS n FROM tags').get() as { n: number }).n
    const second = await importData(ctx, data)
    expect(second).toMatchObject({
      projectsCreated: 0,
      projectsSkipped: 4,
      categoriesCreated: 0,
      tagsCreated: 0,
      categoriesMapped: { tools: 'tools' },
    })
    expect(second.skipped).toEqual([
      { path: slashed(existingDir), reason: SKIP_REASON },
      { path: slashed(ghostA), reason: SKIP_REASON },
      { path: slashed(ghostA), reason: SKIP_REASON },
      { path: slashed(ghostB), reason: SKIP_REASON },
    ])
    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n).toBe(
      projectCountBefore,
    )
    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM tags').get() as { n: number }).n).toBe(tagCountBefore)
    expect((await getProject(ctx, existing.id)).record).toBe('原有记录')
  })

  it('分类映射：同 key / 同 label 映射到已有；新建分类；内置 key 直接用；坏 icon/保留名跳过；未知分类归空串', async () => {
    const ctx = await freshApp('category-map')
    const ai = await createCategory(ctx, 'AI 项目', 'brain')
    expect(ai.key).toBe('ai')

    const projects = [
      { name: 'builtin', path: ghostPath('builtin'), category: 'tools' },
      { name: 'by-label', path: ghostPath('by-label'), category: 'legacy-ai' },
      { name: 'new-cat', path: ghostPath('new-cat'), category: 'legacy-ml' },
      { name: 'unknown', path: ghostPath('unknown'), category: 'mystery' },
      { name: 'bad-icon-project', path: ghostPath('bad-icon-project'), category: 'bad-icon' },
    ]
    const result = await importData(
      ctx,
      payload({
        categories: [
          // 同 key 已存在 → 用已有（不覆盖现有名字/图标）
          { key: 'ai', label: '想改名', icon: 'code' },
          // 不同 key、同 label（归一 + 忽略大小写）→ 映射到已有 ai
          { key: 'legacy-ai', label: 'ai  项目', icon: null },
          // 全新分类：中文取不出 slug → cat-1
          { key: 'legacy-ml', label: '机器学习', icon: 'brain' },
          // icon 不在白名单 → 跳过（项目引用它时归空串）
          { key: 'bad-icon', label: '坏图标', icon: 'not-a-real-icon' },
          // 保留名 → 跳过
          { key: 'reserved', label: '未分类', icon: null },
        ],
        projects,
      }),
    )

    expect(result).toMatchObject({
      projectsCreated: 5,
      projectsSkipped: 0,
      categoriesCreated: 1,
      categoriesMapped: {
        ai: 'ai',
        'legacy-ai': 'ai',
        'legacy-ml': 'cat-1',
        'bad-icon': '',
        reserved: '',
        tools: 'tools',
        mystery: '',
      },
    })

    const rows = ctx.db
      .prepare('SELECT name, category FROM projects ORDER BY id')
      .all() as { name: string; category: string }[]
    expect(Object.fromEntries(rows.map((r) => [r.name, r.category]))).toEqual({
      builtin: 'tools',
      'by-label': 'ai',
      'new-cat': 'cat-1',
      unknown: '',
      'bad-icon-project': '',
    })

    // 已有分类不被覆盖
    const categories = (await ctx.app.inject({ method: 'GET', url: '/api/categories' })).json()
      .categories as { key: string; label: string; icon: string | null; builtin: boolean }[]
    expect(categories.find((c) => c.key === 'ai')).toMatchObject({
      label: 'AI 项目',
      icon: 'brain',
    })
    // 新分类按 createCategory 规则生成 key
    expect(categories.find((c) => c.key === 'cat-1')).toMatchObject({
      label: '机器学习',
      icon: 'brain',
      builtin: false,
    })
    // 坏图标 / 保留名没有进表
    expect(categories).toHaveLength(4 + 2)
    expect(categories.some((c) => c.label === '坏图标' || c.label === '未分类')).toBe(false)
    expect(categories.some((c) => c.key === 'bad-icon' || c.key === 'reserved')).toBe(false)
  })

  it('标签：非法名字跳过；已存在保留原色；缺失按快照颜色重建；项目标签只挂合法名字', async () => {
    const ctx = await freshApp('tag-rules')
    await createTag(ctx, '保留色', '#111111')

    const result = await importData(
      ctx,
      payload({
        tags: [
          { name: '保留色', color: '#999999' }, // 已存在 → 保持 #111111
          { name: '新标签', color: '#222222' }, // 新建
          { name: '   ', color: null }, // 空名 → 跳过
          { name: 'x'.repeat(41), color: null }, // 超长 → 跳过
        ],
        projects: [
          {
            name: 'tagged',
            path: ghostPath('tagged'),
            tags: [
              { name: '保留色', color: '#999999' },
              { name: '只属于项目', color: '#333333' }, // 没在顶层 tags 里 → 按项目快照颜色建
              { name: '  ', color: null }, // 非法 → 跳过
              { name: 'y'.repeat(41), color: null }, // 非法 → 跳过
            ],
          },
        ],
      }),
    )
    expect(result).toMatchObject({
      projectsCreated: 1,
      tagsCreated: 2,
      categoriesMapped: {},
    })

    const tags = ctx.db.prepare('SELECT name, color FROM tags ORDER BY name').all() as {
      name: string
      color: string | null
    }[]
    expect(tags).toEqual(
      expect.arrayContaining([
        { name: '保留色', color: '#111111' },
        { name: '新标签', color: '#222222' },
        { name: '只属于项目', color: '#333333' },
      ]),
    )
    // 非法名字没有入库（也没有空名/超长名）
    expect(tags.map((t) => t.name).sort()).toEqual(['保留色', '只属于项目', '新标签'].sort())

    const projectId = (ctx.db.prepare('SELECT id FROM projects WHERE name = ?').get('tagged') as {
      id: number
    }).id
    const project = await getProject(ctx, projectId)
    expect(project.tags.map((t) => ({ name: t.name, color: t.color }))).toEqual([
      { name: '保留色', color: '#111111' },
      { name: '只属于项目', color: '#333333' },
    ])
  })

  it('非法载荷 → 422，且一条都不落库', async () => {
    const ctx = await freshApp('invalid')

    const badPayloads: { label: string; data: unknown }[] = [
      { label: '缺 data', data: undefined },
      { label: 'data 不是对象', data: 'nope' },
      { label: 'format 不对', data: payload({ format: 'some-other-export' }) },
      { label: 'version 不对', data: payload({ version: 2 }) },
      { label: '缺 projects', data: { format: 'git-nest-export', version: 1 } },
      { label: 'name 为空', data: payload({ projects: [{ name: '  ', path: ghostPath('x') }] }) },
      { label: 'name 过长', data: payload({ projects: [{ name: 'n'.repeat(121), path: ghostPath('x') }] }) },
      { label: 'path 为空', data: payload({ projects: [{ name: 'x', path: ' ' }] }) },
      { label: 'path 过长', data: payload({ projects: [{ name: 'x', path: `C:/${'p'.repeat(400)}` }] }) },
      {
        label: 'record 过长',
        data: payload({ projects: [{ name: 'x', path: ghostPath('x'), record: 'r'.repeat(20_001) }] }),
      },
      {
        label: '项目 tags 超过 20 个',
        data: payload({
          projects: [
            {
              name: 'x',
              path: ghostPath('x'),
              tags: Array.from({ length: 21 }, (_, i) => ({ name: `t${i}`, color: null })),
            },
          ],
        }),
      },
      {
        label: '颜色不合规则',
        data: payload({
          tags: [{ name: '坏颜色', color: 'red' }],
          projects: [{ name: 'x', path: ghostPath('x') }],
        }),
      },
      {
        label: '项目 tag 颜色不合规则',
        data: payload({
          projects: [
            { name: 'x', path: ghostPath('x'), tags: [{ name: 't', color: '#12345' }] },
          ],
        }),
      },
      {
        label: '项目数超过上限 2000',
        data: payload({
          projects: Array.from({ length: 2001 }, (_, i) => ({ name: `p${i}`, path: `C:/ghost/${i}` })),
        }),
      },
    ]

    for (const { label, data } of badPayloads) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/data/import',
        headers: json,
        payload: { data },
      })
      expect(res.statusCode, label).toBe(422)
      expect(res.json().code, label).toBe('validation_failed')
    }

    // 校验失败不进事务：项目/标签/自定义分类一个都没落
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 0 })
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM tags').get()).toEqual({ n: 0 })
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM categories WHERE builtin = 0').get()).toEqual({
      n: 0,
    })
  })

  it('请求体 >1MB（默认上限）仍能导入：60 条 2 万字记录（约 1.2MB）', async () => {
    const ctx = await freshApp('body-limit')
    const record = 'x'.repeat(20_000)
    const projects = Array.from({ length: 60 }, (_, i) => ({
      name: `big-${i}`,
      path: `C:/ghost/big/${i}`,
      record,
    }))
    const body = { data: payload({ projects }) }
    expect(JSON.stringify(body).length).toBeGreaterThan(1024 * 1024)

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/data/import',
      headers: json,
      payload: body,
    })
    expect(res.statusCode, res.body.slice(0, 200)).toBe(200)
    expect(res.json()).toMatchObject({ projectsCreated: 60, projectsSkipped: 0 })
    // 最长记录原样落库（没被截断/改写）
    const row = ctx.db.prepare('SELECT record FROM projects WHERE name = ?').get('big-0') as {
      record: string
    }
    expect(row.record).toBe(record)
  })

  it('整批一个事务：中途插入失败时项目/分类/标签都不留半截', async () => {
    const ctx = await freshApp('atomic')

    // 让第二条 insert 炸掉（模拟事务中途失败）
    const real = projectRepo.insertProject
    let calls = 0
    const spy = vi.spyOn(projectRepo, 'insertProject').mockImplementation((database, input) => {
      calls += 1
      if (calls === 2) throw new Error('模拟插入失败')
      return real(database, input)
    })

    try {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/data/import',
        headers: json,
        payload: {
          data: payload({
            categories: [{ key: 'new-cat', label: '新分类', icon: null }],
            tags: [{ name: '新标签', color: '#123456' }],
            projects: [
              { name: 'a', path: 'C:/atomic/a', tags: [{ name: '项目标签', color: '#abcdef' }] },
              { name: 'b', path: 'C:/atomic/b' },
            ],
          }),
        },
      })
      expect(calls, '第二条插入确实走到了 spy').toBe(2)
      expect(res.statusCode).toBe(500)
      expect(res.json().code).toBe('internal_error')
    } finally {
      spy.mockRestore()
    }

    // 事务回滚：项目、导入时新建的分类/标签都不该留下
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 0 })
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM categories WHERE builtin = 0').get()).toEqual({
      n: 0,
    })
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM tags').get()).toEqual({ n: 0 })
  })
})
