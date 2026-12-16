/** git 层的类型。纯数据结构，不依赖 HTTP / UI，server 与未来的 Agent 都能直接用。 */

import type { UpdateRecommendation } from '../types.ts'

export type { UpdateRecommendation, UpdateVerdict } from '../types.ts'

/**
 * 十三种状态。**运行时数组是权威，类型从它推出来。**
 *
 * 为什么要一个数组而不只是联合类型：`UpdateStatus` 是跨层共享的词表——web 的措辞表、
 * server 的「哪次检查算合格」、前端的灰色降级都按它分支。只有类型的话，
 * 「新增一个状态之后哪些地方该跟着改」没有任何运行期的东西可以断言，于是漏改一处
 * 只表现为界面少一句话，编译绿、测试绿。有了这个数组，一条「集合相等」的用例就能钉住它。
 */
export const UPDATE_STATUSES = [
  'up_to_date',
  'behind',
  'ahead',
  'diverged',
  'dirty',
  'no_upstream',
  /** 上游分支已被远程删掉（git 的 upstream:track 报 [gone]） */
  'gone',
  'detached',
  'no_remote',
  'error',
  'missing',
  'not_a_repo',
  'no_commits',
] as const

export type UpdateStatus = (typeof UPDATE_STATUSES)[number]

/**
 * 失败归因，决定 UI 给什么可操作的提示。
 *
 * 同上：运行时数组是权威。server 曾经手抄这九个字面量当 JSON 解码的白名单
 * （见 `repos/projects.ts`），于是加一个 kind 之后旧记录会被判成「没有原因」，
 * 界面只说「没有原因」——现在两边共用这一个数组。
 */
export const GIT_ERROR_KINDS = [
  'missing',
  'not_a_repo',
  /** Windows 路径超过 MAX_PATH，git 进不去 */
  'path_too_long',
  'timeout',
  'auth',
  'network',
  'locked',
  'unknown',
  /**
   * 「取远程事实」这条路本身失败了。
   *
   * 为什么不并进 `network`：`fetch.ts` 要回答的是「**哪条路**通」，
   * 而 `locked`（index.lock 残留）、`path_too_long`、`not_a_repo` 这些
   * 与传输方式毫无关系；把它们当成网络问题，就会为了一个跟网络无关的原因
   * 白跑第二次 fetch。
   */
  'fetch_failed',
] as const

export type GitErrorKind = (typeof GIT_ERROR_KINDS)[number]

export interface GitError {
  kind: GitErrorKind
  message: string
  /** 归因依据的原始 stderr，便于排查 */
  raw?: string
}

export interface GitCommitRef {
  hash: string
  subject: string
  author: string
  date: string
}

export interface RepoStatus {
  path: string
  checkedAt: string
  /** 目录存在且是 git 仓库 */
  isRepo: boolean
  /** 当前分支；detached 时为 null */
  branch: string | null
  detached: boolean
  /** 工作区或暂存区有改动 */
  dirty: boolean
  /** porcelain 输出行数：改动文件数（含未跟踪） */
  dirtyCount: number
  /**
   * 改动里「已跟踪文件被改」的数量。**这些才是更新真会踩到的东西。**
   * 只有 full 档读得到，lean 档恒为 0（那边不读工作区）。
   */
  dirtyTracked: number
  /**
   * 改动里「未跟踪新文件」的数量。绝大多数是构建产物、`.venv`、下载的数据。
   * 只有 full 档读得到，lean 档恒为 0。
   */
  dirtyUntracked: number
  upstream: string | null
  /** 上游分支已被远程删除 */
  upstreamGone: boolean
  ahead: number | null
  behind: number | null
  remoteUrl: string | null
  lastCommit: GitCommitRef | null
  /**
   * 推不推荐更新。**只有 full 档才读**（要问「能不能快进」，是几次进程；
   * 而且它必须先知道有没有共同祖先，那是本地 refs 就够，不必联网）。
   *
   * `lean` 档下恒为 null——清单页的推荐不从这里来，而是从**上次检查**的结果里读
   * （见 `UpdateCheckSummary.recommendation` 的注释）。
   */
  recommendation: UpdateRecommendation | null
  status: UpdateStatus
  error: GitError | null
}

export interface GitLogEntry {
  hash: string
  shortHash: string
  parents: string[]
  authorName: string
  authorEmail: string
  /** committer date（ISO） */
  date: string
  /** 提交图组件要的 committer / author 时间戳 */
  committerDate: string
  authorDate: string
  /** 这个提交属于哪条分支（本视图只看一条线，所以是当前分支名） */
  branch: string
  subject: string
  /** HEAD / main / origin/main / tag: v1.0 之类，逗号分隔的来源 */
  refs: string[]
}

export interface UpdateReportEntry {
  shortHash: string
  subject: string
  author: string
  date: string
}

/**
 * 上游的**作用域**：跟的是哪个 remote、哪条远程分支。
 *
 * 基线 SHA 只对某一条上游分支有意义——在 main 上记的 SHA 拿去问 feature，
 * 答案必然是「不是祖先」。所以判断「作者改写历史」之前，必须先确认
 * `{ remote, upstreamRef }` 与当前分支的 `@{u}` 一致（见 `resolveBaseline`）。
 *
 * `remote === '.'` 表示上游是本机另一个分支：不联网、不做「作者改写」判断。
 */
export interface UpstreamScope {
  remote: string
  /** 远程分支的 ref，例如 `refs/heads/main`（稳定的分支身份，不含 remote 名） */
  upstreamRef: string
}

/** 一条带作用域的基线：上次真的问过远程时，那条上游分支指着哪个提交。 */
export interface UpstreamBaseline extends UpstreamScope {
  sha: string
}

/** 当前分支跟踪的上游（读取时刻的本地事实，fetch 前读出来用于选基线）。 */
export interface UpstreamTracking extends UpstreamScope {
  /** 上游分支短名，例如 `main` / `feature/x` */
  upstreamBranch: string
  /** 读取时刻本地 `@{u}` 指向的 SHA；读不出来为 null */
  upstreamSha: string | null
}

/**
 * 待确认告警与基线判定需要的最小形状（server 从 `rewrite_alerts` 读出来传给 core）。
 * 只留判断必需的两样：是谁、旧基线是什么。
 */
export interface UpstreamAlertLike extends UpstreamScope {
  baselineSha: string | null
}

/** 一次检查更新的结果：fetch 之后本地与远程的差异。 */
export interface UpdateReport {
  status: UpdateStatus
  /** 本地有、远程没有的提交数（还没推上去的） */
  ahead: number | null
  /** 远程有、本地没有的提交数（要拉进来的） */
  behind: number | null
  outgoing: UpdateReportEntry[]
  /** 远程有、本地没有的提交 */
  incoming: UpdateReportEntry[]
  /** fetch 之后新出现的本地 tag */
  tags: string[]
  /**
   * 推不推荐更新。**这是这个软件一阶段最要紧的一条输出**：
   * 它回答「拉了会不会出事」，而不只是「落后几个提交」。
   * 见 `inspect/recommend.ts`。
   */
  recommendation: UpdateRecommendation | null
  /**
   * 这次看到的上游 SHA。要落库，下次检查时拿它判「作者有没有改写历史」——
   * 那是 `rewritten` 唯一的判据（见 `recommend.ts` 文件头的限制说明）。
   */
  upstreamSha: string | null
  /**
   * 当前分支跟踪的上游作用域（`null`/缺省 = 没有上游）。
   * 落库/落告警时与基线一起组成 `{remote, upstreamRef, sha}`。
   */
  upstreamRemote?: string | null
  /** 上游分支 ref，例如 `refs/heads/main` */
  upstreamRef?: string | null
  /**
   * 本次判定实际使用的基线（带作用域）。`null`/缺省 = 没有可用基线，
   * 此时判不出 `rewritten`（但不影响 `unrelated` 与正常分歧判断）。
   */
  baseline?: UpstreamBaseline | null
  /**
   * 本次判定时，基线提交是否还在新上游里（`null` = 没判/读不出来）。
   * 给服务端区分「已确认过的 unrelated 状态延续」与「又换了一次仓库」用。
   */
  baselineStillPresent?: boolean | null
  error: GitError | null
}

/** 一次更新（pull --ff-only）的结果。 */
export type PullOutcome = 'updated' | 'already_up_to_date' | 'skipped' | 'failed'

export interface PullResult {
  outcome: PullOutcome
  /** 本次快进了几个提交 */
  newCommits: number
  status: UpdateStatus
  /** 被跳过时给用户的理由（中文，可直接显示） */
  reason: string | null
  error: GitError | null
  /** 给结果表直接显示的一句话 */
  summary: string
  /**
   * 拉前基线闸发现「上次见过的上游提交已经不在新历史里」。
   * 服务端拿它落一条待确认告警——闸不是只挡这一次，而要持续到用户确认。
   */
  rewrite?: PullRewrite | null
}

/** 拉前基线闸发现的改写：旧基线、新上游、结论。 */
export interface PullRewrite {
  baseline: UpstreamBaseline
  observedSha: string
  verdict: 'rewritten'
}

export interface ScannedRepo {
  dir: string
  name: string
  remoteUrl: string | null
  summary: string | null
  /** README 首段来自哪里：readme / commit / none */
  summarySource: 'readme' | 'commit' | 'none'
  alreadyTracked: boolean
}

export interface ScanResult {
  dir: string
  found: ScannedRepo[]
  /**
   * 这次一共发现多少个仓库目录。没触发上限时等于 `found.length`；
   * 触发时它更大，多出来的那部分没有列进 `found`（见 `truncated`）。
   */
  candidates: number
  /**
   * 是否因为「一次扫描最多列 N 个」而少列了仓库。
   *
   * **必须如实报出去**：扫描是把一棵目录树变成工作量的动作（每个候选都要问两次 git），
   * 悄悄截断等于让用户以为「这个目录下就这么多仓库」——那是假话，
   * 假话比「没扫完，换个更具体的目录」坏得多。
   */
  truncated: boolean
}
