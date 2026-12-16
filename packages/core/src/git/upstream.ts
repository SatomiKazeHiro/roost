/**
 * 「当前分支跟的是谁」与「这次判改写该拿哪条基线」的**唯一解析器**。
 *
 * 之前 check / inspect / pull 三处各写一套：
 * - check 与 inspect 信数据库里的旧 SHA（甚至只认 `origin` 这个 remote）；
 * - pull 信 fetch 前本机的 `@{u}`；
 * 于是切分支误报、fork 抓错 remote、告警下一轮自清，三处还会给出相反的结论。
 *
 * 现在统一成两步：
 * 1. 从仓库配置读出当前分支的上游 **作用域** `{ remote, upstreamRef }`（`upstreamRef`
 *    是远程分支身份 `refs/heads/<branch>`）与本机 `@{u}` 的 SHA；
 * 2. 按固定优先级选基线——
 *    ① 显式覆盖（用户点「我已确认，继续」时，拿告警观察到的上游）；
 *    ② **待确认告警**里记的旧基线（前提：作用域与当前分支一致——告警不会自清，
 *       也不会把旧分支的基线拿去问新分支）；
 *    ③ fetch 前本机 `@{u}` 的旧值（天然属于当前这条线）；
 *    ④ 数据库里作用域一致的旧基线（本机 ref 读不出来时兜底）；
 *    ⑤ 调用方传的 legacy SHA（只给旧调用方/测试兜底，没有作用域）。
 *
 * `remote === '.'`（上游是本机另一个分支）不联网、不判「作者改写」：返回 null。
 */
import type { RepoFacts } from './inspect/types.ts'
import type {
  UpstreamAlertLike,
  UpstreamBaseline,
  UpstreamScope,
  UpstreamTracking,
} from './types.ts'

export interface BaselineSources {
  tracking: UpstreamTracking | null
  /** 数据库里按作用域存的基线 */
  stored?: UpstreamBaseline | null
  /** 待确认的改写告警（只提供旧基线；是否解除不归这里管） */
  pendingAlert?: UpstreamAlertLike | null
  /** 用户确认时显式指定的新基线（优先级最高） */
  override?: UpstreamBaseline | null
  /** 老调用方传进来的无作用域 SHA（只在前面都选不出时兜底） */
  fallbackSha?: string | null
  /**
   * 是否优先采用 `tracking.upstreamSha`（fetch 前的本机 `@{u}`）。
   * - check / pull：true（fetch 前读，fetch 后才知道有没有被改写）；
   * - inspect（只读即时状态）：false——本机当前的 `@{u}` 就是它自己，
   *   拿它当基线必然「还在」，没有信息量；只看告警/数据库里真正不同的旧基线。
   */
  preferLocal?: boolean
}

/** 从 RepoFacts 提取当前上游作用域；没配上游（或读失败）返回 null。 */
export function trackingFromFacts(
  facts: Pick<
    RepoFacts,
    'upstream' | 'upstreamRemote' | 'upstreamBranch' | 'upstreamRef' | 'upstreamSha'
  >,
): UpstreamTracking | null {
  if (
    facts.upstream === null ||
    facts.upstreamRemote === null ||
    facts.upstreamBranch === null ||
    facts.upstreamRef === null
  ) {
    return null
  }
  return {
    remote: facts.upstreamRemote,
    upstreamRef: facts.upstreamRef,
    upstreamBranch: facts.upstreamBranch,
    upstreamSha: facts.upstreamSha,
  }
}

/** 两个作用域是不是同一条上游分支（remote 与分支 ref 都相同）。 */
export function sameScope(
  a: Pick<UpstreamScope, 'remote' | 'upstreamRef'>,
  b: Pick<UpstreamScope, 'remote' | 'upstreamRef'>,
): boolean {
  return a.remote === b.remote && a.upstreamRef === b.upstreamRef
}

/**
 * 选基线。返回 null = 没有可用基线（不判 rewritten；正常的 unrelated 仍由
 * `merge-base HEAD @{u}` 判）。
 */
export function resolveBaseline(sources: BaselineSources): UpstreamBaseline | null {
  const { tracking } = sources
  if (!tracking) return null
  // 本地上游分支（remote = '.'）不联网，也谈不上「远程历史被改写」。
  if (tracking.remote === '.') return null

  const scope: UpstreamScope = { remote: tracking.remote, upstreamRef: tracking.upstreamRef }
  const pin = (sha: string | null | undefined): UpstreamBaseline | null =>
    sha && sha.length > 0 ? { ...scope, sha } : null

  // ① 显式覆盖（确认动作）：只在作用域仍与当前分支一致时生效
  if (sources.override && sameScope(sources.override, scope)) {
    return pin(sources.override.sha)
  }

  // ② 待确认告警的旧基线：告警按「项目」持久化，但只有它的作用域仍是当前分支时
  //    才拿来判——否则切分支后又会变成假警报。告警本身不会被这里清掉。
  if (
    sources.pendingAlert &&
    sameScope(sources.pendingAlert, scope) &&
    sources.pendingAlert.baselineSha
  ) {
    return pin(sources.pendingAlert.baselineSha)
  }

  // ③ fetch 前本机 @{u} 的旧值（check / pull）
  if ((sources.preferLocal ?? true) && tracking.upstreamSha) {
    return pin(tracking.upstreamSha)
  }

  // ④ 数据库里作用域一致的旧基线
  if (sources.stored && sameScope(sources.stored, scope)) {
    return pin(sources.stored.sha)
  }

  // ⑤ legacy 无作用域兜底（只给老调用方/测试）
  if (sources.fallbackSha) return pin(sources.fallbackSha)

  return null
}
