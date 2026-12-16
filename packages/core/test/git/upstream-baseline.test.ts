import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { analyzeUpdates } from '../../src/git/log.ts'
import { pullRepo } from '../../src/git/pull.ts'
import { readRepoStatus } from '../../src/git/inspect/index.ts'
import { resolveBaseline } from '../../src/git/upstream.ts'
import type { UpstreamBaseline, UpstreamTracking } from '../../src/git/types.ts'
import { cleanup, commit, git, initRepo, tempDir, write } from '../helpers/repo.ts'

/**
 * 基线与上游作用域（P0 第 1 批）。
 *
 * 这里钉住三类曾经会「别拉失灵」的真实场景：
 * 1. **fork / 非 origin 上游**：origin 是 fork，当前分支跟踪 upstream/main——
 *    检查必须抓 upstream、更新必须认 upstream 的改写；
 * 2. **切分支**：main 上记的基线不能拿去问 feature（否则假警报）；
 * 3. **告警持久化**：rewritten 之后下一轮 sync 不能因为本机 `@{u}` 已经变成新上游
 *    就把基线悄悄推进、把告警洗掉——待确认告警的旧基线必须优先。
 */

const dirs: string[] = []
const track = <T>(d: T): T => (dirs.push(d as unknown as string), d)
afterAll(() => cleanup(...dirs))

interface Fork {
  root: string
  upstream: string
  fork: string
  clone: string
  first: string
}

/** upstream（主仓）+ fork（origin）+ clone；clone 的 main 跟踪 upstream/main。 */
function makeFork(): Fork {
  const root = track(tempDir('git-nest-fork-'))
  const upstream = path.join(root, 'upstream')
  fs.mkdirSync(upstream, { recursive: true })
  git(upstream, 'init', '-b', 'main')
  write(upstream, 'README.md', '# upstream\n')
  const first = commit(upstream, '初始提交')

  const fork = path.join(root, 'fork.git')
  git(root, 'clone', '--bare', upstream, fork)

  const clone = path.join(root, 'clone')
  git(root, 'clone', fork, clone)
  git(clone, 'remote', 'add', 'upstream', upstream)
  git(clone, 'fetch', 'upstream')
  git(clone, 'branch', '--set-upstream-to=upstream/main', 'main')
  return { root, upstream, fork, clone, first }
}

/** 在 upstream 上「改写历史」：丢掉原基线之后的历史，换成另一个提交。 */
function forcePushRewrite(upstream: string, base: string, label = '改写后的新历史'): void {
  git(upstream, 'reset', '--hard', base)
  commit(upstream, label, 'rewritten.txt')
}

const scope = { remote: 'upstream', upstreamRef: 'refs/heads/main' }

describe('resolveBaseline：三处共用的基线选择', () => {
  const tracking: UpstreamTracking = {
    remote: 'upstream',
    upstreamRef: 'refs/heads/main',
    upstreamBranch: 'main',
    upstreamSha: 'local-1',
  }
  const stored: UpstreamBaseline = { ...scope, sha: 'stored-1' }
  const alert = { ...scope, baselineSha: 'alert-1' }
  const override: UpstreamBaseline = { ...scope, sha: 'override-1' }

  it('优先级：显式确认 > 待确认告警 > fetch 前本机 @{u} > 数据库 > legacy', () => {
    expect(
      resolveBaseline({ tracking, stored, pendingAlert: alert, override, fallbackSha: 'legacy' }),
    ).toEqual({ ...scope, sha: 'override-1' })
    expect(
      resolveBaseline({ tracking, stored, pendingAlert: alert, fallbackSha: 'legacy' }),
    ).toEqual({ ...scope, sha: 'alert-1' })
    expect(resolveBaseline({ tracking, stored, fallbackSha: 'legacy' })).toEqual({
      ...scope,
      sha: 'local-1',
    })
    expect(
      resolveBaseline({
        tracking: { ...tracking, upstreamSha: null },
        stored,
        fallbackSha: 'legacy',
      }),
    ).toEqual({ ...scope, sha: 'stored-1' })
    expect(
      resolveBaseline({
        tracking: { ...tracking, upstreamSha: null },
        fallbackSha: 'legacy',
      }),
    ).toEqual({ ...scope, sha: 'legacy' })
  })

  it('作用域不一致的数据库基线 / 告警不参与（切分支、换 remote 不误伤）', () => {
    expect(
      resolveBaseline({
        tracking: { ...tracking, upstreamSha: null },
        stored: { remote: 'origin', upstreamRef: 'refs/heads/main', sha: 'other-remote' },
        pendingAlert: { remote: 'origin', upstreamRef: 'refs/heads/main', baselineSha: 'other' },
      }),
    ).toBeNull()
    expect(
      resolveBaseline({
        tracking: { ...tracking, upstreamSha: null },
        stored: { remote: 'upstream', upstreamRef: 'refs/heads/feature', sha: 'other-branch' },
      }),
    ).toBeNull()
  })

  it("inspect 用 preferLocal:false：本机当前 @{u} 不算旧基线，只看告警/数据库", () => {
    expect(
      resolveBaseline({ tracking, stored, preferLocal: false }),
    ).toEqual({ ...scope, sha: 'stored-1' })
    expect(
      resolveBaseline({
        tracking,
        pendingAlert: alert,
        preferLocal: false,
      }),
    ).toEqual({ ...scope, sha: 'alert-1' })
    expect(resolveBaseline({ tracking, preferLocal: false })).toBeNull()
  })

  it("remote='.' 不联网、不判改写：永远没有基线", () => {
    expect(
      resolveBaseline({
        tracking: {
          remote: '.',
          upstreamRef: 'refs/heads/main',
          upstreamBranch: 'main',
          upstreamSha: 'local',
        },
        stored: { remote: '.', upstreamRef: 'refs/heads/main', sha: 'x' },
      }),
    ).toBeNull()
  })
})

describe('fork / 非 origin 上游', () => {
  it('跟踪 upstream/main 时抓 upstream（不是 origin），并报告正确的作用域', async () => {
    const { upstream, fork, clone } = makeFork()
    commit(upstream, '上游新提交')

    const report = await analyzeUpdates(clone)

    expect(report.status).toBe('behind')
    expect(report.behind).toBe(1)
    expect(report.incoming.map((c) => c.subject)).toEqual(['上游新提交'])
    expect(report.upstreamRemote).toBe('upstream')
    expect(report.upstreamRef).toBe('refs/heads/main')
    expect(report.baseline).toMatchObject({
      remote: 'upstream',
      upstreamRef: 'refs/heads/main',
    })
    // fork（origin）没有被 fetch：它仍在初始提交
    expect(git(fork, 'rev-parse', 'refs/heads/main').trim()).toBe(
      git(upstream, 'rev-parse', 'HEAD~1').trim(),
    )
    // 上游的 refs/remotes/upstream/main 确实前进了
    expect(git(clone, 'rev-parse', 'upstream/main').trim()).toBe(
      git(upstream, 'rev-parse', 'HEAD').trim(),
    )
  })

  it('上游 force push → 检查判 rewritten；告警基线让下一轮仍然 rewritten（不会自清）', async () => {
    const { upstream, clone, first } = makeFork()
    commit(upstream, '上游提交 1')
    // 先让本机看到提交 1：它才是「上次见过的上游」，随后被 force push 掉
    git(clone, 'fetch', 'upstream')
    const round1 = await analyzeUpdates(clone)
    const oldBaseline = round1.baseline!
    expect(round1.recommendation?.verdict).toBe('safe')
    expect(oldBaseline.sha).toBe(git(upstream, 'rev-parse', 'HEAD').trim())

    forcePushRewrite(upstream, first)

    // 第一轮：数据库里存的旧基线 → 判 rewritten，且不推进基线
    const round2 = await analyzeUpdates(clone, { storedBaseline: oldBaseline })
    expect(round2.recommendation?.verdict).toBe('rewritten')
    expect(round2.baselineStillPresent).toBe(false)
    expect(round2.upstreamSha).not.toBe(oldBaseline.sha)

    // 第二轮：模拟「告警仍待确认」——此时本机 upstream/main 已经变成新上游，
    // 若只看本机 @{u} 就会拿新值当基线、告警自清；告警里的旧基线必须优先。
    const round3 = await analyzeUpdates(clone, {
      storedBaseline: oldBaseline,
      pendingAlert: {
        remote: 'upstream',
        upstreamRef: 'refs/heads/main',
        baselineSha: oldBaseline.sha,
      },
    })
    expect(round3.recommendation?.verdict).toBe('rewritten')
    expect(round3.baseline?.sha).toBe(oldBaseline.sha)

    // 对照：没有告警时（错误地）只信本机新 refs，确实会「自清」——这正是要防的
    const selfCleared = await analyzeUpdates(clone)
    expect(selfCleared.recommendation?.verdict).not.toBe('rewritten')
  })

  it('fork 上游 force push 后 pullRepo 拒绝更新，且返回可落库的告警种子', async () => {
    const { upstream, clone, first } = makeFork()
    commit(upstream, '上游提交 1')
    git(clone, 'fetch', 'upstream')
    const round1 = await analyzeUpdates(clone)
    const baseline = round1.baseline!
    const headBefore = git(clone, 'rev-parse', 'HEAD').trim()

    forcePushRewrite(upstream, first)
    const result = await pullRepo(clone, { storedBaseline: baseline })

    expect(result.outcome).toBe('skipped')
    expect(result.status).toBe('diverged')
    expect(result.reason).toContain('改写过')
    expect(result.rewrite).toMatchObject({
      baseline,
      verdict: 'rewritten',
    })
    expect(result.rewrite?.observedSha).toBe(git(upstream, 'rev-parse', 'HEAD').trim())
    expect(git(clone, 'rev-parse', 'HEAD').trim()).toBe(headBefore)
  })

  it('inspect 在待确认告警期间也显示 rewritten（不用等下一轮检查）', async () => {
    const { upstream, clone, first } = makeFork()
    commit(upstream, '上游提交 1')
    git(clone, 'fetch', 'upstream')
    const round1 = await analyzeUpdates(clone)
    const oldBaseline = round1.baseline!
    forcePushRewrite(upstream, first)
    // 上一次检查已经把新上游 fetch 到本机，但告警还没被确认
    await analyzeUpdates(clone, { storedBaseline: oldBaseline })

    const pendingAlert = {
      remote: 'upstream',
      upstreamRef: 'refs/heads/main',
      baselineSha: oldBaseline.sha,
    }
    const withAlert = await readRepoStatus(clone, { profile: 'full', pendingAlert })
    expect(withAlert.recommendation?.verdict).toBe('rewritten')
    expect(withAlert.recommendation?.canPull).toBe(false)

    // 没有告警时 live 状态只看本机当前 refs：不会误报
    const withoutAlert = await readRepoStatus(clone, { profile: 'full' })
    expect(withoutAlert.recommendation?.verdict).not.toBe('rewritten')
  })

  it('只有 upstream、没有 origin 的仓库同样可检查、可快进', async () => {
    const { upstream, clone } = makeFork()
    git(clone, 'remote', 'remove', 'origin')
    git(clone, 'fetch', 'upstream')
    git(clone, 'branch', '--set-upstream-to=upstream/main', 'main')
    commit(upstream, '上游提交')

    const report = await analyzeUpdates(clone)
    expect(report.status).toBe('behind')
    expect(report.upstreamRemote).toBe('upstream')
    expect(report.error).toBeNull()

    const pulled = await pullRepo(clone)
    expect(pulled.outcome).toBe('updated')
    expect(git(clone, 'rev-parse', 'HEAD').trim()).toBe(git(upstream, 'rev-parse', 'HEAD').trim())
  })
})

describe('切分支 / 换 remote 不误报', () => {
  it('main 上记的基线拿去检查 feature：不报 rewritten', async () => {
    const { upstream, clone, first } = makeFork()
    commit(upstream, 'main 上的提交')
    const mainReport = await analyzeUpdates(clone)
    const mainBaseline = mainReport.baseline!
    expect(mainBaseline).not.toBeNull()

    // feature 从更早的基点分出去（main 的新提交不是它的祖先）
    git(upstream, 'checkout', '-q', '-b', 'feature', first)
    commit(upstream, 'feature 上的提交', 'feature.txt')
    git(upstream, 'checkout', '-q', 'main')
    git(clone, 'fetch', 'upstream')
    git(clone, 'checkout', '-q', '-b', 'feature', 'upstream/feature')

    const report = await analyzeUpdates(clone, { storedBaseline: mainBaseline })
    expect(report.recommendation?.verdict).not.toBe('rewritten')
    expect(report.upstreamRef).toBe('refs/heads/feature')
    expect(report.baseline?.remote).toBe('upstream')
    expect(report.baseline?.upstreamRef).toBe('refs/heads/feature')
  })

  it('换 remote / 换上游分支后旧作用域基线不参与', async () => {
    const { upstream, clone, first } = makeFork()
    commit(upstream, '上游提交')
    const report = await analyzeUpdates(clone)
    const upstreamBaseline = report.baseline!

    // 把 main 的上游改回 origin/main（fork），旧基线属于 upstream/main
    git(clone, 'branch', '--set-upstream-to=origin/main', 'main')
    const after = await analyzeUpdates(clone, { storedBaseline: upstreamBaseline })
    expect(after.recommendation?.verdict).not.toBe('rewritten')
    expect(after.upstreamRemote).toBe('origin')
    expect(after.upstreamRef).toBe('refs/heads/main')
    // 旧 upstream 基线没有被误用
    expect(after.baseline?.remote).toBe('origin')
    expect(first).toBeTruthy()
  })

  it("上游是本机另一个分支（remote='.'）：不 fetch、不判 rewritten", async () => {
    const dir = track(initRepo())
    git(dir, 'checkout', '-q', '-b', 'topic')
    git(dir, 'branch', '--set-upstream-to=main', 'topic')
    // 即使传了旧作用域的基线，也不应判 rewritten（本地上游不适用改写检测）
    const report = await analyzeUpdates(dir, {
      storedBaseline: { remote: '.', upstreamRef: 'refs/heads/main', sha: 'whatever' },
    })
    expect(report.recommendation?.verdict).not.toBe('rewritten')
    expect(report.baseline).toBeNull()
  })
})
