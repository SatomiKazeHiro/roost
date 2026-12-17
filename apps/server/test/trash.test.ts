import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import {
  readAcknowledgedAlert,
  readBaseline,
  readPendingAlert,
  readRepoState,
  recordRewriteAlert,
  writeBaseline,
  writeRepoState,
} from '../src/repos/repo-state.ts'
import { countTrash, listTrash, moveProjectToTrash } from '../src/repos/trash.ts'

/**
 * 回收站 / 撤销（第 3 批）。
 *
 * 移出清单不再硬删：删除时把项目连同子表原始行快照进 `project_trash`，可恢复、可彻底
 * 删除。要钉住的核心不变量：
 *
 * 1. **删除级联真的清干净**（project_tags / project_flags / repo_state /
 *    upstream_baselines / rewrite_alerts 都不留孤儿行），**磁盘仓库目录一个字节不动**；
 * 2. **恢复把用户在意的东西原样还回来**：标签（含颜色）、分类、记录、加入时间、
 *    isOwn、排序、暂停/归档、repo_state（含 checked_at / attempt / error）、作用域基线；
 * 3. **待确认改写告警必须仍然 pending**——恢复出一个「告警没了」的项目等于把更新闸
 *    悄悄松开，这是这批最关键的安全回归（`/updates/apply` 必须继续拦住）；
 * 4. 原 id 空闲则沿用、被占用则分配新 id；路径冲突 409；彻底删除只删快照。
 */

const json = { 'content-type': 'application/json' }
const BASELINE_SHA = 'a'.repeat(40)
const OBSERVED_SHA = 'b'.repeat(40)
/** 服务端统一用正斜杠存路径（见 lib/paths.ts）；断言时跟着它走。 */
const slashed = (p: string) => p.replace(/\\/g, '/')

let db: DB
let app: ReturnType<typeof buildApp>['app']
let root: string

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-trash-')))
  db = openDatabase(':memory:')
  app = buildApp({ db, logger: false, exportsDir: path.join(root, 'exports') }).app
})

afterAll(async () => {
  await app.close()
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})

let counter = 0
function makeDir(name: string): string {
  counter += 1
  const dir = path.join(root, `${name}-${counter}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

interface AddProjectOptions {
  dir?: string
  category?: string
  record?: string
  isOwn?: boolean
  sortOrder?: number
}

/** 建项目时显式给 remoteUrl：不让用例去跑 git 读 origin。路径必须是真实目录（POST 要求）。 */
async function addProject(name: string, opts: AddProjectOptions = {}): Promise<number> {
  const dir = opts.dir ?? makeDir(name)
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: json,
    payload: {
      name,
      path: dir,
      remoteUrl: 'https://example.com/x.git',
      category: opts.category ?? 'tools',
      record: opts.record ?? '',
      isOwn: opts.isOwn ?? false,
      ...(opts.sortOrder === undefined ? {} : { sortOrder: opts.sortOrder }),
    },
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json().project.id as number
}

async function patchProject(id: number, patch: Record<string, unknown>): Promise<void> {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${id}`,
    headers: json,
    payload: patch,
  })
  expect(res.statusCode, res.body).toBe(200)
}

async function addTag(name: string, color: string): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/tags',
    headers: json,
    payload: { name, color },
  })
  expect(res.statusCode, res.body).toBe(201)
}

async function setProjectTags(id: number, tagNames: string[]): Promise<void> {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/projects/${id}/tags`,
    headers: json,
    payload: { tagNames },
  })
  expect(res.statusCode, res.body).toBe(200)
}

async function trashProject(id: number): Promise<number> {
  const res = await app.inject({ method: 'DELETE', url: `/api/projects/${id}` })
  expect(res.statusCode, res.body).toBe(200)
  expect(res.json().removed).toBe(id)
  return res.json().trashId as number
}

const countRows = (table: string, projectId: number): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(projectId) as { n: number })
    .n

/**
 * 造一个「上次检查判了 rewritten、并且有待确认告警」的项目：
 * 作用域基线 + repo_state（verdict rewritten）+ 待确认 rewrite_alert。
 */
function seedPendingRewriteAlert(id: number, checkedAt: string, attemptAt?: string): void {
  writeBaseline(
    db,
    id,
    { remote: 'origin', upstreamRef: 'refs/heads/main', sha: BASELINE_SHA },
    checkedAt,
  )
  writeRepoState(
    db,
    id,
    {
      status: 'behind',
      ahead: 0,
      behind: 2,
      outgoing: [],
      incoming: [
        { shortHash: OBSERVED_SHA.slice(0, 7), subject: '改写后的提交', author: 'someone', date: checkedAt },
      ],
      tags: [],
      recommendation: {
        verdict: 'rewritten',
        ahead: 0,
        behind: 2,
        canPull: false,
        reason: '上游历史被改写过（测试夹具）。',
      },
      upstreamSha: OBSERVED_SHA,
      upstreamRemote: 'origin',
      upstreamRef: 'refs/heads/main',
      baseline: { remote: 'origin', upstreamRef: 'refs/heads/main', sha: BASELINE_SHA },
      baselineStillPresent: false,
      error: null,
    },
    checkedAt,
  )
  if (attemptAt) {
    // 之后再失败一次：只动 attempt_at / error，不动上面那条合格结论（与生产一致）
    writeRepoState(
      db,
      id,
      {
        status: 'error',
        ahead: null,
        behind: null,
        outgoing: [],
        incoming: [],
        tags: [],
        recommendation: null,
        upstreamSha: null,
        error: { kind: 'network', message: '连不上远程。检查网络、代理或 DNS' },
      },
      attemptAt,
    )
  }
}

async function waitForTask(taskId: string) {
  for (let i = 0; i < 200; i += 1) {
    const poll = await app.inject({ method: 'GET', url: `/api/updates/${taskId}` })
    const task = poll.json()
    if (task.status !== 'running') return task
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`task ${taskId} did not finish`)
}

describe('移出清单 → 恢复：快照与级联', () => {
  it('删除后关联表清空、快照完整；恢复后标签/记录/标志/派生状态与待确认告警都回来，apply 闸仍拦住', async () => {
    const dir = makeDir('restore-me')
    const id = await addProject('restore-me', {
      dir,
      category: 'tools',
      record: '第一行记录\n第二行记录',
      isOwn: true,
      sortOrder: 42,
    })
    await addTag('重要', '#14506E')
    await addTag('临时', '#abcdef')
    await setProjectTags(id, ['重要', '临时'])
    await patchProject(id, { paused: true })
    const checkedAt = '2026-12-01T00:00:00.000Z'
    const attemptAt = '2026-12-01T00:05:00.000Z'
    seedPendingRewriteAlert(id, checkedAt, attemptAt)

    const before = (await app.inject({ method: 'GET', url: `/api/projects/${id}` })).json().project
    expect(before).toMatchObject({
      name: 'restore-me',
      path: slashed(dir),
      category: 'tools',
      record: '第一行记录\n第二行记录',
      isOwn: true,
      paused: true,
      archived: false,
      sortOrder: 42,
    })
    expect(before.tags.map((t: { name: string }) => t.name).sort()).toEqual(['临时', '重要'].sort())
    expect(before.rewriteAlert).toMatchObject({ verdict: 'rewritten', baselineSha: BASELINE_SHA })
    expect(before.attention).toBe('blocked')

    const trashId = await trashProject(id)

    // 1) 项目不可见；关联表全部清空；磁盘目录不动
    expect((await app.inject({ method: 'GET', url: `/api/projects/${id}` })).statusCode).toBe(404)
    const listAfter = await app.inject({ method: 'GET', url: '/api/projects?includeArchived=1' })
    expect(listAfter.json().projects.some((p: { id: number }) => p.id === id)).toBe(false)
    for (const table of ['project_tags', 'project_flags', 'repo_state', 'upstream_baselines', 'rewrite_alerts']) {
      expect(countRows(table, id), `${table} 不该留孤儿行`).toBe(0)
    }
    expect(fs.existsSync(dir)).toBe(true)

    // 2) 快照真的接住了要恢复的东西
    const snapshot = db.prepare('SELECT * FROM project_trash WHERE id = ?').get(trashId) as Record<
      string,
      unknown
    >
    expect(snapshot).toMatchObject({
      original_id: id,
      name: 'restore-me',
      path: slashed(dir),
      category: 'tools',
      record: '第一行记录\n第二行记录',
      is_own: 1,
      sort_order: 42,
      paused: 1,
      archived: 0,
    })
    expect(JSON.parse(snapshot.tags_json as string)).toEqual(
      expect.arrayContaining([
        { name: '重要', color: '#14506E' },
        { name: '临时', color: '#abcdef' },
      ]),
    )
    const snapState = JSON.parse(snapshot.repo_state_json as string) as Record<string, unknown>
    expect(snapState).toMatchObject({
      project_id: id,
      checked_at: checkedAt,
      status: 'behind',
      verdict: 'rewritten',
      attempt_at: attemptAt,
      attempt_status: 'error',
    })
    expect(JSON.parse(snapState.error as string)).toMatchObject({ kind: 'network' })
    expect(JSON.parse(snapshot.baseline_json as string)).toMatchObject({
      project_id: id,
      remote: 'origin',
      upstream_ref: 'refs/heads/main',
      sha: BASELINE_SHA,
    })
    expect(JSON.parse(snapshot.alert_json as string)).toMatchObject({
      project_id: id,
      verdict: 'rewritten',
      baseline_sha: BASELINE_SHA,
      observed_sha: OBSERVED_SHA,
      acknowledged_at: null,
    })

    // 3) 列表接口列出它（带可用于预览/恢复展示的字段）
    const trashList = (await app.inject({ method: 'GET', url: '/api/trash' })).json().items as {
      id: number
      originalId: number
      name: string
      path: string
      category: string
      record: string
      tags: { name: string; color: string | null }[]
      paused: boolean
      archived: boolean
      addedAt: string
      deletedAt: string
    }[]
    const listed = trashList.find((t) => t.id === trashId)
    expect(listed).toMatchObject({
      originalId: id,
      name: 'restore-me',
      path: slashed(dir),
      category: 'tools',
      record: '第一行记录\n第二行记录',
      paused: true,
      archived: false,
      addedAt: before.addedAt,
    })
    expect(listed?.tags).toEqual(
      expect.arrayContaining([
        { name: '重要', color: '#14506E' },
        { name: '临时', color: '#abcdef' },
      ]),
    )
    expect(typeof listed?.deletedAt).toBe('string')

    // 4) 恢复：原 id 空闲 → 沿用；字段/标签/派生状态/告警全部原样回来
    const restoredRes = await app.inject({ method: 'POST', url: `/api/trash/${trashId}/restore` })
    expect(restoredRes.statusCode, restoredRes.body).toBe(200)
    const restored = restoredRes.json().project
    expect(restored).toMatchObject({
      id,
      name: 'restore-me',
      path: slashed(dir),
      category: 'tools',
      record: '第一行记录\n第二行记录',
      isOwn: true,
      paused: true,
      archived: false,
      sortOrder: 42,
      addedAt: before.addedAt,
      attention: 'blocked',
    })
    expect(restored.tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: '重要', color: '#14506E' }),
        expect.objectContaining({ name: '临时', color: '#abcdef' }),
      ]),
    )
    expect(restored.tags).toHaveLength(2)
    expect(restored.rewriteAlert).toMatchObject({
      remote: 'origin',
      upstreamRef: 'refs/heads/main',
      baselineSha: BASELINE_SHA,
      observedSha: OBSERVED_SHA,
      verdict: 'rewritten',
    })
    expect(restored.latestCheck).toMatchObject({ status: 'behind', checkedAt })
    expect(restored.latestCheck.recommendation.verdict).toBe('rewritten')
    expect(restored.lastAttempt).toMatchObject({ at: attemptAt, status: 'error' })

    // 库里逐项核对（不只是响应好看）
    const state = readRepoState(db, id)
    expect(state).toMatchObject({
      checkedAt,
      status: 'behind',
      verdict: 'rewritten',
      attemptAt,
      attemptStatus: 'error',
    })
    expect(readBaseline(db, id)).toEqual({
      remote: 'origin',
      upstreamRef: 'refs/heads/main',
      sha: BASELINE_SHA,
    })
    expect(readPendingAlert(db, id)).toMatchObject({
      baselineSha: BASELINE_SHA,
      observedSha: OBSERVED_SHA,
      verdict: 'rewritten',
    })
    // 回收站行已消费；磁盘目录仍在
    expect(countTrash(db)).toBe(0)
    expect(fs.existsSync(dir)).toBe(true)

    // 详情与列表重新可读
    expect((await app.inject({ method: 'GET', url: `/api/projects/${id}` })).statusCode).toBe(200)
    const listRestored = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(listRestored.json().projects.some((p: { id: number }) => p.id === id)).toBe(true)

    /*
      5) **关键安全回归**：恢复后待确认告警仍然 pending，`/updates/apply` 的闸继续拦住。
         要的是「告警分支」那句文案（`有待确认的改写告警`）——只靠 repo_state 的 verdict
         也能拦住，所以必须确认拦住的是告警本身。
    */
    const applyStarted = await app.inject({
      method: 'POST',
      url: '/api/updates/apply',
      headers: json,
      payload: { ids: [id] },
    })
    expect(applyStarted.statusCode, applyStarted.body).toBe(202)
    const task = await waitForTask(applyStarted.json().id)
    expect(task.items[0].result.outcome).toBe('skipped')
    expect(task.items[0].result.summary).toContain('待确认的改写告警')
    expect(task.summary.skipped).toBe(1)
    // 闸门不会顺手把告警确认掉
    expect(readPendingAlert(db, id)).not.toBeNull()
  })
})

describe('恢复：暂停/归档与可见性', () => {
  it('归档与暂停原样恢复；归档项目默认仍隐藏、includeArchived=1 可见', async () => {
    const id = await addProject('archived-one', { category: 'backups' })
    await patchProject(id, { paused: true, archived: true })

    const trashId = await trashProject(id)
    // 归档项目本就不在默认列表里；移出后连 includeArchived 也看不到
    const hidden = await app.inject({ method: 'GET', url: '/api/projects?includeArchived=1' })
    expect(hidden.json().projects.some((p: { id: number }) => p.id === id)).toBe(false)

    const res = await app.inject({ method: 'POST', url: `/api/trash/${trashId}/restore` })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().project).toMatchObject({ paused: true, archived: true })

    // flags 行真的写回去了（不是靠默认 false 蒙混）
    expect(
      db.prepare('SELECT paused, archived FROM project_flags WHERE project_id = ?').get(id),
    ).toEqual({ paused: 1, archived: 1 })

    const defaultList = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(defaultList.json().projects.some((p: { id: number }) => p.id === id)).toBe(false)
    const withArchived = await app.inject({ method: 'GET', url: '/api/projects?includeArchived=1' })
    expect(withArchived.json().projects.some((p: { id: number }) => p.id === id)).toBe(true)
    expect((await app.inject({ method: 'GET', url: `/api/projects/${id}` })).statusCode).toBe(200)
  })
})

describe('恢复：id 与路径冲突', () => {
  it('原 id 空闲则沿用；被新项目占用时另分配新 id（不覆盖占位项目）', async () => {
    // 沿用：最后建的那个项目删掉再恢复，原 id 仍然空闲
    const keepId = await addProject('id-reuse')
    const keepTrash = await trashProject(keepId)
    const reused = await app.inject({ method: 'POST', url: `/api/trash/${keepTrash}/restore` })
    expect(reused.statusCode, reused.body).toBe(200)
    expect(reused.json().project.id).toBe(keepId)

    // 占用：B 是最后一个项目（原 id = 当前最大 id）→ 删 B → 新建 C 会拿到 B 的 id
    await addProject('id-a')
    const idB = await addProject('id-b')
    const bTrash = await trashProject(idB)
    const idC = await addProject('id-c')
    expect(idC, '删掉最大 id 后，下一个新项目应当复用这个 id').toBe(idB)

    const res = await app.inject({ method: 'POST', url: `/api/trash/${bTrash}/restore` })
    expect(res.statusCode, res.body).toBe(200)
    const restored = res.json().project
    expect(restored.id).not.toBe(idB)
    expect(restored.id).toBeGreaterThan(idC)
    expect(restored.name).toBe('id-b')

    // 占位的新项目没被覆盖
    const c = (await app.inject({ method: 'GET', url: `/api/projects/${idC}` })).json().project
    expect(c.name).toBe('id-c')
  })

  it('路径已在清单里 → 409「这个路径已经在清单里了」，回收站条目保留', async () => {
    const dir = makeDir('conflict')
    const first = await addProject('conflict-first', { dir })
    const trashId = await trashProject(first)

    // 目录还在磁盘上 → 可以重新加进清单（此时旧项目还躺在回收站里）
    const second = await addProject('conflict-second', { dir })
    // 被删掉的最大 id 会被新项目复用也没关系：对恢复来说它是「另一个项目」。
    const secondProject = (await app.inject({ method: 'GET', url: `/api/projects/${second}` })).json()
      .project
    expect(secondProject).toMatchObject({ name: 'conflict-second', path: slashed(dir) })

    const res = await app.inject({ method: 'POST', url: `/api/trash/${trashId}/restore` })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('conflict')
    expect(res.json().message).toBe('这个路径已经在清单里了')

    // 清单里仍是新加的那个；回收站条目没被删（用户可以彻底删掉它）
    const list = await app.inject({ method: 'GET', url: '/api/projects?includeArchived=1' })
    const paths = list.json().projects.filter((p: { path: string }) => p.path === slashed(dir))
    expect(paths).toHaveLength(1)
    expect(paths[0].name).toBe('conflict-second')
    expect(
      (await app.inject({ method: 'GET', url: '/api/trash' })).json().items.some(
        (t: { id: number }) => t.id === trashId,
      ),
    ).toBe(true)
  })
})

describe('恢复：标签颜色', () => {
  it('缺失的标签按快照颜色重建；已存在的保留当前颜色（不覆盖改过的颜色）', async () => {
    const id = await addProject('tag-colors')
    await addTag('保留色', '#111111')
    await addTag('重建色', '#222222')
    await setProjectTags(id, ['保留色', '重建色'])
    const trashId = await trashProject(id)

    // 项目删掉之后：一个标签被删掉重建（颜色变了），另一个仍在
    const delTag = db.prepare('SELECT id FROM tags WHERE name = ?').get('保留色') as { id: number }
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/tags/${delTag.id}` })).statusCode,
    ).toBe(200)
    await addTag('保留色', '#333333')
    const delTag2 = db.prepare('SELECT id FROM tags WHERE name = ?').get('重建色') as { id: number }
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/tags/${delTag2.id}` })).statusCode,
    ).toBe(200)

    const res = await app.inject({ method: 'POST', url: `/api/trash/${trashId}/restore` })
    expect(res.statusCode, res.body).toBe(200)

    const tags = res.json().project.tags as { name: string; color: string | null }[]
    // 已存在的「保留色」保持现在库里的颜色 #333333，不被快照里的 #111111 覆盖
    expect(tags.find((t) => t.name === '保留色')?.color).toBe('#333333')
    // 缺失的「重建色」按快照里的 #222222 建回来
    expect(tags.find((t) => t.name === '重建色')?.color).toBe('#222222')
  })
})

describe('恢复：已确认告警原样保留', () => {
  it('已确认（acknowledged）的告警行恢复后仍是已确认，不会变回待确认', async () => {
    const id = await addProject('acked-alert')
    const checkedAt = '2026-12-02T00:00:00.000Z'
    writeBaseline(
      db,
      id,
      { remote: 'origin', upstreamRef: 'refs/heads/main', sha: BASELINE_SHA },
      checkedAt,
    )
    recordRewriteAlert(
      db,
      id,
      {
        remote: 'origin',
        upstreamRef: 'refs/heads/main',
        baselineSha: BASELINE_SHA,
        observedSha: OBSERVED_SHA,
        verdict: 'rewritten',
      },
      checkedAt,
    )
    const ackedAt = '2026-12-02T01:00:00.000Z'
    db.prepare(
      `UPDATE rewrite_alerts SET acknowledged_at = ?, acknowledged_sha = ? WHERE project_id = ?`,
    ).run(ackedAt, OBSERVED_SHA, id)

    const trashId = await trashProject(id)
    expect(countRows('rewrite_alerts', id)).toBe(0)

    const res = await app.inject({ method: 'POST', url: `/api/trash/${trashId}/restore` })
    expect(res.statusCode, res.body).toBe(200)

    expect(readPendingAlert(db, id)).toBeNull()
    expect(readAcknowledgedAlert(db, id)).toMatchObject({
      baselineSha: BASELINE_SHA,
      observedSha: OBSERVED_SHA,
      verdict: 'rewritten',
    })
    const raw = db
      .prepare('SELECT acknowledged_at, acknowledged_sha FROM rewrite_alerts WHERE project_id = ?')
      .get(id) as { acknowledged_at: string | null; acknowledged_sha: string | null }
    expect(raw).toEqual({ acknowledged_at: ackedAt, acknowledged_sha: OBSERVED_SHA })
  })
})

describe('彻底删除 / 404 / 列表', () => {
  it('DELETE /api/trash/:id 只删快照（404 第二次），不动项目与磁盘', async () => {
    const dir = makeDir('purge-me')
    const id = await addProject('purge-me', { dir })
    const trashId = await trashProject(id)

    const purge = await app.inject({ method: 'DELETE', url: `/api/trash/${trashId}` })
    expect(purge.statusCode, purge.body).toBe(200)
    expect(purge.json()).toEqual({ removed: trashId })

    // 第二次 404；恢复不存在的条目也 404
    expect((await app.inject({ method: 'DELETE', url: `/api/trash/${trashId}` })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `/api/trash/${trashId}/restore` })).statusCode).toBe(404)
    // 不存在的项目删除 / 不存在的 id
    expect((await app.inject({ method: 'DELETE', url: '/api/projects/999999' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: '/api/trash/999999/restore' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: '/api/trash/999999' })).statusCode).toBe(404)

    // 项目没有被「复活」，磁盘目录仍在
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_trash WHERE id = ?').get(trashId)).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM projects WHERE id = ?').get(id)).toEqual({ n: 0 })
    expect(fs.existsSync(dir)).toBe(true)
  })

  it('GET /api/trash 按删除时间倒序（同一时刻按 id 倒序），countTrash 一致', async () => {
    const a = await addProject('order-a')
    const b = await addProject('order-b')
    const c = await addProject('order-c')
    const movedA = moveProjectToTrash(db, a, '2026-12-03T00:00:01.000Z')
    const movedB = moveProjectToTrash(db, b, '2026-12-03T00:00:02.000Z')
    const movedC = moveProjectToTrash(db, c, '2026-12-03T00:00:03.000Z')
    expect(movedA && movedB && movedC).toBeTruthy()
    const ids = [movedA!.trashId, movedB!.trashId, movedC!.trashId]

    const items = (await app.inject({ method: 'GET', url: '/api/trash' })).json().items as {
      id: number
      deletedAt: string
    }[]
    const ours = items.filter((t) => ids.includes(t.id))
    expect(ours.map((t) => t.id)).toEqual([movedC!.trashId, movedB!.trashId, movedA!.trashId])
    expect(countTrash(db)).toBe(items.length)
    // 传了固定时间 → 列表里的 deletedAt 就是它
    expect(ours.map((t) => t.deletedAt)).toEqual([
      '2026-12-03T00:00:03.000Z',
      '2026-12-03T00:00:02.000Z',
      '2026-12-03T00:00:01.000Z',
    ])
    // 与 repo 层列表同源
    expect(listTrash(db).filter((t) => ids.includes(t.id)).map((t) => t.id)).toEqual(
      ours.map((t) => t.id),
    )
  })
})
