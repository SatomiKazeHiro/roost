import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { readRepoState } from '../src/repos/repo-state.ts'

/**
 * 第 2 批：检查范围（去 isOwn、暂停/归档、候选从 git 实际 remote 来）与批量设置。
 *
 * 验收口径（docs/BUSINESS-REVIEW.md §8 第 2 批 / §10 第 5 条）：
 * - 默认检查所有有 remote 的仓库，自己的项目不再被静默跳过；
 * - 暂停只跳过 auto-fetch 与默认批量检查，手动点名照查；归档默认隐藏、完全不参与批量；
 * - 候选看仓库实际的 remote（库里 remote_url 为空也能被自动检查抓到）；
 * - 分类/标签只能显式批量设置；标签是整体替换；归档可恢复。
 */

const GIT = [
  '-c',
  'user.email=dev@git-nest.test',
  '-c',
  'user.name=test',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'init.defaultBranch=main',
  '-c',
  'core.autocrlf=false',
]
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  })
const write = (dir: string, name: string, content: string) =>
  fs.writeFileSync(path.join(dir, name), content)
const commit = (dir: string, message: string, file = 'file.txt'): string => {
  write(dir, file, `${message}\n`)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', message)
  return git(dir, 'rev-parse', 'HEAD').trim()
}

let db: DB
let app: ReturnType<typeof buildApp>['app']
let root: string

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-scope-')))
  db = openDatabase(':memory:')
  app = buildApp({ db, logger: false }).app
})

afterAll(() => {
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})

/** origin + clone，clone 初始与 origin 同步（origin 没有额外提交）。 */
function makeOriginWithClone(name: string): { origin: string; clone: string } {
  const base = path.join(root, name)
  fs.mkdirSync(base, { recursive: true })
  const origin = path.join(base, 'origin')
  fs.mkdirSync(origin, { recursive: true })
  git(origin, 'init', '-b', 'main')
  write(origin, 'README.md', '# origin\n')
  commit(origin, '初始提交')
  const clone = path.join(base, 'clone')
  git(base, 'clone', origin, 'clone')
  return { origin, clone }
}

async function addProject(
  name: string,
  repoPath: string,
  opts: { isOwn?: boolean; remoteUrl?: string | null; category?: string } = {},
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { 'content-type': 'application/json' },
    payload: {
      name,
      path: repoPath,
      category: opts.category ?? 'tools',
      ...(opts.remoteUrl === undefined ? {} : { remoteUrl: opts.remoteUrl }),
    },
  })
  if (res.statusCode !== 201) console.error('addProject failed', res.statusCode, res.body)
  expect(res.statusCode).toBe(201)
  const id = res.json().project.id as number
  if (opts.isOwn) {
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}`,
      headers: { 'content-type': 'application/json' },
      payload: { isOwn: true },
    })
    expect(patched.statusCode).toBe(200)
  }
  return id
}

async function waitForTask(taskId: string) {
  for (let i = 0; i < 200; i++) {
    const res = await app.inject({ method: 'GET', url: `/api/updates/${taskId}` })
    const task = res.json()
    if (task.status !== 'running') return task
    await new Promise((r) => setTimeout(r, 60))
  }
  throw new Error('任务超时')
}

async function runCheck(payload: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/updates/check',
    headers: { 'content-type': 'application/json' },
    payload,
  })
  return { res, task: res.statusCode === 202 ? await waitForTask(res.json().id) : null }
}

async function runApply(ids: number[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/updates/apply',
    headers: { 'content-type': 'application/json' },
    payload: { ids },
  })
  return { res, task: res.statusCode === 202 ? await waitForTask(res.json().id) : null }
}

async function list(qs = '') {
  const res = await app.inject({ method: 'GET', url: `/api/projects${qs}` })
  return res.json().projects as {
    id: number
    name: string
    category: string
    paused?: boolean
    archived?: boolean
    tags: { name: string }[]
  }[]
}

async function detail(id: number) {
  const res = await app.inject({ method: 'GET', url: `/api/projects/${id}` })
  return res.json().project as {
    id: number
    category: string
    paused?: boolean
    archived?: boolean
    tags: { name: string }[]
  }
}

describe('检查范围：isOwn 不再跳过、暂停/归档按项目生效', () => {
  it('默认检查包含自己的项目；暂停只挡默认批量，显式点名照查；归档不参与批量', async () => {
    const own = makeOriginWithClone('own')
    const paused = makeOriginWithClone('paused')
    const archived = makeOriginWithClone('archived')
    const ownId = await addProject('own', own.clone, { isOwn: true })
    const pausedId = await addProject('paused', paused.clone)
    const archivedId = await addProject('archived', archived.clone)

    const p1 = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${pausedId}`,
      headers: { 'content-type': 'application/json' },
      payload: { paused: true },
    })
    expect(p1.statusCode).toBe(200)
    expect(p1.json().project.paused).toBe(true)
    const p2 = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${archivedId}`,
      headers: { 'content-type': 'application/json' },
      payload: { archived: true },
    })
    expect(p2.statusCode).toBe(200)
    expect(p2.json().project.archived).toBe(true)

    // 三个仓库的 origin 都前进 1 个提交
    commit(own.origin, 'own 新提交')
    commit(paused.origin, 'paused 新提交')
    commit(archived.origin, 'archived 新提交')

    // 默认批量检查：own 在；paused/archived 被跳过并说明原因
    const def = await runCheck({})
    expect(def.res.statusCode).toBe(202)
    expect(def.task.items.map((i: { projectId: number }) => i.projectId)).toEqual([ownId])
    expect(def.res.json().skipped).toEqual([
      'paused（已暂停自动检查，不参与默认批量检查）',
      'archived（已归档，不参与默认批量检查）',
    ])

    // 显式点名 paused：照查（暂停仍可手动同步）；归档即使点名也跳过
    const manual = await runCheck({ ids: [pausedId, archivedId] })
    expect(manual.res.statusCode).toBe(202)
    expect(manual.task.items.map((i: { projectId: number }) => i.projectId)).toEqual([pausedId])
    expect(manual.task.items[0].result.status).toBe('behind')
    expect(manual.res.json().skipped).toEqual(['archived（已归档，不参与批量检查）'])

    // 只点名归档 → 400，说清原因
    const onlyArchived = await runCheck({ ids: [archivedId] })
    expect(onlyArchived.res.statusCode).toBe(400)
    expect(onlyArchived.res.json().message).toContain('已归档')

    // 默认列表隐藏归档；显示归档后能看到，且 paused/archived 标志随行返回
    const hidden = await list()
    expect(hidden.map((p) => p.id)).toEqual([ownId, pausedId])
    const shown = await list('?includeArchived=1')
    expect(shown.map((p) => p.id)).toEqual([ownId, pausedId, archivedId])
    expect(shown.find((p) => p.id === pausedId)?.paused).toBe(true)
    expect(shown.find((p) => p.id === archivedId)?.archived).toBe(true)

    // 暂停的手动更新照常可用；归档不参与批量更新（直接打接口也拒绝）
    const upd = await runApply([pausedId])
    expect(upd.res.statusCode).toBe(202)
    expect(upd.task.items[0].result.outcome).toBe('updated')
    const archivedApply = await runApply([archivedId])
    expect(archivedApply.res.statusCode).toBe(400)
    expect(archivedApply.res.json().message).toContain('已归档')

    // 收尾：把还活着的 own 也归档，避免影响后面 auto-fetch 的候选计数
    await app.inject({
      method: 'PATCH',
      url: `/api/projects/${ownId}`,
      headers: { 'content-type': 'application/json' },
      payload: { archived: true },
    })
  }, 120_000)

  it('auto-fetch：自己的项目照查；暂停/归档不参与；候选看 git 实际 remote（库里 remote_url 为空也能抓到）', async () => {
    const own = makeOriginWithClone('af-own')
    const paused = makeOriginWithClone('af-paused')
    const archived = makeOriginWithClone('af-archived')
    const noDbRemote = makeOriginWithClone('af-noremote-db')
    const ownId = await addProject('af-own', own.clone, { isOwn: true, remoteUrl: null })
    const pausedId = await addProject('af-paused', paused.clone, { remoteUrl: null })
    const archivedId = await addProject('af-archived', archived.clone, { remoteUrl: null })
    // 库里 remote_url 故意留空：候选必须从 git 实际的 origin 读出来
    const noDbRemoteId = await addProject('af-noremote-db', noDbRemote.clone, {
      remoteUrl: null,
    })

    await app.inject({
      method: 'PATCH',
      url: `/api/projects/${pausedId}`,
      headers: { 'content-type': 'application/json' },
      payload: { paused: true },
    })
    await app.inject({
      method: 'PATCH',
      url: `/api/projects/${archivedId}`,
      headers: { 'content-type': 'application/json' },
      payload: { archived: true },
    })
    commit(own.origin, 'own 远程新提交')
    commit(noDbRemote.origin, '无库 remote 的远程新提交')

    const res = await app.inject({ method: 'POST', url: '/api/auto-fetch' })
    expect(res.statusCode).toBe(200)
    const summary = res.json().summary as {
      projects: number
      checked: number
      skipped: number
      failed: number
    }
    // 候选 = own + noDbRemote（paused/archived 不进本轮）
    expect(summary.projects).toBe(2)
    expect(summary.checked).toBe(2)
    expect(summary.failed).toBe(0)

    // 两个候选都真的写了结论（own 虽然是自己的项目；noDbRemote 的 remote 来自 git config）
    for (const id of [ownId, noDbRemoteId]) {
      const state = readRepoState(db, id)
      expect(state?.status).toBe('behind')
    }
    // 暂停/归档没被自动检查
    expect(readRepoState(db, pausedId)).toBeNull()
    expect(readRepoState(db, archivedId)).toBeNull()
  }, 120_000)

  it('没有可检查项目时（全部暂停/归档）返回说得清原因的 400', async () => {
    // 把前面用例留下的项目全部暂停/归档 → 默认批量没有任何候选。
    // （不另起 buildApp：settings/git 的绑定是模块级的，换库后原 app 会指向已关闭的连接。）
    for (const p of await list('?includeArchived=1')) {
      await app.inject({
        method: 'PATCH',
        url: `/api/projects/${p.id}`,
        headers: { 'content-type': 'application/json' },
        payload: { paused: true },
      })
    }
    const res = await app.inject({
      method: 'POST',
      url: '/api/updates/check',
      headers: { 'content-type': 'application/json' },
      payload: {},
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().message).toContain('不参与默认批量检查')
  }, 60_000)
})

describe('清单批量手动设置与导入分类/标签', () => {
  it('batch：分类、标签整体替换、暂停、归档；不存在的 id 如实报 missing；恢复归档/暂停', async () => {
    const a = makeOriginWithClone('batch-a')
    const b = makeOriginWithClone('batch-b')
    const idA = await addProject('batch-a', a.clone)
    const idB = await addProject('batch-b', b.clone)

    // 只改分类：不该动标签/暂停/归档
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/projects/batch',
      headers: { 'content-type': 'application/json' },
      payload: { ids: [idA, idB], category: 'backups' },
    })
    expect(r1.statusCode).toBe(200)
    expect(r1.json()).toEqual({ updated: [idA, idB], missing: [] })
    expect((await detail(idA)).category).toBe('backups')
    expect((await detail(idA)).paused).toBe(false)

    // 标签整体替换 + 暂停 + 归档；缺一个不存在的 id
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/projects/batch',
      headers: { 'content-type': 'application/json' },
      payload: {
        ids: [idA, idB, 999_999],
        tagNames: ['批量A', '批量B'],
        paused: true,
        archived: true,
      },
    })
    expect(r2.statusCode).toBe(200)
    expect(r2.json()).toEqual({ updated: [idA, idB], missing: [999_999] })
    const listed = await list('?includeArchived=1')
    expect(listed.find((p) => p.id === idA)?.tags.map((t) => t.name)).toEqual([
      '批量A',
      '批量B',
    ])
    expect(listed.find((p) => p.id === idA)?.paused).toBe(true)
    expect(listed.find((p) => p.id === idA)?.archived).toBe(true)
    // 默认列表看不到
    expect((await list()).map((p) => p.id)).not.toContain(idA)

    // 第二次只替换标签（整体替换，不是追加）+ 恢复
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/projects/batch',
      headers: { 'content-type': 'application/json' },
      payload: {
        ids: [idA],
        tagNames: ['只剩这个'],
        paused: false,
        archived: false,
      },
    })
    expect(r3.statusCode).toBe(200)
    const after = await detail(idA)
    expect(after.tags.map((t) => t.name)).toEqual(['只剩这个'])
    expect(after.paused).toBe(false)
    expect(after.archived).toBe(false)
    expect((await list()).map((p) => p.id)).toContain(idA)

    // 非法分类 / 空 patch / 空 ids
    const badCat = await app.inject({
      method: 'POST',
      url: '/api/projects/batch',
      headers: { 'content-type': 'application/json' },
      payload: { ids: [idA], category: '不存在的分类' },
    })
    expect(badCat.statusCode).toBe(400)
    const empty = await app.inject({
      method: 'POST',
      url: '/api/projects/batch',
      headers: { 'content-type': 'application/json' },
      payload: { ids: [idA] },
    })
    expect(empty.statusCode).toBe(422)
    const noIds = await app.inject({
      method: 'POST',
      url: '/api/projects/batch',
      headers: { 'content-type': 'application/json' },
      payload: { ids: [], archived: true },
    })
    expect(noIds.statusCode).toBe(422)
  }, 60_000)

  it('import：显式分类 + 标签一次入库；非法分类拒绝', async () => {
    const repo = makeOriginWithClone('import-tags')
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/import',
      headers: { 'content-type': 'application/json' },
      payload: {
        paths: [repo.clone],
        category: 'tools',
        tagNames: ['导入A', '导入B'],
      },
    })
    expect(res.statusCode).toBe(200)
    const created = res.json().created as { id: number; name: string }[]
    expect(created).toHaveLength(1)
    const project = await detail(created[0]!.id)
    expect(project.category).toBe('tools')
    expect(project.tags.map((t) => t.name)).toEqual(['导入A', '导入B'])

    // 已导入过的目录再导入会跳过；非法分类在写库前就拒绝
    const other = makeOriginWithClone('import-badcat')
    const bad = await app.inject({
      method: 'POST',
      url: '/api/projects/import',
      headers: { 'content-type': 'application/json' },
      payload: { paths: [other.clone], category: '不存在的分类' },
    })
    expect(bad.statusCode).toBe(400)
    expect((await list()).some((p) => p.name === 'import-badcat')).toBe(false)
  }, 60_000)
})
