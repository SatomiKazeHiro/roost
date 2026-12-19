import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MAX_BATCH_IDS } from '@git-nest/core'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'

// 每个用例都要 init/clone 真实仓库，Windows 上单条 git 命令就要几百毫秒
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let db: DB
let app: ReturnType<typeof buildApp>['app']
let root: string

/** 项目 id → 仓库目录 */
const dirs = new Map<number, string>()

const GIT = [
  '-c',
  'user.email=dev@git-nest.test',
  '-c',
  'user.name=test',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'init.defaultBranch=main',
]
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' })
const json = { 'content-type': 'application/json' }

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-updates-')))
  db = openDatabase(':memory:')
  app = buildApp({ db, logger: false }).app
})

afterAll(() => {
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})

function commitIn(dir: string, message: string, file = 'f.txt') {
  fs.writeFileSync(path.join(dir, file), `${message}\n`)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', message)
}

async function addProject(name: string, dir: string, category = 'tools', isOwn = false) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: json,
    payload: { name, path: dir, category, isOwn },
  })
  expect(res.statusCode).toBe(201)
  const id = res.json().project.id as number
  dirs.set(id, dir)
  return id
}

/** 后台任务要等它跑完：轮询任务快照。 */
async function waitForTask(taskId: string) {
  // 整机满载跑全量时，本文件里一次 apply 可能被 git 进程排队拖过 10s；给到 30s，
  // 免得一个真实通过的任务被轮询上限误判成超时（2026-12-19 全量跑时踩到过）。
  for (let i = 0; i < 600; i++) {
    const res = await app.inject({ method: 'GET', url: `/api/updates/${taskId}` })
    if (res.statusCode !== 200) throw new Error(`任务查不到：${taskId}`)
    const task = res.json()
    if (task.status !== 'running') return task
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('任务超时')
}

async function startCheck(ids?: number[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/updates/check',
    headers: json,
    payload: ids ? { ids } : {},
  })
  return res
}

function makeOriginWithClone(name: string, remoteCommits: number) {
  const origin = path.join(root, name)
  fs.mkdirSync(origin, { recursive: true })
  git(origin, 'init', '-b', 'main')
  commitIn(origin, '初始提交')
  for (let i = 0; i < remoteCommits; i++) commitIn(origin, `远程提交 ${i + 1}`)

  const clone = path.join(root, `${name}-clone`)
  git(root, 'clone', origin, `${name}-clone`)
  return { origin, clone }
}

describe('POST /api/updates/check', () => {
  it('发现落后并给出要拉进来的提交列表', async () => {
    const { origin, clone } = makeOriginWithClone('behind', 0)
    const id = await addProject('behind', clone)
    commitIn(origin, '远程新提交')

    const started = await startCheck([id])
    expect(started.statusCode).toBe(202)
    const task = await waitForTask(started.json().id)

    expect(task.status).toBe('done')
    const item = task.items[0]
    expect(item.state).toBe('done')
    expect(item.result.status).toBe('behind')
    expect(item.result.behind).toBe(1)
    expect(item.result.incoming[0].subject).toBe('远程新提交')
    expect(task.summary.behind).toBe(1)
  })

  it('结果写进 repo_state（当前状态）', async () => {
    const { origin, clone } = makeOriginWithClone('history', 0)
    const id = await addProject('history', clone)
    commitIn(origin, '远程提交')
    await waitForTask((await startCheck([id])).json().id)

    /*
      检查结果只落一处：`repo_state`（一个仓库一行，当前值）。
      以前还另写一张只写不读的检查流水表，第 3 批已删除——这里断言
      「界面上真会读的东西」都在这张表里：状态/差异/判决/可拉/上游 SHA/要拉进来的
      提交，以及「列表页要看到的最后检查时间」。
    */
    const row = db
      .prepare(
        `SELECT checked_at, status, ahead, behind, verdict, can_pull, upstream_sha, incoming
         FROM repo_state WHERE project_id = ?`,
      )
      .get(id) as {
      checked_at: string
      status: string
      ahead: number
      behind: number
      verdict: string | null
      can_pull: number
      upstream_sha: string | null
      incoming: string
    }
    expect(row.status).toBe('behind')
    expect(row.behind).toBe(1)
    expect(row.verdict).toBe('safe')
    expect(row.can_pull).toBe(1)
    expect(row.upstream_sha).toMatch(/^[0-9a-f]{40}$/)
    expect(JSON.parse(row.incoming)).toEqual([
      expect.objectContaining({ subject: '远程提交' }),
    ])

    // 列表页要能看到「最后检查时间」
    const list = await app.inject({ method: 'GET', url: '/api/projects' })
    const project = list.json().projects.find((p: { id: number }) => p.id === id)
    expect(project.latestCheck.status).toBe('behind')
    expect(project.latestCheck.checkedAt).toBe(row.checked_at)
    expect(project.latestCheck.incoming[0]).toMatchObject({ subject: '远程提交' })
  })

  it('已是最新 → up_to_date', async () => {
    const { clone } = makeOriginWithClone('uptodate', 0)
    const id = await addProject('uptodate', clone)
    const task = await waitForTask((await startCheck([id])).json().id)
    expect(task.items[0].result.status).toBe('up_to_date')
    expect(task.summary.upToDate).toBe(1)
  })

  it('不联网的仓库（没有 origin）→ no_remote，不算失败', async () => {
    const dir = path.join(root, 'no-origin')
    fs.mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-b', 'main')
    commitIn(dir, '本地提交')
    const id = await addProject('no-origin', dir)

    const task = await waitForTask((await startCheck([id])).json().id)
    expect(task.items[0].result.status).toBe('no_remote')
    expect(task.items[0].state).toBe('done')
  })

  it('自己写的项目也照常参与检查（is_own 不再是跳过依据）', async () => {
    const { origin, clone } = makeOriginWithClone('own', 0)
    const id = await addProject('my-own', clone, 'tools', true)
    commitIn(origin, '远程提交')

    const ok = await startCheck([id])
    expect(ok.statusCode).toBe(202)
    const task = await waitForTask(ok.json().id)
    expect(task.items[0].result.status).toBe('behind')
  })

  it('混合勾选时自己的与别人的都查，一个不跳过', async () => {
    const mine = makeOriginWithClone('mixed-mine', 0)
    const theirs = makeOriginWithClone('mixed-theirs', 0)
    const mineId = await addProject('mine', mine.clone, 'tools', true)
    const theirsId = await addProject('theirs', theirs.clone)
    commitIn(mine.origin, '远程提交')
    commitIn(theirs.origin, '远程提交')

    const res = await startCheck([mineId, theirsId])
    const task = await waitForTask(res.json().id)

    expect(task.items).toHaveLength(2)
    expect(task.items.map((i: { projectId: number }) => i.projectId)).toEqual([
      mineId,
      theirsId,
    ])
    expect(res.json().skipped).toEqual([])
  })

  it('不是仓库的目录 → not_a_repo，不影响其他仓库', async () => {
    const good = makeOriginWithClone('mixed-good', 0)
    commitIn(good.origin, '远程提交')
    const goodId = await addProject('good', good.clone)
    // 目录存在但不是仓库
    const plainDir = path.join(root, 'plain-dir')
    fs.mkdirSync(plainDir, { recursive: true })
    const plainId = await addProject('plain2', plainDir)

    const task = await waitForTask((await startCheck([goodId, plainId])).json().id)
    expect(task.status).toBe('done')
    expect(task.items).toHaveLength(2)
    const results = task.items.map((i: { result: { status: string } }) => i.result.status)
    expect(results).toContain('not_a_repo')
    expect(results).toContain('behind')
  })

  /*
    **检查失败要进 summary.failed，不能算成 skipped。**

    以前 `failed` 只数 `task.items` 里抛异常的项；而 `syncRepo` 正常返回、
    `report.error` 非空的仓库（断网 / 认证过期 / 超时…）状态是 `done`，于是
    被 `!COUNTED` 一把算进 skipped —— 汇总里「跳过」看着像常态，失败数为 0。
    这条用例同时钉住「失败不重复计入 skipped」与「正常仓库仍按自己的桶计数」。
  */
  it('正常返回但带 report.error 的仓库算 failed，不计 skipped', async () => {
    const good = makeOriginWithClone('check-fail-good', 0)
    commitIn(good.origin, '远程提交')
    const goodId = await addProject('check-fail-good', good.clone)

    const broken = path.join(root, 'check-fail-offline')
    fs.mkdirSync(broken, { recursive: true })
    git(broken, 'init', '-b', 'main')
    commitIn(broken, '本地提交')
    git(broken, 'remote', 'add', 'origin', 'https://no-such-host.invalid/x.git')
    const brokenId = await addProject('check-fail-offline', broken)

    const task = await waitForTask((await startCheck([goodId, brokenId])).json().id)
    expect(task.status).toBe('done')

    interface Item {
      projectId: number
      state: string
      result?: { status: string; error: { kind: string } | null }
    }
    const byId = new Map<number, Item>((task.items as Item[]).map((i) => [i.projectId, i]))
    const goodItem = byId.get(goodId)!
    const brokenItem = byId.get(brokenId)!
    // 正常返回的失败项：任务项状态是 done，但 result 里带着错误归因
    expect(brokenItem.state).toBe('done')
    expect(brokenItem.result?.status).toBe('error')
    expect(brokenItem.result?.error?.kind).toBe('network')
    expect(goodItem.result?.status).toBe('behind')

    expect(task.summary).toMatchObject({
      behind: 1,
      upToDate: 0,
      ahead: 0,
      diverged: 0,
      failed: 1,
      skipped: 0,
    })

    // 失败归因落进 lastAttempt（清单「上次检查」格与详情卡都读它），
    // 而这次失败**不算**一次成功的远程检查（latestCheck 仍为 null）
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as {
      projects: {
        id: number
        latestCheck: unknown
        lastAttempt: { status: string; error: { kind: string; message: string } | null } | null
      }[]
    }
    const project = list.projects.find((p) => p.id === brokenId)!
    expect(project.latestCheck).toBeNull()
    expect(project.lastAttempt?.status).toBe('error')
    expect(project.lastAttempt?.error?.kind).toBe('network')
    expect(project.lastAttempt?.error?.message).toBeTruthy()
  })

  /*
    「不给 ids 就检查全部非自己写的项目」**已经搬到 `updates-batch-all.test.ts`**。

    它要的是「库里只有它自己那两个项目」，而这一个文件里的库是**共用**的（前面用例
    攒下的项目全在里面）；在这一个文件里临时另建一个 app 走不通——`buildApp()` 有
    全局副作用：它调用 `lib/git.ts` 的 `bindSettings(db)`，把 git 层读设置的那份引用
    重绑到新库上，新库一关，本文件后面所有走 git 的用例（`addProject` → `getRemoteUrl`）
    就全 500 了。上一版正是这么把 6 条 apply 用例弄红的。
    搬成独立文件之后每个文件有自己的模块注册表，互不影响。
  */


  it('id 超过上限直接拒绝', async () => {
    // 上限集中在 core 的 limits.ts（前端读同一个常量，超了会提前拦下并说清原因）。
    // 这条用例从「超过 200 就拒」改成「超过 MAX_BATCH_IDS 就拒」，
    // 免得以后调上限时它变成一个**假绿**（201 个现在是被接受的）。
    const res = await app.inject({
      method: 'POST',
      url: '/api/updates/check',
      headers: json,
      payload: { ids: Array.from({ length: MAX_BATCH_IDS + 1 }, (_, i) => i + 1) },
    })
    expect(res.statusCode).toBe(422)
  })
})

describe('POST /api/updates/apply', () => {
  it('勾选后 ff-only 更新，并汇总结果', async () => {
    const { origin, clone } = makeOriginWithClone('apply', 0)
    const id = await addProject('apply-target', clone)
    commitIn(origin, '远程提交 1')
    commitIn(origin, '远程提交 2')

    // 先检查，让用户看到要拉什么
    await waitForTask((await startCheck([id])).json().id)

    const started = await app.inject({
      method: 'POST',
      url: '/api/updates/apply',
      headers: json,
      payload: { ids: [id] },
    })
    expect(started.statusCode).toBe(202)
    const task = await waitForTask(started.json().id)

    expect(task.items[0].result.outcome).toBe('updated')
    expect(task.items[0].result.newCommits).toBe(2)
    expect(task.summary).toMatchObject({ updated: 1, commits: 2, failed: 0, skipped: 0 })
    // 真的快进了：HEAD == origin/main，没有 merge commit
    expect(git(clone, 'rev-parse', 'HEAD').trim()).toBe(
      git(clone, 'rev-parse', 'origin/main').trim(),
    )
    expect(git(clone, 'rev-list', '--count', '--merges', 'HEAD').trim()).toBe('0')
  })

  it('上次检查判了「别拉」→ 服务端直接拒绝执行，连 pull 都不发', async () => {
    // 这道闸拦的是两种表象为 `behind` 的情况：作者 force push 改写了历史、
    // 或作者删库重建。前端已经把这类仓库的勾选框禁掉了，但那是建议——
    // 直接打这个接口绕得过去，所以服务端必须自己也拦一道。
    const { origin, clone } = makeOriginWithClone('apply-refused', 0)
    const id = await addProject('apply-refused', clone)
    commitIn(origin, '远程提交')

    // 造一条「上次同步」的结论：状态是 behind，判决是 rewritten。
    // 它现在住在 `repo_state`（一个仓库一行），而不是检查流水里。
    const seededAt = new Date(Date.now() - 60_000).toISOString()
    db.prepare(
      `INSERT INTO repo_state (project_id, checked_at, status, ahead, behind, verdict, can_pull,
                               upstream_sha, incoming, attempt_at, attempt_status, error)
       VALUES (?, ?, 'behind', 0, 1, 'rewritten', 0, NULL, '[]', ?, 'behind', NULL)`,
    ).run(id, seededAt, seededAt)
    const before = git(clone, 'rev-parse', 'HEAD').trim()

    const task = await waitForTask(
      (
        await app.inject({
          method: 'POST',
          url: '/api/updates/apply',
          headers: json,
          payload: { ids: [id] },
        })
      ).json().id,
    )

    const result = task.items[0].result
    expect(result.outcome).toBe('skipped')
    expect(result.reason).toContain('别拉')
    expect(result.reason).toContain('改写过')
    expect(task.summary).toMatchObject({ skipped: 1, updated: 0, commits: 0 })
    // 真的没动：HEAD 原地不动，那个远程提交没进来
    expect(git(clone, 'rev-parse', 'HEAD').trim()).toBe(before)
    expect(git(clone, 'log', '-1', '--pretty=%s').trim()).not.toBe('远程提交')
    // 「上次检查」的时间也不该被这次拒绝覆盖（这一步没读到任何新事实）
    const state = db
      .prepare('SELECT status, checked_at FROM repo_state WHERE project_id = ?')
      .get(id) as { status: string; checked_at: string }
    expect(state.status).toBe('behind')
    expect(state.checked_at).toBe(seededAt)
  })

  it('已是最新 → already_up_to_date', async () => {
    const { clone } = makeOriginWithClone('apply-fresh', 0)
    const id = await addProject('apply-fresh', clone)
    const task = await waitForTask(
      (
        await app.inject({
          method: 'POST',
          url: '/api/updates/apply',
          headers: json,
          payload: { ids: [id] },
        })
      ).json().id,
    )
    expect(task.items[0].result.outcome).toBe('already_up_to_date')
    expect(task.summary.upToDate).toBe(1)
  })

  it('工作区脏 → 跳过并说清原因，不硬来', async () => {
    const { origin, clone } = makeOriginWithClone('apply-dirty', 0)
    const id = await addProject('apply-dirty', clone)
    commitIn(origin, '远程提交')

    // 先做一次成功检查，让库里有一条「可更新」的结论（后面要证明跳过不会改写它）
    await waitForTask((await startCheck([id])).json().id)
    const seeded = db
      .prepare(
        `SELECT checked_at, status, ahead, behind, verdict, can_pull, attempt_at, attempt_status, error
         FROM repo_state WHERE project_id = ?`,
      )
      .get(id) as Record<string, unknown>
    expect(seeded).toMatchObject({
      status: 'behind',
      behind: 1,
      verdict: 'safe',
      can_pull: 1,
      attempt_status: 'behind',
      error: null,
    })

    // 弄脏工作区（改一个已跟踪文件）；此时 pull 的 preflight 会跳过它
    fs.writeFileSync(path.join(clone, 'f.txt'), '还没提交\n')

    const task = await waitForTask(
      (
        await app.inject({
          method: 'POST',
          url: '/api/updates/apply',
          headers: json,
          payload: { ids: [id] },
        })
      ).json().id,
    )
    expect(task.items[0].result.outcome).toBe('skipped')
    expect(task.items[0].result.status).toBe('dirty')
    expect(task.items[0].result.reason).toContain('已跟踪文件被改过')
    // **跳过不是更新**：汇总里不得出现 updated / commits，也不能算失败
    expect(task.summary).toMatchObject({
      updated: 0,
      upToDate: 0,
      skipped: 1,
      failed: 0,
      commits: 0,
    })

    // 库里的「上次检查」与结论原样保留（这一步没联网、没得出新结论），
    // 列表也不会因为一次跳过就变成「已同步 / 已更新」。
    const after = db
      .prepare(
        `SELECT checked_at, status, ahead, behind, verdict, can_pull, attempt_at, attempt_status, error
         FROM repo_state WHERE project_id = ?`,
      )
      .get(id) as Record<string, unknown>
    expect(after).toEqual(seeded)
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as {
      projects: { id: number; attention: string }[]
    }
    expect(list.projects.find((p) => p.id === id)?.attention).toBe('ready')
  })

  /*
    **本地已 fetch 落后 1、随后远端不可达 → failed + network。**

    旧实现里 `pull` 失败后先跑 `explainBlocked`，看到 behind > 0 && ahead = 0
    就返回 `skipped / diverged`（「本地有提交会挡路」）。于是断网更新被记成跳过：
    summary.failed = 0、repo_state 不落错误，用户看到的是「已跳过」。
    现在必须落 failed，并把这失败写进 `repo_state` 的 attempt（不覆盖上次好结论）。
  */
  it('本地已 fetch 落后 1、随后远端不可达 → failed + network，并落错误', async () => {
    const { origin, clone } = makeOriginWithClone('apply-offline', 0)
    const id = await addProject('apply-offline', clone)
    commitIn(origin, '远程提交')

    // 先成功检查一次：repo_state 记为「落后 1、可更新」，并留下 checked_at 基线
    await waitForTask((await startCheck([id])).json().id)
    const seededAt = new Date(Date.now() - 60_000).toISOString()
    // 把 checked_at 与 attempt_at 都挪到过去：好断言「失败没有刷新检查结论的时间」
    db.prepare(
      'UPDATE repo_state SET checked_at = ?, attempt_at = ? WHERE project_id = ?',
    ).run(seededAt, seededAt, id)
    const before = db
      .prepare(
        `SELECT checked_at, status, ahead, behind, verdict, can_pull, attempt_at, attempt_status, error
         FROM repo_state WHERE project_id = ?`,
      )
      .get(id) as Record<string, unknown>
    expect(before).toMatchObject({ status: 'behind', behind: 1, verdict: 'safe', can_pull: 1 })

    // 随后远端不可达（本地 refs 仍显示落后 1）
    git(clone, 'remote', 'set-url', 'origin', 'https://no-such-host.invalid/x.git')
    const headBefore = git(clone, 'rev-parse', 'HEAD').trim()

    const task = await waitForTask(
      (
        await app.inject({
          method: 'POST',
          url: '/api/updates/apply',
          headers: json,
          payload: { ids: [id] },
        })
      ).json().id,
    )

    const result = task.items[0].result
    expect(result.outcome).toBe('failed')
    expect(result.outcome).not.toBe('skipped')
    expect(result.status).toBe('error')
    expect(result.error.kind).toBe('network')
    expect(result.reason).toBeNull()
    expect(task.summary).toMatchObject({
      updated: 0,
      upToDate: 0,
      skipped: 0,
      failed: 1,
      commits: 0,
    })
    // 工作区没被动过
    expect(git(clone, 'rev-parse', 'HEAD').trim()).toBe(headBefore)

    // 失败落账在 attempt 上；上次成功检查的结论与时间一个字都不动
    const after = db
      .prepare(
        `SELECT checked_at, status, ahead, behind, verdict, can_pull, attempt_at, attempt_status, error
         FROM repo_state WHERE project_id = ?`,
      )
      .get(id) as {
      checked_at: string
      status: string
      ahead: number
      behind: number
      verdict: string
      can_pull: number
      attempt_at: string
      attempt_status: string
      error: string | null
    }
    expect(after.checked_at).toBe(seededAt)
    expect(after).toMatchObject({
      status: 'behind',
      ahead: 0,
      behind: 1,
      verdict: 'safe',
      can_pull: 1,
      attempt_status: 'error',
    })
    expect(after.attempt_at > seededAt).toBe(true)
    expect(JSON.parse(after.error ?? '{}')).toMatchObject({ kind: 'network' })

    // 列表接口：lastAttempt 带着这次失败归因，latestCheck 仍是更早那次成功
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as {
      projects: {
        id: number
        latestCheck: { checkedAt: string; status: string } | null
        lastAttempt: { status: string; error: { kind: string; message: string } | null } | null
      }[]
    }
    const project = list.projects.find((p) => p.id === id)!
    expect(project.latestCheck).toMatchObject({ checkedAt: seededAt, status: 'behind' })
    expect(project.lastAttempt?.status).toBe('error')
    expect(project.lastAttempt?.error?.kind).toBe('network')
    expect(project.lastAttempt?.error?.message).toBeTruthy()
  })

  it('已分叉 → 跳过，绝不产生 merge commit', async () => {
    const { origin, clone } = makeOriginWithClone('apply-diverge', 0)
    const id = await addProject('apply-diverge', clone)
    commitIn(clone, '本地提交')
    commitIn(origin, '远程提交')

    const task = await waitForTask(
      (
        await app.inject({
          method: 'POST',
          url: '/api/updates/apply',
          headers: json,
          payload: { ids: [id] },
        })
      ).json().id,
    )
    expect(task.items[0].result.status).toBe('diverged')
    expect(task.summary.skipped).toBe(1)
  })

  /*
    一次**跳过**的 pull 不该改动检查状态。

    它曾经会改：`PullResult.status` 是**闸门原因**，而 `'diverged'` / `'ahead'` 同时属于
    `REMOTE_CHECK_STATUSES`，于是这次跳过被当成「最近一次合格检查」写进去——ahead/behind
    与判决一起被写成 null，清单上「上次检查 = 刚刚」却显示「待检查」。

    现在状态只有 `repo_state` 一张表，跳过既不动结论、也不动 `checked_at` / `attempt_at`。
    用「已分叉」这个场景，因为它的 status 正好落在那个集合里；dirty 落不进去，
    用它测不出这个洞。
  */
  it('跳过时不改 repo_state（skip 的 status 不是远程结论）', async () => {
    const { origin, clone } = makeOriginWithClone('apply-skip-nowrite', 0)
    const id = await addProject('apply-skip-nowrite', clone)
    commitIn(clone, '本地提交')
    commitIn(origin, '远程提交')

    // 先放一条**合格**的结论（behind + 可拉）：界面新鲜度与行动分类都读它
    const seededAt = new Date(Date.now() - 60_000).toISOString()
    db.prepare(
      `INSERT INTO repo_state (project_id, checked_at, status, ahead, behind, verdict, can_pull,
                               upstream_sha, incoming, attempt_at, attempt_status, error)
       VALUES (?, ?, 'behind', 0, 1, 'safe', 1, NULL, '[]', ?, 'behind', NULL)`,
    ).run(id, seededAt, seededAt)
    const latest = () =>
      db
        .prepare(
          `SELECT checked_at, status, ahead, behind, verdict, can_pull, attempt_at
           FROM repo_state WHERE project_id = ?`,
        )
        .get(id)
    const before = latest()

    const task = await waitForTask(
      (
        await app.inject({
          method: 'POST',
          url: '/api/updates/apply',
          headers: json,
          payload: { ids: [id] },
        })
      ).json().id,
    )
    expect(task.items[0].result.outcome).toBe('skipped')
    expect(task.items[0].result.status).toBe('diverged')

    // 没有新增行：那条合格检查原样还在（id / 时间 / 数字 / 判决都没被动过）
    expect(latest()).toEqual(before)

    // 而且**界面上的结论也没被改写**：仍然是「可更新」，不是「待检查」。
    const list = (
      await app.inject({ method: 'GET', url: '/api/projects' })
    ).json() as { projects: { id: number; attention: string }[] }
    expect(list.projects.find((p) => p.id === id)?.attention).toBe('ready')
  })

  it('一部分失败不影响其他仓库', async () => {
    const good = makeOriginWithClone('apply-good', 0)
    const goodId = await addProject('apply-good', good.clone)
    commitIn(good.origin, '远程提交')

    const broken = path.join(root, 'apply-broken')
    fs.mkdirSync(broken, { recursive: true })
    git(broken, 'init', '-b', 'main')
    commitIn(broken, '本地提交')
    git(broken, 'remote', 'add', 'origin', 'https://no-such-host.invalid/x.git')
    const brokenId = await addProject('apply-broken', broken)

    const task = await waitForTask(
      (
        await app.inject({
          method: 'POST',
          url: '/api/updates/apply',
          headers: json,
          payload: { ids: [goodId, brokenId] },
        })
      ).json().id,
    )

    interface Item {
      projectId: number
      result?: { outcome: string }
    }
    const byId = new Map<number, Item>(
      (task.items as Item[]).map((i) => [i.projectId, i]),
    )
    expect(byId.get(goodId)?.result?.outcome).toBe('updated')
    expect(byId.get(brokenId)?.result?.outcome).toBe('failed')
    expect(task.summary).toMatchObject({ updated: 1, failed: 1 })
  })

  it('ids 为空 → 422', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/updates/apply',
      headers: json,
      payload: { ids: [] },
    })
    expect(res.statusCode).toBe(422)
  })
})

describe('任务与设置', () => {
  it('不存在的任务返回 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/updates/does-not-exist' })
    expect(res.statusCode).toBe(404)
  })

  it('设置能读能改', async () => {
    const before = await app.inject({ method: 'GET', url: '/api/settings' })
    expect(before.json().settings).toMatchObject({ concurrency: 4 })

    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { concurrency: 8, gitTimeoutMs: 30_000 },
    })
    expect(patched.json().settings).toMatchObject({ concurrency: 8, gitTimeoutMs: 30_000 })

    const bad = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { concurrency: 999 },
    })
    expect(bad.statusCode).toBe(422)

    await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { concurrency: 4, gitTimeoutMs: 120_000 },
    })
  })
})
