import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { readBaseline, readPendingAlert } from '../src/repos/repo-state.ts'

/**
 * P0 第 1 批：rewritten / unrelated 告警的持久化、更新闸与「我已确认，继续」。
 *
 * 验收口径（docs/BUSINESS-REVIEW.md §10 第 4 条 / §11 第 1 条）：
 * - 告警只由用户确认解除：下一轮检查、auto-fetch、切分支都不清；
 * - 确认前服务端更新闸一直关闭（直接 POST apply 也不动工作区）；
 * - 确认后基线推进到当时上游、更新可执行；再次改写需要重新确认；
 * - 切分支不误报；fork 上游按 `@{u}` 的 remote 抓取；
 * - `unrelated` 确认后告警清掉，之后同一状态延续不会再弹（也不能 ff，仍不推荐）。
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
const commit = (dir: string, message: string, file = 'file.txt'): string => {
  fs.writeFileSync(path.join(dir, file), `${message}\n`)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', message)
  return git(dir, 'rev-parse', 'HEAD').trim()
}

let db: DB
let app: ReturnType<typeof buildApp>['app']
let root: string

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-rewrite-alert-')))
  db = openDatabase(':memory:')
  app = buildApp({ db, logger: false }).app
})

afterAll(() => {
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})

async function addProject(name: string, repoPath: string): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { 'content-type': 'application/json' },
    payload: { name, path: repoPath, category: 'tools' },
  })
  expect(res.statusCode).toBe(201)
  return res.json().project.id as number
}

interface Fork {
  upstream: string
  fork: string
  clone: string
  first: string
  id: number
}

/** upstream 主仓 + fork（origin）+ clone；clone 的 main 跟踪 upstream/main。 */
async function makeForkProject(name: string): Promise<Fork> {
  const base = path.join(root, name)
  fs.mkdirSync(base, { recursive: true })
  const upstream = path.join(base, 'upstream')
  fs.mkdirSync(upstream, { recursive: true })
  git(upstream, 'init', '-b', 'main')
  fs.writeFileSync(path.join(upstream, 'README.md'), '# upstream\n')
  const first = commit(upstream, '初始提交')

  const fork = path.join(base, 'fork.git')
  git(base, 'clone', '--bare', upstream, fork)

  const clone = path.join(base, 'clone')
  git(base, 'clone', fork, clone)
  git(clone, 'remote', 'add', 'upstream', upstream)
  git(clone, 'fetch', 'upstream')
  git(clone, 'branch', '--set-upstream-to=upstream/main', 'main')

  const id = await addProject(name, clone)
  return { upstream, fork, clone, first, id }
}

function forcePushRewrite(upstream: string, base: string, label: string): string {
  git(upstream, 'reset', '--hard', base)
  return commit(upstream, label, 'rewritten.txt')
}

async function waitForTask(taskId: string) {
  for (let i = 0; i < 200; i++) {
    const poll = await app.inject({ method: 'GET', url: `/api/updates/${taskId}` })
    const task = poll.json()
    if (task.status !== 'running') return task
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error(`task ${taskId} did not finish`)
}

async function runCheck(id: number) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/updates/check',
    headers: { 'content-type': 'application/json' },
    payload: { ids: [id] },
  })
  expect(res.statusCode).toBe(202)
  return waitForTask(res.json().id as string)
}

async function runApply(id: number) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/updates/apply',
    headers: { 'content-type': 'application/json' },
    payload: { ids: [id] },
  })
  expect(res.statusCode).toBe(202)
  return waitForTask(res.json().id as string)
}

async function project(id: number) {
  const res = await app.inject({ method: 'GET', url: `/api/projects/${id}` })
  expect(res.statusCode).toBe(200)
  return res.json().project
}

async function confirmRewrite(id: number) {
  const res = await app.inject({ method: 'POST', url: `/api/projects/${id}/confirm-rewrite` })
  expect(res.statusCode).toBe(200)
  return res.json()
}

const headOf = (dir: string) => git(dir, 'rev-parse', 'HEAD').trim()
const upstreamMainOf = (dir: string) => git(dir, 'rev-parse', 'refs/heads/main').trim()

describe('fork 上游的 rewritten 告警：持久化、闸门、确认与再次确认', () => {
  it('告警跨检查/auto-fetch 保留；确认前 apply 被拒；确认后放行；再次改写重新告警', async () => {
    const f = await makeForkProject('fork-main')
    commit(f.upstream, '上游 C1')
    const c1 = upstreamMainOf(f.upstream)

    // 首次检查：抓 upstream（不是 fork），基线推进到 C1
    const first = await runCheck(f.id)
    expect(first.items[0].result.recommendation.verdict).toBe('safe')
    expect(readBaseline(db, f.id)).toMatchObject({
      remote: 'upstream',
      upstreamRef: 'refs/heads/main',
      sha: c1,
    })
    expect(readPendingAlert(db, f.id)).toBeNull()
    expect((await project(f.id)).attention).toBe('ready')

    // 作者 force push：C1 被 C1' 取代
    const c1p = forcePushRewrite(f.upstream, f.first, '改写后的 C1')

    const second = await runCheck(f.id)
    expect(second.items[0].result.recommendation.verdict).toBe('rewritten')
    const alert = readPendingAlert(db, f.id)
    expect(alert).toMatchObject({
      remote: 'upstream',
      upstreamRef: 'refs/heads/main',
      baselineSha: c1,
      observedSha: c1p,
      verdict: 'rewritten',
    })
    // 基线不推进
    expect(readBaseline(db, f.id)?.sha).toBe(c1)

    const afterAlert = await project(f.id)
    expect(afterAlert.attention).toBe('blocked')
    expect(afterAlert.rewriteAlert).toMatchObject({
      verdict: 'rewritten',
      baselineSha: c1,
      observedSha: c1p,
    })
    // 清单接口也带同一份告警与 blocked（列表药丸与详情不能各说各的）
    const list = await app.inject({ method: 'GET', url: '/api/projects?q=fork-main' })
    const listed = (list.json().projects as { id: number; attention: string; rewriteAlert: unknown }[]).find(
      (p) => p.id === f.id,
    )
    expect(listed?.attention).toBe('blocked')
    expect(listed?.rewriteAlert).toMatchObject({ verdict: 'rewritten', observedSha: c1p })

    // 下一轮 auto-fetch：告警不能自清、基线不能偷偷推进
    const auto = await app.inject({ method: 'POST', url: '/api/auto-fetch' })
    expect(auto.statusCode).toBe(200)
    expect(readPendingAlert(db, f.id)).toMatchObject({
      baselineSha: c1,
      observedSha: c1p,
      verdict: 'rewritten',
    })
    expect(readBaseline(db, f.id)?.sha).toBe(c1)

    // 直接 POST apply 也绕不过服务端闸：不动 HEAD
    const headBefore = headOf(f.clone)
    const refused = await runApply(f.id)
    expect(refused.items[0].result.outcome).toBe('skipped')
    expect(refused.items[0].result.summary).toContain('确认')
    expect(refused.summary.skipped).toBe(1)
    expect(headOf(f.clone)).toBe(headBefore)
    expect(readPendingAlert(db, f.id)).not.toBeNull()

    // 用户点「我已确认，继续」：用观察到的上游作基线重新检查 → 告警解除、基线推进
    const confirmed = await confirmRewrite(f.id)
    expect(confirmed.acknowledged).toBe(true)
    expect(readPendingAlert(db, f.id)).toBeNull()
    expect(readBaseline(db, f.id)?.sha).toBe(c1p)
    const afterConfirm = await project(f.id)
    expect(afterConfirm.attention).toBe('ready')
    expect(afterConfirm.rewriteAlert).toBeNull()
    expect(afterConfirm.latestCheck.recommendation.verdict).toBe('safe')

    // 确认后更新真的可以执行
    const applied = await runApply(f.id)
    expect(applied.items[0].result.outcome).toBe('updated')
    expect(headOf(f.clone)).toBe(c1p)

    // 再次改写：需要重新确认（旧告警已标记确认，新事件重新 pending）
    const c2 = forcePushRewrite(f.upstream, f.first, '第二次改写')
    const third = await runCheck(f.id)
    expect(third.items[0].result.recommendation.verdict).toBe('rewritten')
    expect(readPendingAlert(db, f.id)).toMatchObject({
      baselineSha: c1p,
      observedSha: c2,
      verdict: 'rewritten',
    })
    expect(readBaseline(db, f.id)?.sha).toBe(c1p)
    expect((await project(f.id)).attention).toBe('blocked')

    const confirmedAgain = await confirmRewrite(f.id)
    expect(confirmedAgain.acknowledged).toBe(true)
    expect(readPendingAlert(db, f.id)).toBeNull()
    expect(readBaseline(db, f.id)?.sha).toBe(c2)
  }, 120_000)
})

describe('切分支：不误报；已有告警也不因切分支消失', () => {
  it('main 的告警保留；切到 feature 检查不判 rewritten；切回 main 仍待确认', async () => {
    const f = await makeForkProject('branch-switch')
    commit(f.upstream, '上游 C1')
    await runCheck(f.id)
    expect(readBaseline(db, f.id)?.sha).toBe(upstreamMainOf(f.upstream))

    // feature 从更早的基点分出去（main 的 C1 不是它的祖先）
    git(f.upstream, 'checkout', '-q', '-b', 'feature', f.first)
    commit(f.upstream, 'feature 提交', 'feature.txt')
    git(f.upstream, 'checkout', '-q', 'main')
    git(f.clone, 'fetch', 'upstream')
    git(f.clone, 'checkout', '-q', '-b', 'feature', 'upstream/feature')

    // 还没告警时：切到 feature 检查，不能因为数据库里是 main 的基线而误报
    const featureCheck = await runCheck(f.id)
    expect(featureCheck.items[0].result.recommendation.verdict).not.toBe('rewritten')
    expect(featureCheck.items[0].result.upstreamRef).toBe('refs/heads/feature')
    expect(readPendingAlert(db, f.id)).toBeNull()

    // 回 main 并 force push → 告警
    git(f.clone, 'checkout', '-q', 'main')
    forcePushRewrite(f.upstream, f.first, '改写 main')
    const rewrit = await runCheck(f.id)
    expect(rewrit.items[0].result.recommendation.verdict).toBe('rewritten')
    expect(readPendingAlert(db, f.id)).not.toBeNull()
    const baselineBefore = readBaseline(db, f.id)

    // 切到 feature 再检查：不误报、但告警不能消失、更新闸仍关
    git(f.clone, 'checkout', '-q', 'feature')
    const featureAfterAlert = await runCheck(f.id)
    expect(featureAfterAlert.items[0].result.recommendation.verdict).not.toBe('rewritten')
    expect(readPendingAlert(db, f.id)).not.toBeNull()
    expect(readBaseline(db, f.id)).toEqual(baselineBefore)
    expect((await project(f.id)).attention).toBe('blocked')
    const refused = await runApply(f.id)
    expect(refused.items[0].result.outcome).toBe('skipped')

    // 切回 main：告警仍在，且检查仍判 rewritten
    git(f.clone, 'checkout', '-q', 'main')
    const back = await runCheck(f.id)
    expect(back.items[0].result.recommendation.verdict).toBe('rewritten')
    expect(readPendingAlert(db, f.id)).not.toBeNull()
  }, 120_000)
})

describe('pull 前一刻的改写（检查之后、点更新之前）', () => {
  it('pull 拒绝并落告警；后续 apply 被闸门拦住', async () => {
    const f = await makeForkProject('pull-race')
    commit(f.upstream, '上游 C1')
    await runCheck(f.id)
    const c1 = readBaseline(db, f.id)!.sha
    const c1p = forcePushRewrite(f.upstream, f.first, '点更新前改写')

    const headBefore = headOf(f.clone)
    const raced = await runApply(f.id)
    expect(raced.items[0].result.outcome).toBe('skipped')
    expect(raced.items[0].result.rewrite).toMatchObject({
      observedSha: c1p,
      verdict: 'rewritten',
    })
    expect(headOf(f.clone)).toBe(headBefore)
    expect(readPendingAlert(db, f.id)).toMatchObject({
      baselineSha: c1,
      observedSha: c1p,
      verdict: 'rewritten',
    })
    expect(readBaseline(db, f.id)?.sha).toBe(c1)

    // 下一次 apply 被待确认告警的闸门拦住，连 pull 都不发
    const again = await runApply(f.id)
    expect(again.items[0].result.outcome).toBe('skipped')
    expect(again.items[0].result.summary).toContain('确认')
  }, 120_000)
})

describe('unrelated：确认后告警清掉；同一状态延续不再重复弹', () => {
  it('首次 unrelated 弹告警；确认后不再 pending；后续检查不重复告警', async () => {
    const base = path.join(root, 'unrelated')
    const local = path.join(base, 'local')
    fs.mkdirSync(local, { recursive: true })
    git(local, 'init', '-b', 'main')
    fs.writeFileSync(path.join(local, 'README.md'), '# local\n')
    commit(local, '本地历史')

    const remote = path.join(base, 'remote')
    fs.mkdirSync(remote, { recursive: true })
    git(remote, 'init', '-b', 'main')
    fs.writeFileSync(path.join(remote, 'README.md'), '# other\n')
    commit(remote, '完全无关的历史')

    git(local, 'remote', 'add', 'origin', remote)
    git(local, 'fetch', 'origin')
    git(local, 'branch', '--set-upstream-to=origin/main', 'main')
    const id = await addProject('unrelated', local)

    const checked = await runCheck(id)
    expect(checked.items[0].result.recommendation.verdict).toBe('unrelated')
    expect(readPendingAlert(db, id)).toMatchObject({ verdict: 'unrelated' })
    expect((await project(id)).attention).toBe('blocked')

    const confirmed = await confirmRewrite(id)
    expect(confirmed.acknowledged).toBe(true)
    expect(readPendingAlert(db, id)).toBeNull()

    // 没有共同祖先 → 仍然不能 ff、仍然 blocked；但告警已经解除，不再反复要求确认
    const after = await project(id)
    expect(after.rewriteAlert).toBeNull()
    expect(after.attention).toBe('blocked')

    const again = await runCheck(id)
    expect(again.items[0].result.recommendation.verdict).toBe('unrelated')
    expect(readPendingAlert(db, id)).toBeNull()
    expect((await project(id)).rewriteAlert).toBeNull()

    // 已经确认过：再点一次是幂等成功
    const secondConfirm = await confirmRewrite(id)
    expect(secondConfirm).toMatchObject({ acknowledged: true, alreadyConfirmed: true })
  }, 120_000)
})
