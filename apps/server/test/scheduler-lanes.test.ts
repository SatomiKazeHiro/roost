import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { analyze, repoStatus } from '../src/lib/git.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/**
 * 本地读与联网操作是**两条队列**的回归钉。
 *
 * 实测事故：启动 30 秒后 auto-fetch 对全部仓库跑 `git fetch`，网络差时每个 fetch
 * 挂满 120 秒超时才被掐死，并发槽全被占死——用户点开项目时，只读本地的
 * `git status` 排在挂死的 fetch 后面，前端是永远的「正在读 git 状态…」。
 *
 * 这里用「永远不收口的 fetchExecutor」复刻挂死的联网档，然后要求本地状态读
 * 在 5 秒内出结果。旧实现（两条操作共用一个 scheduler）下这单测试会红：
 * 状态读会排在同一个 key 的挂死 fetch 后面，等到 5 秒超时。
 */

let root: string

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
const git = (cwd: string, ...args: string[]) => execFileSync('git', [...GIT, ...args], { cwd })

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-lanes-')))
  const dir = path.join(root, 'repo')
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', '初始提交')
  // analyze 只对「有远程、有上游」的仓库才会走到 fetch——把这两样配齐，
  // 地址是假的没关系：executor 会被测试换掉，不会真去联网
  git(dir, 'remote', 'add', 'origin', 'https://example.invalid/repo.git')
  git(dir, 'config', 'branch.main.remote', 'origin')
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main')
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('本地读与联网 fetch 两条队列', () => {
  it('联网档挂死时，本地状态读照样出结果', async () => {
    const dir = path.join(root, 'repo')
    const hanging = analyze(dir, {
      label: 'check',
      // 永远不收口的 fetch：占住联网队列里这个仓库的位置——
      // 正是真实事故的形态（网络卡住，fetch 挂满超时才被掐死）
      fetchExecutor: () => new Promise<never>(() => {}),
    })

    // 本地读必须在 5 秒内回来。旧实现里它排在挂死的 fetch 后面，只会等到超时。
    const status = await Promise.race([
      repoStatus(dir),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('本地状态读被联网队列堵住了')), 5000),
      ),
    ])

    expect(status.isRepo).toBe(true)
    expect(status.branch).toBe('main')
    // 挂死的 analyze 只是占着坑：它没有任何活跃句柄，但收个尾，
    // 别让它在测试环境拆掉之后变成 unhandled rejection
    hanging.catch(() => {})
  })
})
