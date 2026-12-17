import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'

/**
 * 列表里 ready 行的「工作区脏不脏」批量接口。
 *
 * 列表的主状态查询故意是 lean 档（不读工作区）；但 ready 行如果有未提交改动，
 * 更新一定会在 pull 的 preflight 被跳过。这个接口只给这些行补一个 1 命令的
 * `git status --porcelain` 判断，让行上能提前说「有改动，会跳过」。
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
]
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' })

let db: DB
let app: ReturnType<typeof buildApp>['app']
let root: string

async function addProject(name: string, repoPath: string): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { 'content-type': 'application/json' },
    payload: { name, path: repoPath },
  })
  expect(res.statusCode).toBe(201)
  return res.json().project.id as number
}

function makeRepo(name: string): string {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', '初始提交')
  return dir
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-worktree-')))
  db = openDatabase(':memory:')
  app = buildApp({ db, logger: false }).app
})

afterAll(() => {
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('GET /api/status/worktree', () => {
  it('干净仓库 → dirty=false；只改已跟踪文件 / 只有未跟踪文件分别计数', async () => {
    const clean = makeRepo('clean')
    const dirtyTracked = makeRepo('dirty-tracked')
    const dirtyUntracked = makeRepo('dirty-untracked')

    fs.appendFileSync(path.join(dirtyTracked, 'a.txt'), 'changed\n')
    fs.writeFileSync(path.join(dirtyUntracked, 'build.log'), 'x\n')

    const cleanId = await addProject('clean', clean)
    const trackedId = await addProject('dirty-tracked', dirtyTracked)
    const untrackedId = await addProject('dirty-untracked', dirtyUntracked)

    const res = await app.inject({
      method: 'GET',
      url: `/api/status/worktree?ids=${cleanId},${trackedId},${untrackedId}`,
    })
    expect(res.statusCode).toBe(200)
    const worktrees = res.json().worktrees as {
      projectId: number
      worktree: {
        dirty: boolean
        dirtyCount: number
        dirtyTracked: number
        dirtyUntracked: number
      } | null
    }[]
    expect(worktrees.map((w) => w.projectId)).toEqual([cleanId, trackedId, untrackedId])
    expect(worktrees[0]!.worktree).toMatchObject({ dirty: false, dirtyCount: 0 })
    expect(worktrees[1]!.worktree).toMatchObject({
      dirty: true,
      dirtyCount: 1,
      dirtyTracked: 1,
      dirtyUntracked: 0,
    })
    expect(worktrees[2]!.worktree).toMatchObject({
      dirty: true,
      dirtyCount: 1,
      dirtyTracked: 0,
      dirtyUntracked: 1,
    })
  }, 20_000)

  it('目录不在了 / 不是仓库 → worktree=null（未知，不当作干净也不当作脏）', async () => {
    const repo = makeRepo('vanished')
    const id = await addProject('vanished', repo)
    fs.rmSync(repo, { recursive: true, force: true })

    const missing = await app.inject({ method: 'GET', url: `/api/status/worktree?ids=${id}` })
    expect(missing.statusCode).toBe(200)
    expect(missing.json().worktrees).toEqual([{ projectId: id, worktree: null }])

    const notRepoDir = path.join(root, 'not-a-repo')
    fs.mkdirSync(notRepoDir, { recursive: true })
    const notRepoId = await addProject('not-a-repo', notRepoDir)
    const notRepo = await app.inject({
      method: 'GET',
      url: `/api/status/worktree?ids=${notRepoId}`,
    })
    expect(notRepo.statusCode).toBe(200)
    expect(notRepo.json().worktrees).toEqual([{ projectId: notRepoId, worktree: null }])
  })

  it('ids 为空 → 空数组；超过上限 → 400', async () => {
    const empty = await app.inject({ method: 'GET', url: '/api/status/worktree' })
    expect(empty.statusCode).toBe(200)
    expect(empty.json()).toEqual({ worktrees: [] })

    const tooMany = Array.from({ length: 201 }, (_, i) => i + 1).join(',')
    const bad = await app.inject({ method: 'GET', url: `/api/status/worktree?ids=${tooMany}` })
    expect(bad.statusCode).toBe(400)
  })

})
