import {
  Scheduler,
  analyzeUpdates,
  getLog,
  getRepoStatus,
  getRepoStatuses,
  pullRepo,
  readReadme,
  readRemoteUrl,
  readRepoFacts,
  readWorktree,
  scanDirectory,
  type FetchExecutor,
  type RemoteTransport,
  type RepoFacts,
  type RepoStatus,
  type ScanResult,
  type UpstreamBaseline,
} from '@git-nest/core/git'
import type { RewriteAlert } from '@git-nest/core'
import type { DB } from '../db/index.ts'
import { readSettings } from './settings.ts'
import {
  readBaseline,
  readPendingAlert,
} from '../repos/repo-state.ts'
import { preferredTransport, rememberTransport } from '../repos/transports.ts'

export { analyzeUpdates, getLog, getRepoStatus, pullRepo, readReadme }
export { README_MAX_BYTES, README_FULL_MAX_BYTES } from '@git-nest/core'
export type { UpdateReport } from '@git-nest/core/git'

/**
 * git 层在 server 侧的统一入口。
 *
 * 超时与并发上限来自设置表（可在设置页改），所以每次调用现读一次——
 * 本地工具，没有值得缓存的东西。
 */

/**
 * 两条队列：本地只读一条、联网一条。
 *
 * ## 为什么要拆（实测踩过）
 *
 * 原来所有 git 操作共用一个 scheduler：启动 30 秒后 auto-fetch 对全部仓库跑
 * `git fetch`，网络差时每个 fetch 挂满 120 秒超时才被掐死，几个并发槽全被占死——
 * 此时用户点开项目，**只读本地**的 `git status` 也只能排队，前端就是永远的
 * 「正在读 git 状态…」，几分钟后才出结果。读状态是毫秒到秒级的本地操作，
 * 不该给联网操作陪葬。
 *
 * ## 分工
 *
 * - `readScheduler`：status（full/lean）、log、scan、remoteUrl、facts——
 *   全是本地只读命令。并发写死 8：**不**读设置表，设置页那个 concurrency
 *   管的是联网档；本地读快而轻，槽位给足就不会堵。
 * - `netScheduler`：analyze（fetch）、pull——联网档，并发上限用设置表的
 *   `concurrency`（默认 4），每次调用现读一次，改设置立即生效。
 *
 * ## 「同仓库串行」这条不变量还在不在
 *
 * - analyze（fetch）只写 `refs/remotes/*` 与 FETCH_HEAD（逐 ref 原子换名），
 *   与同仓库的本地读并发是安全的，所以**不占读队列**。
 * - pull 不一样：fast-forward 时短暂持 index.lock 写工作区，同仓库并发跑
 *   `git status` 会撞「Unable to create index.lock」。所以 pull **两条队列都
 *   登记**：netScheduler 排队干活，同时在 readScheduler 挂一把同 key 的闸门，
 *   让之后才到的同仓库读排在它后面。拆分前单队列天然保证的顺序
 *   （先开始的读先跑完，pull 等它们）现在由这把闸门保住。
 *
 * 残留的窗口要说诚实：闸门拦的是「pull 之后才到的读」；恰好**先于** pull 开始、
 * 又慢到横跨整个 fetch 阶段的读，理论上仍可能与 pull 的 merge 步重叠——
 * 那种情况下 git 报的是 index.lock 忙（一次可重读的错误），不是数据损坏。
 */
let readScheduler = new Scheduler({ concurrency: 8 })
let netScheduler = new Scheduler({ concurrency: 4 })

/** 换 scheduler 实例（测试注入用）。两个槽位注同一个实例：测试里的包装要看得见所有 schedule。 */
export function useScheduler(next: Scheduler): void {
  readScheduler = next
  netScheduler = next
}

/** 状态短缓存：列表页一次要问十几个仓库，同一次渲染不该重复跑 git */
const STATUS_TTL_MS = 3_000

/**
 * 列表页的缓存单独一份，**不能**和详情页共用。
 *
 * 两档读的东西不一样：lean 档的 `dirty` 恒为 false、`lastCommit` 恒为 null
 * （列表页根本不显示它们）。要是混进同一个 Map，详情页在 3 秒窗口内就会拿到
 * 一份「没有脏标记」的状态——而脏标记正是 `pull` 的安全闸。宁可多存一份，
 * 也不要一个会骗人的缓存。
 *
 * lean 档本身足够便宜，TTL 给短一点，列表数字更新得更快。
 */
const LEAN_TTL_MS = 1_500
const statusCache = new Map<string, { at: number; value: RepoStatus }>()
const leanCache = new Map<string, { at: number; value: RepoStatus }>()

let db: DB | null = null

export function bindSettings(database: DB): void {
  db = database
  netScheduler.setLimit(readSettings(database).concurrency)
}

function current() {
  if (!db) return { gitTimeoutMs: 120_000, concurrency: 4 }
  return readSettings(db)
}

/** 单仓库的完整状态（详情页、pull 前置检查用）。带脏标记与最后提交，**不便宜**。 */
export async function repoStatus(
  path: string,
  options: { fresh?: boolean; projectId?: number } = {},
): Promise<RepoStatus> {
  const { gitTimeoutMs } = current()

  // 上次检查时上游指向哪 —— full 档算「推不推荐更新」要用它判「作者改写历史」。
  // 读不出来（没同步过、或那次读不到上游）就当没有：宁可判不出，不要瞎判。
  const hasProject = options.projectId !== undefined && db !== null
  const storedBaseline = hasProject ? readBaseline(db!, options.projectId!) : null
  const pendingAlert = hasProject ? readPendingAlert(db!, options.projectId!) : null
  const read = () =>
    getRepoStatus(path, {
      timeoutMs: gitTimeoutMs,
      scheduler: readScheduler,
      profile: 'full',
      storedBaseline,
      pendingAlert,
      label: 'status',
    })

  if (options.fresh) {
    statusCache.delete(path)
    return read()
  }
  const hit = statusCache.get(path)
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.value

  const value = await read()
  statusCache.set(path, { at: Date.now(), value })
  return value
}

/**
 * 列表页的批量状态：**lean 档**。
 *
 * 列表那一列只画分支、↑↓ 和一句话状态，不显示未提交改动、也不显示最后提交
 * （`StatusCell` 里那两处都是详情页才用）。所以这里不读工作区、不读对象，
 * 每仓库只剩 1 条 git 命令（算 ahead/behind），其余走 pure-JS 的 isomorphic-git。
 *
 * 返回的 `dirty` / `dirtyCount` / `lastCommit` **没有意义**，别拿去判安全性——
 * 要那个就调 `repoStatus`（full 档）。
 */
export async function repoStatusesLean(paths: string[]): Promise<RepoStatus[]> {
  const { gitTimeoutMs } = current()

  const now = Date.now()
  const fresh = paths.filter((p) => {
    const hit = leanCache.get(p)
    return !(hit && now - hit.at < LEAN_TTL_MS)
  })
  if (fresh.length > 0) {
    const results = await getRepoStatuses(fresh, {
      timeoutMs: gitTimeoutMs,
      scheduler: readScheduler,
      profile: 'lean',
    })
    for (const status of results) leanCache.set(status.path, { at: Date.now(), value: status })
  }

  return paths.map((p) => leanCache.get(p)?.value ?? unreadableStatus(p))
}

/**
 * 只读工作区的「脏不脏」——**给列表里 attention=ready 的行做更新前提醒**。
 *
 * 为什么单开一条路，而不是让列表整体走 full：
 * - 列表的 lean 档故意不读工作区（每仓库省 1 条命令，100 个仓库省 100 条）；
 * - 只有 `ready` 的行才需要知道「点更新会不会被脏工作区跳过」；
 * - 这里每仓库只跑 1 条 `git status --porcelain`，与 lean 的 2 条相比仍便宜。
 *
 * 读不出来的仓库返回 null（未知），前端按「不知道」处理，不硬拦——
 * 未知不等于干净，也不等于脏；真正的安全闸仍在 `pullRepo` 的 preflight。
 */
export interface WorktreeFlag {
  dirty: boolean
  dirtyCount: number
  dirtyTracked: number
  dirtyUntracked: number
}

export async function repoWorktreeFlags(paths: string[]): Promise<(WorktreeFlag | null)[]> {
  const { gitTimeoutMs } = current()
  return Promise.all(
    paths.map((p) =>
      readScheduler.schedule(p, async () => {
        const facts = await readWorktree(p, { timeoutMs: gitTimeoutMs, label: 'status' })
        if (!facts) return null
        return {
          dirty: facts.dirty,
          dirtyCount: facts.changeCount,
          dirtyTracked: facts.trackedChanges,
          dirtyUntracked: facts.untrackedFiles,
        }
      }),
    ),
  )
}

/** 缓存被清掉、又来不及重查时的兜底状态：说清「没读出来」，而不是崩掉。 */
function unreadableStatus(path: string): RepoStatus {
  return {
    path,
    checkedAt: new Date().toISOString(),
    isRepo: false,
    branch: null,
    detached: false,
    dirty: false,
    dirtyCount: 0,
    dirtyTracked: 0,
    dirtyUntracked: 0,
    upstream: null,
    upstreamGone: false,
    ahead: null,
    behind: null,
    remoteUrl: null,
    lastCommit: null,
    recommendation: null,
    status: 'error',
    error: { kind: 'unknown', message: '状态没读出来，重试一次' },
  }
}

/**
 * 读完状态想知道「刚才那条路要拉什么」时用这个。
 *
 * 判改写的基线由 server 传进来：优先 `pendingAlert`（待确认告警里的旧基线）、
 * 其次 `storedBaseline`（带 remote/upstreamRef 作用域）。core 不认识数据库，
 * 作用域解析见 core 的 `upstream.ts`。`lastUpstreamSha` 只留给旧调用方兜底。
 *
 * `onStart` 在**真正拿到并发许可、开始跑**的那一刻回调：批量检查一次把几百个仓库
 * 交出去，界面上不该在那一刻就把几百行标成「检查中」。
 */
export async function analyze(
  path: string,
  options: {
    lastUpstreamSha?: string | null
    storedBaseline?: UpstreamBaseline | null
    pendingAlert?: RewriteAlert | null
    baselineOverride?: UpstreamBaseline | null
    label?: string
    onStart?: () => void
    /**
     * 清单里这个项目的 id。给了它才会按项目换传输方式并记住结论
     * （core 不认识数据库，`project_transports` 的读写只在这一层）。
     * 扫描预览那类「还不是项目」的调用方不传，行为与改造前一致。
     */
    projectId?: number
    /**
     * 换掉「真的去跑 fetch」那一层（测试接缝，见 core 的 `FetchExecutor`）。
     * 只在测试里用：让「读结论 → 先试那条 → 把走通的记回去」这条链
     * 不依赖真实网络也能验。生产路径不传，一律跑真 git。
     */
    fetchExecutor?: FetchExecutor
  } = {},
) {
  const { gitTimeoutMs } = current()
  netScheduler.setLimit(current().concurrency)
  const transports = transportSession(options.projectId)

  const report = await analyzeUpdates(path, {
    timeoutMs: gitTimeoutMs,
    scheduler: netScheduler,
    lastUpstreamSha: options.lastUpstreamSha ?? null,
    ...(options.storedBaseline !== undefined ? { storedBaseline: options.storedBaseline } : {}),
    ...(options.pendingAlert !== undefined ? { pendingAlert: options.pendingAlert } : {}),
    ...(options.baselineOverride !== undefined ? { baselineOverride: options.baselineOverride } : {}),
    preferredTransport: transports.preferred,
    label: options.label ?? 'check',
    ...(options.onStart ? { onStart: options.onStart } : {}),
    // 本次真的跑通了哪条路：core 只负责上报，落库在这一层
    onFetchResolved: transports.resolved,
    ...(options.fetchExecutor ? { fetchExecutor: options.fetchExecutor } : {}),
  })

  transports.remember()
  return report
}

/**
 * 一次「取远程事实」的传输方式会话：开工前读上次走通的那条，收工时把这次走通的记下来。
 *
 * 为什么收成一个小对象、且**由回调落库**：`analyzeUpdates` / `pullRepo` 都可能
 * 失败或提前返回（没有远程、没有上游、工作区脏…），那些路径都不该留下结论；
 * 而「真的 fetch 成功了」这件事只有 core 知道。让 core 在成功那一刻回调一次，
 * 落库就只发生在**确实走通了**的时候，也不必为取那个返回值去改两个函数的返回形状。
 *
 * 没有 `projectId`（或还没 bindSettings）时给的是**空会话**：不读也不写，
 * core 按地址本身的形式先试——和改造前完全一样。
 */
function transportSession(projectId?: number): {
  preferred: RemoteTransport | null
  resolved: (transport: RemoteTransport) => void
  remember: () => void
} {
  if (projectId === undefined || !db) {
    return { preferred: null, resolved: () => {}, remember: () => {} }
  }
  // db 是模块级可变量，收窄不进这个闭包；真值在调用时已经由上面那次判断保证过
  const database = db
  let resolved: RemoteTransport | null = null
  return {
    preferred: preferredTransport(database, projectId),
    resolved: (transport) => {
      resolved = transport
    },
    remember: () => {
      if (resolved) rememberTransport(database, projectId, resolved)
    },
  }
}

/**
 * 唯一的更新入口（`--ff-only`）。
 *
 * 基线由 server 传进来（`pendingAlert` / `storedBaseline`），pull 会在动手前先
 * fetch 当前上游 remote + 比基线：调用方手上那道闸读的是**上次检查的结论**，
 * 而「检查」到「点更新」之间作者可能刚好 force push——那正是「本地看不出被改写、
 * git 自己会安静快进」的场景。基线必须在 fetch 之前选，所以这一步得由 pull 自己
 * （先 fetch、再比、最后才动工作区）做；发现改写时返回 `rewrite` 种子供落告警。
 *
 * `projectId` 只为传输方式：基线闸那一次 fetch 也取远程事实，同样该按项目换路；
 * 记结论的口径与 `analyze` 一致（同一个 `transportSession`）。
 */
export async function pull(
  path: string,
  options: {
    projectId?: number
    lastUpstreamSha?: string | null
    storedBaseline?: UpstreamBaseline | null
    pendingAlert?: RewriteAlert | null
  } = {},
) {
  const { gitTimeoutMs } = current()
  netScheduler.setLimit(current().concurrency)
  const projectId = options.projectId
  const transports = transportSession(projectId)

  // 两条队列都登记（见文件头「同仓库串行」那节）：netScheduler 排队干活，
  // 读队列里同 key 的闸门让**之后才到**的同仓库读排在这次 pull 后面。
  const run = pullRepo(path, {
    timeoutMs: gitTimeoutMs,
    scheduler: netScheduler,
    lastUpstreamSha: options.lastUpstreamSha ?? null,
    ...(options.storedBaseline !== undefined ? { storedBaseline: options.storedBaseline } : {}),
    ...(options.pendingAlert !== undefined ? { pendingAlert: options.pendingAlert } : {}),
    preferredTransport: transports.preferred,
    onFetchResolved: transports.resolved,
  })
  const gated = readScheduler.schedule(path, () => run.then(() => undefined, () => undefined))
  // 经由闸门返回：前面如果有同仓库的读，等它们跑完这次 pull 才算完——
  // 拆分前单队列天然保证的顺序。
  await gated

  transports.remember()
  return run
}

/**
 * 当前分支的提交记录。
 *
 * 一阶段界面不再显示提交图（见 `routes/git.ts` 里 `/log` 的注释），但这个取数
 * 留着：二阶段 Agent 解析仓库时要用，且测试已覆盖。留着不等于要显示。
 */
export function repoLog(path: string, max: number, branch = 'HEAD') {
  const { gitTimeoutMs } = current()
  return getLog(path, { maxCount: max, branch, timeoutMs: gitTimeoutMs, scheduler: readScheduler })
}

/**
 * 扫目录：同样必须走读队列，否则扫描会绕开并发上限。
 * `maxResults` 由调用方（路由）显式给，值来自 core 的 `MAX_SCAN_RESULTS`。
 */
export function scan(
  dir: string,
  options: { maxDepth?: number; maxResults?: number; trackedPaths?: Iterable<string> },
): Promise<ScanResult> {
  const { gitTimeoutMs } = current()
  return scanDirectory(dir, {
    maxDepth: options.maxDepth,
    maxResults: options.maxResults,
    trackedPaths: options.trackedPaths,
    timeoutMs: gitTimeoutMs,
    scheduler: readScheduler,
  })
}

/**
 * 读 origin 地址（`git remote get-url origin` = **git 真正会用的那个地址**，
 * 会套用 `url.<base>.insteadOf`；扫描预览、添加项目、批量导入三处统一用它，
 * 所以预览里看到的地址就是入库后那条记录的地址）。
 *
 * 排队**只在这一层做**：调用 core 的**纯实现** `readRemoteUrl`，而不是那个自带
 * `scheduler.schedule` 的外壳 `getRemoteUrl` —— 两处都排队就是「同一个 key 的
 * schedule 里再 schedule」，直接自锁。core 那边现在已经把这两件事拆成两个函数，
 * 这条约定不再靠「谁忘了传 scheduler」来维持。
 */
export function getRemoteUrl(path: string): Promise<string | null> {
  const { gitTimeoutMs } = current()
  return readScheduler.schedule(path, () => readRemoteUrl(path, { timeoutMs: gitTimeoutMs }))
}

/**
 * 只读仓库元信息（分支 / HEAD / 上游 / origin 地址）：走 isomorphic-git，**一条
 * git 进程都不起**（实测 0.5–3ms）。
 *
 * 给「只想知道是不是仓库、当前分支叫什么」的调用方用——那两条本来就在这份事实里，
 * 没必要为此跑一次完整状态读取（`/projects/:id/log` 原来就是这么干的：
 * full + fresh 档，3–4 条进程只为两个字段）。
 */
export function repoFacts(path: string): Promise<RepoFacts> {
  const { gitTimeoutMs } = current()
  return readScheduler.schedule(path, () => readRepoFacts(path, { timeoutMs: gitTimeoutMs }))
}

export function clearStatusCache(): void {
  statusCache.clear()
  leanCache.clear()
}
