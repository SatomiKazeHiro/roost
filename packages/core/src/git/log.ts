import { probe, toGitError, type RunOptions } from './runner.ts'
import { fetchWithFallback, type FetchExecutor, type RemoteTransport } from './fetch.ts'
import { readRemoteUrl } from './status.ts'
import { defaultScheduler, type Scheduler } from './scheduler.ts'
import { applyVerdict } from './inspect/recommend.ts'
import { readHasCommonAncestor, readIsAncestor } from './inspect/via-cli.ts'
import { readRepoFacts } from './inspect/via-lib.ts'
import { resolveBaseline, trackingFromFacts } from './upstream.ts'
import type {
  GitLogEntry,
  UpstreamAlertLike,
  UpstreamBaseline,
  UpdateReport,
  UpdateReportEntry,
  UpdateStatus,
} from './types.ts'

/**
 * 提交图数据。字段用 0x1F（单元分隔）隔开、记录用 0x1E（记录分隔）。
 *
 * **这两个字节并不是「不可能出现在提交信息里」**：git 只禁 NUL，subject 里真的
 * 可以有 0x1E/0x1F。所以解析那边必须自己把关——`parseGitLog` 会丢掉 hash 不是
 * 40 位十六进制的残片（见那里的注释）。别把「分隔符不会冲突」当成前提。
 *
 * 字段顺序与 `parseGitLog` 的解析一一对应，改动时两边一起改。
 * `%cI` 是 committer date、`%aI` 是 author date：提交图组件两个都要
 * （rebase/amend 之后它们会不一样）。
 */
const PRETTY = [
  '--pretty=format:%H',
  '%x1f%h',
  '%x1f%P',
  '%x1f%an',
  '%x1f%ae',
  '%x1f%cI',
  '%x1f%aI',
  '%x1f%s',
  '%x1f%D',
  '%x1e',
].join('')

const FIELD = '\x1f'
const RECORD = '\x1e'

export interface LogOptions extends Partial<RunOptions> {
  maxCount?: number
  scheduler?: Scheduler
  /**
   * 只取这个分支的历史（`git log <branch>`）。
   *
   * 默认 `HEAD`：**不取 --all**。提交图组件按 `branch` 组织图，而 `--all` 会
   * 把别的分支的提交也拉进来，同一个提交还可能属于多个分支，归属说不清。
   * 这个视图看的就是当前检出的那条线。
   */
  branch?: string
  /**
   * 上次检查时上游指向的 SHA，用来判「作者有没有改写历史」。
   * 由调用方从 `repo_state` / 作用域基线里读出来传进来——core 不知道数据库。
   */
  lastUpstreamSha?: string | null
  /** 数据库里按作用域存的基线（由 server 传入；core 不认识数据库） */
  storedBaseline?: UpstreamBaseline | null
  /** 待确认的改写告警；它的旧基线优先于本机 `@{u}`，保证告警不会在下一轮自清 */
  pendingAlert?: UpstreamAlertLike | null
  /** 用户确认时显式指定的新基线（确认动作的重新检查用） */
  baselineOverride?: UpstreamBaseline | null
  /**
   * 上次走通的传输方式（由 server 从 `project_transports` 读出来传进来）。
   * core 不认识数据库，所以「记住哪个项目走哪条路」只能由调用方提供；
   * 这里只用它决定**先试哪条路**（见 `fetch.ts` 的 `fetchWithFallback`）。
   */
  preferredTransport?: RemoteTransport | null
  /**
   * 这次 fetch 真的跑通了哪条传输方式。只在这一刻回调一次；
   * 没有远程 / fetch 全失败时不会调。给 server 落库用（core 不认识数据库）。
   */
  onFetchResolved?: (transport: RemoteTransport) => void
  /**
   * 换掉「真的去跑 fetch」那一层（测试接缝）。见 `fetch.ts` 的 `FetchExecutor`：
   * 「哪条路先试、试了几次」是逻辑，可以注入；「命令怎么拼、refs 有没有前进」
   * 必须用真 git 验——那一条不能用假执行器代替，否则是自己验自己。
   */
  fetchExecutor?: FetchExecutor
  /**
   * 任务**真正开始**（拿到并发许可）时回调一次。
   *
   * 给「逐仓库进度」用：`schedule` 会把超出并发上限的调用排队，而调用方是
   * 一次性把 200 个仓库都交出去的——没有这个钩子的话，调用方只能在交出去的那一刻
   * 就把 200 行都标成「进行中」，界面上明明只有 4 个在跑。
   */
  onStart?: () => void
}

/** 解析 `git log --pretty` 的输出，喂给泳道图组件。 */
export function parseGitLog(raw: string, branch = 'HEAD'): GitLogEntry[] {
  const entries: GitLogEntry[] = []
  for (const chunk of raw.split(RECORD)) {
    const line = chunk.replace(/^[\r\n]+/, '')
    if (!line.trim()) continue
    const [
      hash,
      shortHash,
      parents,
      authorName,
      authorEmail,
      committerDate,
      authorDate,
      subject,
      refs,
    ] = line.split(FIELD)
    /*
      必须是 40 位十六进制才是真提交。
      提交信息里出现 0x1E（真的允许）时，一条记录会被切成两段，
      第二段仍带着 `%h%x1f%s%x1f...` 的形状——只判「hash 非空」就会把
      文本残片当成提交混进图里（hash 字段可能是半截 sha，也可能是别的东西）。
      形状校验比任何转义技巧都可靠。
    */
    if (!hash || !/^[0-9a-f]{40}$/i.test(hash)) continue
    const date = committerDate ?? ''
    entries.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      parents: (parents ?? '').trim() ? parents!.trim().split(/\s+/) : [],
      authorName: authorName ?? '',
      authorEmail: authorEmail ?? '',
      date,
      /** 提交图组件要的两个时间戳 */
      committerDate: date,
      authorDate: authorDate ?? date,
      /** 这个提交属于哪条分支：本视图只看一条线，所以就是它 */
      branch,
      subject: subject ?? '',
      refs: (refs ?? '')
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean),
    })
  }
  return entries
}

export async function getLog(path: string, options: LogOptions = {}): Promise<GitLogEntry[]> {
  const scheduler = options.scheduler ?? defaultScheduler
  return scheduler.schedule(path, async () => {
    options.onStart?.()
    const branch = options.branch ?? 'HEAD'
    const args = ['log', branch, '-n', String(options.maxCount ?? 200)]
    args.push('--date=iso-strict', PRETTY)
    const result = await probe(args, { cwd: path, timeoutMs: options.timeoutMs })
    if (result.ok) return parseGitLog(result.stdout, branch)

    /*
      「读不到」有两种，必须分开：**空仓库 / 不是仓库**该给空列表（UI 显示
      「还没有提交」），而超时、index.lock、对象损坏、分支不存在这些是**失败**。
      原来一律 `return []`：坏仓库在界面上长得和空仓库一模一样，
      用户看到的是「还没有提交」——和「假绿」同一性质的假话。

      判据用 HEAD 解不解得出来：解得出来说明有提交，那 log 失败就是真失败。
    */
    const head = await probe(['rev-parse', '--verify', '-q', 'HEAD'], {
      cwd: path,
      timeoutMs: options.timeoutMs,
    })
    if (!head.ok) return []

    const error = toGitError(result.result, `读不到 ${branch} 的提交记录`)
    throw new Error(error.message)
  })
}

/**
 * fetch 之后看远程比本地多了什么。只动 refs/remotes/*，不碰工作区。
 * M3 的批量检查更新会复用这个函数。
 *
 * 注意：incoming 用 `HEAD..@{u}`（远程有、本地没有），outgoing 用 `@{u}..HEAD`。
 * 这两个范围写反了会把「本地没推的」当成「要拉的」，面板上就全反了。
 */
export async function analyzeUpdates(path: string, options: LogOptions = {}): Promise<UpdateReport> {
  const scheduler = options.scheduler ?? defaultScheduler
  return scheduler.schedule(path, async () => {
    options.onStart?.()
    const cwd = { cwd: path, timeoutMs: options.timeoutMs, label: options.label ?? 'check' }

    /*
      **先读出当前分支真正跟踪的上游**（`{remote, upstreamRef}` + fetch 前的 `@{u}` SHA）。
      这是整个「改写历史」判决的根：抓哪个 remote、拿哪条 SHA 当基线，都由它决定。
    */
    const facts = await readRepoFacts(path, { timeoutMs: options.timeoutMs })
    if (facts.error) {
      if (facts.error.kind === 'not_a_repo') return emptyReport('not_a_repo')
      if (facts.error.kind === 'missing') return emptyReport('missing')
      return {
        ...emptyReport('error'),
        error: { kind: 'unknown', message: facts.error.message },
      }
    }
    if (!facts.isRepo) return emptyReport('not_a_repo')

    /*
      没有上游时：`@{u}` 解析不出来，结论只能是 no_upstream / no_remote。
      区分两者仍按旧口径（有没有 origin 地址）。

      有 origin 但没配上游时仍保留旧行为——先 fetch 一次 origin：网络不通时
      报 error/network（而不是把断网说成「没有上游」）；网络通才报 no_upstream。
      （已有用例钉住这个归因顺序。）
    */
    if (facts.upstream === null) {
      if (facts.remoteUrl === null) return emptyReport('no_remote')
      const fetched = await fetchWithFallback({
        dir: path,
        url: facts.remoteUrl,
        remote: 'origin',
        preferred: options.preferredTransport ?? null,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        label: cwd.label ?? 'check',
        ...(options.onFetchResolved ? { onResolved: options.onFetchResolved } : {}),
        ...(options.fetchExecutor ? { execute: options.fetchExecutor } : {}),
      })
      if (!fetched.ok) {
        return {
          ...emptyReport('error'),
          error: fetched.error ?? { kind: 'unknown', message: 'fetch 失败' },
        }
      }
      return emptyReport('no_upstream')
    }
    const tracking = trackingFromFacts(facts)
    if (!tracking) return emptyReport('no_upstream')

    /*
      基线的选法收在 `resolveBaseline`（check / inspect / pull 共用一份）：
      待确认告警 > fetch 前本机 `@{u}` > 同作用域数据库基线 > legacy 兜底。
      **必须在 fetch 之前选**——fetch 会就地更新 `@{u}`，之后就问不出旧值了。
    */
    const baseline = resolveBaseline({
      tracking,
      stored: options.storedBaseline ?? null,
      pendingAlert: options.pendingAlert ?? null,
      override: options.baselineOverride ?? null,
      fallbackSha: options.lastUpstreamSha ?? null,
    })
    const upstreamScope = { remote: tracking.remote, upstreamRef: tracking.upstreamRef }

    const localTagsBefore = new Set(await listTags(cwd))

    /*
      **只抓当前分支跟踪的那个 remote**，并映射到它自己的 `refs/remotes/<remote>/*`。
      原来固定抓 origin → 映射 origin：fork 仓库的 `@{u}` 其实是 upstream/main，
      抓 origin 永远看不到上游的新提交，改写闸也就形同虚设。
      `remote === '.'`（上游是本机另一个分支）不联网、不判改写。
    */
    if (tracking.remote !== '.') {
      const remoteUrl =
        (await readRemoteUrl(path, { timeoutMs: options.timeoutMs, remote: tracking.remote })) ??
        tracking.remote
      const fetched = await fetchWithFallback({
        dir: path,
        url: remoteUrl,
        remote: tracking.remote,
        preferred: options.preferredTransport ?? null,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        label: cwd.label ?? 'check',
        ...(options.onFetchResolved ? { onResolved: options.onFetchResolved } : {}),
        ...(options.fetchExecutor ? { execute: options.fetchExecutor } : {}),
      })
      if (!fetched.ok) {
        return {
          ...emptyReport('error'),
          ...upstreamScope,
          baseline,
          error: fetched.error ?? { kind: 'unknown', message: 'fetch 失败' },
        }
      }
    }

    // 领先/落后：一条 `rev-list` 就够，而且它**自己**就能回答「有没有上游」——
    // `HEAD...@{u}` 在上游不存在时直接失败。原来这里先探一次 `@{u}` 再跑 rev-list，
    // 等于为同一件事起两个进程。
    // 区分两类失败：上游不存在（no_upstream，常态）vs 读不出来（error）。
    const counts = await probe(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], cwd)
    if (!counts.ok) {
      const combined = `${counts.result.stderr}\n${counts.result.stdout}`
      if (/unknown revision|no such|does not have a branch|no upstream|ambiguous argument/i.test(combined)) {
        return emptyReport('no_upstream')
      }
      // 探测失败 ≠ 「没有差异」。以前这里把失败当成 ahead/behind 双 null，
      // 三元链一路落到 'up_to_date'，于是把一个**根本没读成功**的仓库
      // 报成「已是最新」且 error 为 null —— 最危险的假绿方向。
      const error = toGitError(counts.result, '读不到本地与远程的差异')
      return { ...emptyReport('error'), ...upstreamScope, baseline, error }
    }

    const parts = counts.stdout.trim().split(/\s+/)
    const ahead = Number(parts[0])
    const behind = Number(parts[1])
    if (!Number.isFinite(ahead) || !Number.isFinite(behind)) {
      return {
        ...emptyReport('error'),
        ...upstreamScope,
        baseline,
        error: {
          kind: 'unknown',
          message: `rev-list 的输出读不懂：${counts.stdout.trim().slice(0, 80)}`,
        },
      }
    }

    // incoming = 远程有本地没有（要拉进来的）；outgoing = 本地有远程没有（还没推的）
    // 直接用 `@{u}`，省掉「先 rev-parse 出上游全名」那一次进程。
    const incoming = await readRange(cwd, 'HEAD..@{u}', 50)
    const outgoing = await readRange(cwd, '@{u}..HEAD', 50)

    // fetch 之后新出现的 tag：本地 refs/tags 里没有的
    const localTagsAfter = new Set(await listTags(cwd))
    const newTags = [...localTagsAfter].filter((t) => !localTagsBefore.has(t))

    // 「推不推荐更新」——用户点名要的那条。此刻 refs 刚被 fetch 刷新过，
    // 所以这是**问过远程之后**的结论（`applyVerdict` 的判据依赖这一点：
    // 拿旧的 refs 去判 force push 会得出错的答案）。
    //
    // 复用：ahead/behind 上面已经算出来了，这里只额外问三件事。
    const upstreamSha = await readUpstreamSha(cwd)
    const baselineSha = baseline?.sha ?? null
    const headIsAncestor = await readIsAncestor(path, 'HEAD', '@{u}', { timeoutMs: options.timeoutMs })
    // 本地是上游的祖先 ⇒ 一定有共同祖先，不必再问一次
    const upstreamIsAncestor =
      headIsAncestor === true
        ? false
        : await readIsAncestor(path, '@{u}', 'HEAD', { timeoutMs: options.timeoutMs })
    const baselineStillPresent = baselineSha
      ? await readIsAncestor(path, baselineSha, '@{u}', { timeoutMs: options.timeoutMs })
      : null
    const recommendation = applyVerdict({
      hasCommonAncestor:
        headIsAncestor === true || upstreamIsAncestor === true
          ? true
          : await readHasCommonAncestor(path, { timeoutMs: options.timeoutMs }),
      headIsAncestor,
      upstreamIsAncestor,
      ahead,
      behind,
      // 作者改写历史的唯一判据：`baselineSha` 那个提交还在新历史里吗
      baselineStillPresent,
    })

    return {
      status: statusFromCounts(ahead, behind),
      ahead,
      behind,
      incoming,
      outgoing,
      tags: newTags,
      recommendation,
      upstreamSha,
      upstreamRemote: upstreamScope.remote,
      upstreamRef: upstreamScope.upstreamRef,
      baseline,
      baselineStillPresent,
      error: null,
    }
  })
}

/** 这次 fetch 之后上游指向的 SHA。落库给下次检查用（判历史改写）。 */
async function readUpstreamSha(cwd: { cwd: string; timeoutMs?: number }): Promise<string | null> {
  const result = await probe(['rev-parse', '--verify', '-q', '@{u}'], cwd)
  const sha = result.ok ? result.stdout.trim() : ''
  return sha.length > 0 ? sha : null
}

/**
 * ahead/behind 两个数字 → 状态。显式比较，不再依赖 null 的假值语义
 * （与 `deriveStatus` 保持一致）。
 */
export function statusFromCounts(ahead: number, behind: number): UpdateStatus {
  if (ahead > 0 && behind > 0) return 'diverged'
  if (behind > 0) return 'behind'
  if (ahead > 0) return 'ahead'
  return 'up_to_date'
}

async function readRange(
  cwd: { cwd: string; timeoutMs?: number },
  range: string,
  max: number,
): Promise<UpdateReportEntry[]> {
  const result = await probe(
    ['log', range, '-n', String(max), '--date=iso-strict', '--pretty=format:%h%x1f%s%x1f%an%x1f%cI'],
    cwd,
  )
  return result.ok ? parseReportEntries(result.stdout) : []
}

function emptyReport(status: UpdateReport['status']): UpdateReport {
  return {
    status,
    ahead: null,
    behind: null,
    incoming: [],
    outgoing: [],
    tags: [],
    // 没读到什么东西的时候，绝不编一条推荐出来
    recommendation: null,
    upstreamSha: null,
    upstreamRemote: null,
    upstreamRef: null,
    baseline: null,
    error: null,
  }
}

async function listTags(cwd: { cwd: string; timeoutMs?: number }): Promise<string[]> {
  const result = await probe(['tag', '--list'], cwd)
  return result.ok
    ? result.stdout
        .split('\n')
        .map((t) => t.trim())
        .filter(Boolean)
    : []
}

function parseReportEntries(raw: string): UpdateReportEntry[] {
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [shortHash = '', subject = '', author = '', date = ''] = line.split('\x1f')
      return { shortHash, subject, author, date }
    })
}
