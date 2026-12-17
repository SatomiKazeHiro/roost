import { probe, runGit, toGitError, type RunOptions } from './runner.ts'
import { fetchWithFallback, type FetchExecutor, type RemoteTransport } from './fetch.ts'
import { readRemoteUrl } from './status.ts'
import { defaultScheduler, type Scheduler } from './scheduler.ts'
import { readWorktree } from './inspect/via-cli.ts'
import { readRepoFacts } from './inspect/via-lib.ts'
import { resolveBaseline, trackingFromFacts } from './upstream.ts'
import { VERDICT_REASON } from '../types.ts'
import type {
  PullOutcome,
  PullResult,
  PullRewrite,
  UpstreamAlertLike,
  UpstreamBaseline,
  UpdateStatus,
} from './types.ts'

export type { PullOutcome, PullResult }

export interface PullOptions extends Partial<RunOptions> {
  scheduler?: Scheduler
  /** 覆盖默认前置检查（测试用） */
  skipPreflight?: boolean
  /**
   * 上次见到的上游 SHA（来自 `repo_state` / `upstream_baselines`，由 server 侧传进来
   * ——core 不认识数据库）。
   *
   * 给了它，`pullRepo` 就会在动手之前**先 fetch 一次、再拿基线和新的上游比**：
   * 那个提交不再在新上游历史里 ⇒ 作者改写过历史（force push / 回退 / 换仓库），
   * 直接拒绝，连 `--ff-only` 都不发。
   *
   * 为什么必须在这里做，而不是只在调用方做：调用方那道闸读的是**上次检查的结论**，
   * 而「上次检查」到「这次点更新」之间，作者完全可能刚好 force push。
   * 那种情况本地 HEAD 仍是新历史的祖先（`recommend.ts` 文件头点名的限制），
   * `pull --ff-only` 会毫无怨言地快进——静默更新到一个被改写的仓库。
   *
   * **这一条只是兜底**：基线优先取「本机现在指着的上游 ref」（fetch 之前读），
   * 只有它读不出来时才用这里传进来的值。理由是 SHA 属于**某一条**
   * 上游 ref，而旧的裸 SHA 基线不记那是哪一条——在 A 分支上记录的值拿去问
   * B 分支，答案必然是「不是祖先」，就成了假警报（详见 `detectRewrittenHistory`）。
   */
  lastUpstreamSha?: string | null
  /** 数据库里按作用域存的基线（由 server 传入） */
  storedBaseline?: UpstreamBaseline | null
  /** 待确认的改写告警：它记录的旧基线优先于本机 `@{u}`（告警不会自清） */
  pendingAlert?: UpstreamAlertLike | null
  /** 用户确认时显式指定的新基线 */
  baselineOverride?: UpstreamBaseline | null
  /**
   * 上次走通的传输方式（server 从 `project_transports` 读出来）。给「基线闸」那次
   * fetch 用：它也要取远程事实，所以同样该按项目自动换路（见 `fetch.ts`）。
   */
  preferredTransport?: RemoteTransport | null
  /**
   * 基线闸那次 fetch 真的跑通了哪条路（见 `fetch.ts` 的 `onResolved`）。
   * 注意：它不代表 `pull --ff-only` 那一次也走通了同一条——那一次不经过我们。
   */
  onFetchResolved?: (transport: RemoteTransport) => void
  /**
   * 换掉「真的去跑 fetch」那一层（测试接缝）。见 `fetch.ts` 的 `FetchExecutor`：
   * 只作用于基线闸那次 fetch；`pull --ff-only` 那一次不经过我们。
   */
  fetchExecutor?: FetchExecutor
}

const SKIP = (reason: string, status: UpdateStatus): PullResult => ({
  outcome: 'skipped',
  newCommits: 0,
  status,
  reason,
  error: null,
  summary: `跳过：${reason}`,
})

/**
 * 唯一的更新入口，且只允许 fast-forward。
 *
 * 硬规则（照抄 github-kb）：
 * - 永远不用裸 `git pull`，脏工作区或已分叉的分支上它会产生 merge commit 或冲突
 * - 前置检查不过就跳过并说清原因，不硬来
 * - 不做 reset --hard / clean / push / 任何历史重写
 */
export async function pullRepo(path: string, options: PullOptions = {}): Promise<PullResult> {
  const scheduler = options.scheduler ?? defaultScheduler
  return scheduler.schedule(path, async () => {
    const cwd: RunOptions = { cwd: path, timeoutMs: options.timeoutMs }

    if (!options.skipPreflight) {
      const pre = await preflight(cwd)
      if (pre) return pre
    }

    // 「作者改写过历史」这道闸：fetch 之前先记下本机的上游，fetch 之后拿它比。
    // 顺序不能反——pull 内部的 fetch 会把 @{u} 就地更新成新历史，那时再比就永远「还在」了
    //（读基线必须在 fetch 之前）。
    const rewritten = await detectRewrittenHistory(
      cwd,
      {
        lastUpstreamSha: options.lastUpstreamSha ?? null,
        storedBaseline: options.storedBaseline ?? null,
        pendingAlert: options.pendingAlert ?? null,
        baselineOverride: options.baselineOverride ?? null,
        preferredTransport: options.preferredTransport ?? null,
        onFetchResolved: options.onFetchResolved,
        fetchExecutor: options.fetchExecutor,
      },
    )
    if (rewritten) {
      return {
        ...SKIP(rewritten.message, 'diverged'),
        rewrite: rewritten.rewrite,
      }
    }

    // 不在这里用 ahead/behind 提前判「没东西可拉」：那个数字来自上次 fetch，是旧的。
    // 直接让 `pull --ff-only` 去 fetch + 快进，它才是权威。
    //
    // 注意这里**没有** `GIT_PROGRESS`：git 没有这个环境变量（它只认
    // GIT_PROGRESS_DELAY / `--progress`），写了也是死配置。进度条本来就不会出现
    // ——stdout 是管道，不是 tty，git 自己会闭嘴。
    const result = await runGit(['pull', '--ff-only'], cwd)

    if (result.code !== 0) {
      /*
        **先认真正的原因，再判断「是不是本来就不该硬来」。**

        原来这里先跑 `explainBlocked()`，而它只要看到本地 refs 是
        `behind > 0 && ahead = 0` 就返回 `skipped / diverged`，文案写
        「本地有提交会挡路，无法快进到远程的 N 个提交」——可那种情况下本地
        根本没有领先提交。真实原因往往是断网 / 认证过期 / 超时；它们被包装成
        「跳过」之后不落失败、不计 failed，用户看到的是一句不成立的话。

        现在的顺序：
        1. 先对失败结果做真实归因（`toGitError`：网络 / 认证 / 超时 / 锁 / 路径…）；
        2. 「当前分支没有上游」是常态，不是失败，单独走 `skipped / no_upstream`；
        3. 其余只要归因得出来就一律 `failed` —— 真实原因不许被改写成「跳过」；
        4. 只有归因不出（`unknown`）时，才让 `explainBlocked` 判断是不是本地
           确有提交让快进不可能（已分叉 / 本地领先）。
      */
      const error = toGitError(result, 'pull 失败')
      const combined = `${result.stderr}\n${result.stdout}`
      if (/no upstream|no tracking information|does not have a branch/i.test(combined)) {
        return SKIP('当前分支没有上游', 'no_upstream')
      }

      if (error.kind === 'unknown') {
        // pull 失败时它已经 fetch 过了，refs 是新的——这时候再判分叉才准
        const blocked = await explainBlocked(cwd)
        if (blocked) return blocked
      }

      return {
        outcome: 'failed',
        newCommits: 0,
        status: 'error',
        reason: null,
        error,
        summary: `失败：${error.message}`,
      }
    }

    // pull 前后的 HEAD 差值：reflog 里 HEAD@{1} 就是拉之前的那个 commit
    const newCommits = await countPulled(cwd)
    const upToDate = /already up to date/i.test(result.stdout)

    return {
      outcome: upToDate || newCommits === 0 ? 'already_up_to_date' : 'updated',
      newCommits,
      status: 'up_to_date',
      reason: null,
      error: null,
      summary: upToDate || newCommits === 0 ? '已是最新' : `已更新 ${newCommits} 个提交`,
    }
  })
}

/** 快进了几个提交：拉之前的 HEAD 留在 reflog 里，差值就是答案。 */
async function countPulled(cwd: RunOptions): Promise<number> {
  const result = await probe(['rev-list', '--count', 'HEAD@{1}..HEAD'], cwd)
  if (!result.ok) return 0
  const n = Number(result.stdout.trim())
  return Number.isFinite(n) ? n : 0
}

interface RewriteCheckOptions {
  lastUpstreamSha: string | null
  storedBaseline: UpstreamBaseline | null
  pendingAlert: UpstreamAlertLike | null
  baselineOverride: UpstreamBaseline | null
  preferredTransport: RemoteTransport | null
  onFetchResolved: ((transport: RemoteTransport) => void) | undefined
  fetchExecutor: FetchExecutor | undefined
}

/**
 * 基线还在不在新上游里？返回非 null = **别拉**（附理由 + 一条可落库的告警种子）。
 *
 * 与 check / inspect **共用 `resolveBaseline`**（`upstream.ts`）：
 * - 待确认告警记录的旧基线优先（否则第二轮 fetch 后本机 `@{u}` 已变成新上游，
 *   告警会在下一轮自清——这是 P0 实测过的 bug）；
 * - 没有告警时优先 fetch 前本机 `@{u}` 的旧值（天然属于当前这条线，切分支不误报）；
 * - 数据库里作用域不一致的基线不参与（换 remote / 切分支都不误伤）。
 *
 * 抓取的是**当前分支跟踪的 remote 及其 refs**（fork 的 upstream 也能抓），
 * 不是固定 origin；`remote === '.'` 不联网、不判改写。
 *
 * 每一步失败都退回「不下结论」（返回 null，让 pull 照常去跑并报真实原因）：
 * 1. fetch 上游 remote（只动 refs/remotes/<remote>/*，不碰工作区）；
 * 2. `merge-base --is-ancestor <基线> @{u}`：0 = 还在，1 = 确定不在了；
 * 3. 没有上游 / 基线 / fetch 失败时直接放行，由 pull 报真实原因。
 */
async function detectRewrittenHistory(
  cwd: RunOptions,
  options: RewriteCheckOptions,
): Promise<{ message: string; rewrite: PullRewrite } | null> {
  const facts = await readRepoFacts(cwd.cwd, { timeoutMs: cwd.timeoutMs })
  if (facts.error || !facts.isRepo || facts.upstream === null) return null
  const tracking = trackingFromFacts(facts)
  if (!tracking || tracking.remote === '.') return null

  const baseline = resolveBaseline({
    tracking,
    stored: options.storedBaseline,
    pendingAlert: options.pendingAlert,
    override: options.baselineOverride,
    fallbackSha: options.lastUpstreamSha,
  })
  if (!baseline) return null

  // 地址读不出来就退回远程名；refspec 落在 refs/remotes/<remote>/*。
  const remoteUrl =
    (await readRemoteUrl(cwd.cwd, { timeoutMs: cwd.timeoutMs, remote: tracking.remote })) ??
    tracking.remote
  const fetch = await fetchWithFallback({
    dir: cwd.cwd,
    url: remoteUrl,
    remote: tracking.remote,
    preferred: options.preferredTransport,
    ...(cwd.timeoutMs === undefined ? {} : { timeoutMs: cwd.timeoutMs }),
    label: 'pull',
    ...(options.onFetchResolved ? { onResolved: options.onFetchResolved } : {}),
    ...(options.fetchExecutor ? { execute: options.fetchExecutor } : {}),
  })
  if (!fetch.ok) return null

  const upstream = await probe(['rev-parse', '--verify', '-q', '@{u}'], cwd)
  const observedSha = upstream.ok ? upstream.stdout.trim() : ''
  if (!observedSha) return null

  const ancestor = await probe(['merge-base', '--is-ancestor', baseline.sha, '@{u}'], cwd)
  if (ancestor.ok) return null
  if (ancestor.result.code !== 1) return null

  return {
    message: `上次见到的上游提交 ${baseline.sha.slice(0, 7)} 已经不在远程分支的历史里了——${VERDICT_REASON.rewritten}`,
    rewrite: { baseline, observedSha, verdict: 'rewritten' },
  }
}

/**
 * 脏工作区的说明。**分开说「你改过的文件」与「未跟踪的新文件」**——
 * 这两种对「能不能拉」的含义完全不同：
 * - 已跟踪被改：更新可能覆盖它们，要用户自己决定
 * - 未跟踪新文件：多半是构建产物、`.venv`、下载的数据，更新通常踩不到
 *
 * 以前一律说「工作区有 N 处未提交改动」。用户看到一堆跟他无关的构建产物
 * 被当成拦路的理由，只会觉得这工具在碍事。
 * **判据没变（照样跳过），变的是把「是什么」说清楚。**
 */
export function describeWorktree(input: { trackedChanges: number; untrackedFiles: number }): string {
  const { trackedChanges, untrackedFiles } = input
  if (trackedChanges > 0 && untrackedFiles > 0) {
    return `工作区有改动：${trackedChanges} 个已跟踪文件被改过（更新可能覆盖它们），另有 ${untrackedFiles} 个未跟踪文件（多半是构建产物、依赖目录这类）`
  }
  if (trackedChanges > 0) {
    return `有 ${trackedChanges} 个已跟踪文件被改过，更新可能覆盖它们`
  }
  return `只有 ${untrackedFiles} 个未跟踪文件（多半是构建产物、依赖目录这类），但为稳妥起见没有自动更新`
}

/** 返回非 null 表示该跳过。全部是本地事实，不依赖 fetch。 */
async function preflight(cwd: RunOptions): Promise<PullResult | null> {
  const inside = await probe(['rev-parse', '--is-inside-work-tree'], cwd)
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return SKIP('不是 git 仓库', 'not_a_repo')
  }

  const hasCommits = (await probe(['rev-parse', '--verify', '-q', 'HEAD'], cwd)).ok
  if (!hasCommits) return SKIP('仓库还没有提交', 'no_commits')

  // 工作区判定与读状态共用同一份实现（`readWorktree`），不在这里另写一遍 porcelain 解析
  const facts = await readWorktree(cwd.cwd, { timeoutMs: cwd.timeoutMs, label: 'pull' })
  // 读不出来时**不往下走**：这时「脏不脏」是未知的，而未知不等于干净
  if (facts === null) return SKIP('读不出工作区状态，不敢动它', 'error')
  if (facts.dirty) return SKIP(describeWorktree(facts), 'dirty')

  const head = await probe(['symbolic-ref', '-q', '--short', 'HEAD'], cwd)
  if (!head.ok) return SKIP('HEAD 处于游离状态', 'detached')

  // 这里不查上游：远程跟踪引用可能只是还没 fetch 出来，
  // 那种情况真正的失败原因在远程（网络/认证），让 pull 去报更准
  return null
}

/**
 * pull 失败后判断「是不是本地提交确实让快进不可能」。
 *
 * **只在真实归因是 `unknown` 时才调用**（见 `pullRepo` 里那段顺序说明）：
 * 网络 / 认证 / 超时这些能归因出来的失败不该被这里改写成「跳过」。
 * 此刻 refs 已被 pull 刷新过，所以 ahead/behind 是准的。
 *
 * 只认两种本地确有提交的情形：已分叉（领先且落后）与本地领先。
 * 这里**没有**「behind > 0 且 ahead = 0 ⇒ 本地有提交挡路」那条分支了：
 * 本地没有领先提交，`pull --ff-only` 失败就不可能是「本地提交挡路」。
 */
async function explainBlocked(cwd: RunOptions): Promise<PullResult | null> {
  const counts = await probe(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], cwd)
  if (!counts.ok) return null
  const [ahead = 0, behind = 0] = counts.stdout.trim().split(/\s+/).map((n) => Number(n))

  if (ahead > 0 && behind > 0) {
    return SKIP(
      `分支已分叉（领先 ${ahead}、落后 ${behind}），需要你自己决定怎么合`,
      'diverged',
    )
  }
  if (ahead > 0) {
    return SKIP(`本地有 ${ahead} 个提交没推，远程没有新东西可拉`, 'ahead')
  }
  return null
}
