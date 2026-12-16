/**
 * 详情抬头下面那一条**结论**：判决 + 依据 + 理由 + 条件，一处说完。
 *
 * ## 它为什么长这样
 *
 * 这个软件一阶段最要紧的输出是「拉不拉」，所以这里只做**一处强调**：判决。强调的
 * 方式是**一条语气色的细边框 + 同色 20% 的水洗底 + 同色的图标与判决词**——水洗
 * 浅到只是认个语气，不会把「这是结论」喊成「这是状态区」。
 *
 * 图标**走左侧过滤面板同一套**（`@/components/icons` 的注册表）：`可更新 / 已同步 /
 * 不推荐 / 需要确认 / 待检查` 五个桶在左栏、清单、这里长得一样，用户学一次就够。
 * 颜色也从那一套来（`STATUS_ICON_TONE`），不在这里另配一份。
 *
 * **词也一样**：卡顶那个词取自 `ATTENTION_TEXT`（和清单那枚药丸、左栏那一段同一份
 * 词表），不取 `VERDICT_LABEL`。图标、颜色、词、边框色四样因此永远指着同一件事——
 * 判决的锋利度由下面那句理由承担。
 *
 * ## 两块：顶栏只放"状态 + 动作"，其余全是内容
 *
 * 顶栏是**状态**（图标 + 一个词）加上你能对它做的事：**更新**（只有算得出「能干净
 * 快进」时才出现）、**联网同步**、**重读本地状态**。依据（落后多少 / 上游 / 上游
 * 最后提交 / 未提交改动）、理由、条件都在下面。
 *
 * 为什么要把它们分开：状态是**只读的结论**，按钮是**动作**，而"落后 22 个提交"
 * 是**证据**——三件事挤在一行里时，读起来像一串并列的碎片，也让人以为它们是同一层东西。
 *
 * ## 下面那三行各占一个字号，不靠字重凑层次
 *
 * | 行 | 说的是 | 排版 |
 * |---|---|---|
 * | **依据** | 差多少、跟谁比 | 12px，数字与 ref 走等宽 |
 * | **理由** | 为什么是这个判决 | 13px / 1.65，整块里唯一像句子的一行，用正文的 `ink` |
 * | **条件** | 这组依据有多新、周围是什么情况 | 11px，最轻的一档 |
 *
 * 这一块原来三行分别写在 12 / 12.5 / 11.5px 上——**0.5px 的差别眼睛分不出来**，
 * 于是「差多少」「为什么」「什么时候查的」在眼里是同一层，读起来是一串并列的
 * 碎片，最要紧的那句理由也没有比旁边的数字重半分。
 *
 * 行距只有 4px：三行都在解释顶栏那一个判决，是**一块**东西。拉开行距会把它们
 * 拆成三块互不相干的说明，反而要多花一次眼神去拼。
 *
 * ## 删掉了什么（以及为什么）
 *
 * - **全饱和的整块底色**：绿色铺满一张卡会把"这是结论"喊成"这是状态区"——拒绝的
 *   是那种铺满，不是底色本身；现在这层是**同色 20% 的水洗**（`color-mix` 取
 *   `currentColor`），能认出语气，又留得住正文的对比度。红色同理。
 * - **把「落后远程」当主语**：有判决时，要被扫到的是 `↓22` 那个数字，「落后远程」退成
 *   它的标签（12px 灰、和数字贴在一起）。没判决时（`目录不在了` / `读不出状态`）反过来
 *   ——它就是那一行唯一该说的话，一个字都不能省；省掉，剩下就只有一句"点联网同步问
 *   一次远程"，而那个目录根本不在。
 * - **「…查的。数字来自上次检查 fetch 到的…」那一整句方法论**：它把上一条已经说过的
 *   数字又说了一遍，还占着三行最小号的字。现在可见的只有一个时间点（`27 分钟前联网
 *   查的`），整句挪进 `title`。**限定语没有丢**——「没联网确认」那层限定本来就写在
 *   状态词里（`textFor`），而陈旧的时间点自己就写着 1 天前。
 * - **理由里那些上面已经说过的东西**：不用动时的「已是最新，没有要拉的。」、能快进
 *   时的「到远程的 22 个提交」。这两句都由 `text.ts` 的 `reasonFor()` 一处决定
 *   （判据是数据，不是匹配文案）。
 *
 * ## 三枚按钮不能合并
 *
 * | | 更新 | 联网同步 | 重读本地状态 |
 * |---|---|---|---|
 * | 接口 | `POST /updates/apply`（只这一个 id） | `POST /updates/check`（只这一个 id） | `GET /projects/:id/status?fresh=true` |
 * | 联网 | **会**（pull 自己先 fetch） | **会** fetch（只动 `refs/remotes/*`） | **绝不** |
 * | 改什么 | **写工作区**（`pull --ff-only`） | 写 `repo_state`：落后数 / 判决 / 要拉的提交 | 只重读本机 git（分支 / 脏 / 本地 refs） |
 * | 什么时候有 | 只有 `canPull`（能干净快进）且**没有待确认改写告警**时才出现；本次会话有更新结果时按钮留下显示结果态 | 一直有 | 一直有 |
 *
 * 前两枚的区别不是"联网的强度"，而是**动不动你的文件**：联网同步只问远程、只写库，
 * 你随时点都安全；更新会改工作区，所以它只在算得出「不破坏本地仓库」时可点
 * （判据 `canPull`：判决 safe 且确实落后）；跑出结果后按钮留下报结果（不可再拉时禁用），
 * 否则「已更新 / 已是最新」只闪一下就没了。三枚都做成一枚的话，用户永远不知道
 * "更新"指的是问远程、重读磁盘，还是把代码拉下来。图标也分开
 * （`ArrowDownToLine` / `Globe` / `RefreshCw`）。
 *
 * **更新不弹确认框**：它只 fast-forward，工作区脏或有改写嫌疑时服务端直接跳过并
 * 说明原因（`refuseReason` + `pull` 的 preflight），不会产生 merge commit。
 * 清单行内那颗「更新」是同一条路。
 *
 * **更新结果与检查失败也要在卡里看得见**：`updateState` 按 phase 渲染按钮文案，并把
 * 完整结果（成功 / 已是最新 / 跳过 / 失败 + 原因）写成一行可见文字——失败用告警红、
 * 跳过用琥珀，不能只藏在 `title` 里。`lastAttempt` 是「最近一次检查尝试」：失败时
 * 在卡里显示归因，但卡片显示的检查时间仍来自 `latestCheck`（不拿失败刷新它）。
 *
 * **待确认改写告警是叠加的一层，不是另一张卡**：`rewriteAlert` 存在时，顶栏换成语气
 * 最重的红色告警词（`待确认：上游历史被改写` / `待确认：上游仓库被替换`），下面多一块
 * `rewrite-alert`：旧基线、当前上游、为什么暂停、确认后果，以及唯一解除入口
 * 「我已确认，继续」。此时**更新按钮收起**（服务端闸关着），联网同步 / 重读仍在；
 * 没有告警时（`null` / 不传）这张卡的每一处行为都与以前一样。
 *
 * **依赖方向**：只往下依赖 `@git-nest/core`、`@/components/ui`、`@/components/icons`、
 * `@/lib/format`、`@/lib/updateState` 与同目录的 `text` / `badges`；不许反向依赖
 * `features/projects` 或 `pages`。
 */
import { AlertTriangle, ArrowDownToLine, Globe, RefreshCw } from 'lucide-react'
import {
  deriveStatus,
  isRemoteCheckStatus,
  type Attention,
  type LastUpdateAttempt,
  type RepoStatus,
  type RewriteAlert,
  type UpdateStatus,
} from '@git-nest/core'
import { Button } from '@/components/ui'
import { Icon, STATUS_ICON_TONE, type IconName } from '@/components/icons'
import { formatRelative } from '@/lib/format'
import {
  UPDATE_PHASE_TONE,
  checkFailureNote,
  checkFailureOf,
  updatePhaseLabel,
  updateStateSentence,
  type UpdateState,
} from '@/lib/updateState'
import { freshnessOf, reasonFor, statusTitle, textFor, worktreeNote } from './text'
import { ATTENTION_TEXT, Delta } from './badges'

/** 五个状态桶。图标注册表里还有「全部仓库」「我自己的」两枚，它们不是状态 */
type StatusIconName = Exclude<IconName, 'all-repositories' | 'mine'>

/**
 * 判决 → 左栏那五个桶里的一员。**这是唯一一处映射**：图标、颜色、边框色都由它决定，
 * 于是「可更新」在左栏、清单、详情抬头长得一模一样。
 *
 * 没有判决（还没联网问过、目录不在了、读不出来）落在 `pending-check`（中性灰）：
 * 那不是"一种结论"，而是"还没有结论"。
 */
function bucketOf(status: RepoStatus): StatusIconName {
  const r = status.recommendation
  if (!r) return 'pending-check'
  switch (r.verdict) {
    case 'safe':
      // safe 且真的能拉 → 可更新；safe 但没东西可拉（已是最新 / 本地领先）→ 已同步
      return r.canPull ? 'updatable' : 'synced'
    case 'rewritten':
    case 'unrelated':
      return 'not-recommended'
    case 'diverged':
      return 'needs-decision'
    default:
      // gone / no_upstream：上游那边有问题，不是"别拉"，给中性的待检查
      return 'pending-check'
  }
}

/**
 * 桶 → 行动分类。**卡顶那个词不再是判决的声音，而是行动分类的声音**——和它头顶
 * 那枚图标、那道边框色、以及清单里同一行的药丸是同一套话（`ATTENTION_TEXT`）。
 *
 * 原来卡顶取的是 `VERDICT_LABEL`，于是 `safe 但没东西可拉` 那一档自相矛盾：
 * 图标是青色的「已同步」勾、清单写「已同步」、卡顶写「可更新」。判决的锋利度没有
 * 丢——`别拉` 那一层风险本来就写在下面那句理由里，而且说得更具体（谁改了历史、
 * 拉了会怎样）。
 */
const BUCKET_ATTENTION: Record<StatusIconName, Attention> = {
  updatable: 'ready',
  synced: 'synced',
  'not-recommended': 'blocked',
  'needs-decision': 'decide',
  'pending-check': 'unchecked',
}

/**
 * 上游 ref：`origin/` 只是「哪台远程」，`main` 才是你在跟的那个分支。
 *
 * 整串一样亮时，眼睛得从头读到尾才知道跟的是哪个分支；把远程那段压灰一档，
 * 落点直接落在分支名上。切在**第一个**斜杠——远程名里不会带斜杠，分支名会
 * （`origin/feature/x` 是 `origin/` + `feature/x`）。没有斜杠的（本地分支配的
 * 本地上游）整串正常显示，不硬拆。
 */
function UpstreamRef({ name }: { name: string }) {
  const cut = name.indexOf('/')
  return (
    <span
      className="font-mono text-[11.5px]"
      title={`跟的上游：${name}。它指向上次 fetch 到的那个远程分支的位置`}
    >
      {cut < 0 ? (
        <span className="text-ink-2">{name}</span>
      ) : (
        <>
          <span className="text-ink-3">{name.slice(0, cut + 1)}</span>
          <span className="text-ink-2">{name.slice(cut + 1)}</span>
        </>
      )}
    </span>
  )
}

/**
 * 待确认改写告警的顶栏主词。
 *
 * `rewritten` 与 `unrelated` **必须分开说**：作者 force push 与删库重建是两件
 * 不同的事，下一步的判断也不同（前者通常还能核对提交，后者等于换了一个仓库）。
 * 两个词都以「待确认：」开头——告诉用户这不是终审结论，而是**等他确认**的暂停态。
 */
function rewriteHeadline(alert: Pick<RewriteAlert, 'verdict'>): string {
  return alert.verdict === 'unrelated' ? '待确认：上游仓库被替换' : '待确认：上游历史被改写'
}

/** 提交 SHA 的短形式（7 位）；完整值放 `title`。 */
function shortSha(sha: string): string {
  return sha.length > 7 ? sha.slice(0, 7) : sha
}

/**
 * 告警所属的上游，写成 `origin/main` 这种一眼能认的形式。
 *
 * `upstreamRef` 是稳定分支身份（`refs/heads/main`，不含 remote），这里只为显示
 * 拼上 remote 名——与 `UpstreamRef` 的 `origin/` 压灰思路一致，但这是告警范围
 * 的说明，不需要拆色。
 */
function rewriteUpstreamLabel(alert: RewriteAlert): string {
  const branch = alert.upstreamRef.replace(/^refs\/heads\//, '')
  if (!alert.remote || alert.remote === '.') return branch
  return branch.startsWith(`${alert.remote}/`) ? branch : `${alert.remote}/${branch}`
}

/**
 * 「为什么暂停更新」——按判决分开说，不能合成一句「上游变了」。
 *
 * 这里的话只解释**为什么不能直接拉**；确认后的后果写在下面那行，两者分开，
 * 因为用户要先知道风险，再决定要不要承担它。
 */
const REWRITE_WHY: Record<RewriteAlert['verdict'], string> = {
  rewritten:
    '上游历史被改写了：上次见过的旧基线提交已经不在远程分支上（作者可能 force push 或回退了）。直接拉会分叉或失败，所以更新已暂停。',
  unrelated:
    '上游仓库被替换了：本地和远程的历史没有共同祖先（作者可能删库重建或整段替换了历史）。直接拉等于换一个仓库，所以更新已暂停。',
}

/**
 * 卡内那块可见的告警：旧基线 / 当前上游 / 为什么暂停 / 确认后会发生什么 /
 * 唯一解除入口「我已确认，继续」。
 *
 * **为什么不是只把顶栏改成红字**：顶栏那个词只说了「待确认」，用户需要看到
 * 「拿什么跟什么比」才敢确认；而确认的后果（基线推进到当前上游、再次改写要
 * 重新确认）必须写在他点按钮之前，不能藏在 title 里。
 *
 * 按钮只在用户点它时调用 `onConfirmRewrite`——卡片渲染、切标签、联网同步都
 * 不会顺带解除告警。
 */
function RewriteAlertBlock({
  alert,
  onConfirmRewrite,
  confirmingRewrite,
}: {
  alert: RewriteAlert
  onConfirmRewrite?: () => void
  confirmingRewrite?: boolean
}) {
  const upstream = rewriteUpstreamLabel(alert)
  return (
    <div
      data-testid="rewrite-alert"
      className="mt-2.5 rounded-[3px] border border-signal-bad/30 bg-panel px-2.5 py-2"
    >
      <p className="flex items-start gap-1.5 text-[12.5px] leading-5 font-medium text-signal-bad">
        <AlertTriangle size={13} aria-hidden className="mt-1 shrink-0" />
        <span>{REWRITE_WHY[alert.verdict]}</span>
      </p>

      {/*
        依据：旧基线（有才给）→ 当前上游 → 跟踪范围 → 首次检测时间。
        提交号走等宽、完整值放 title；`baselineSha=null`（unrelated 且此前没有
        旧基线）时不能编一个出来，直说「没有旧基线」。
      */}
      <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11.5px] leading-4 text-ink-2">
        {alert.baselineSha ? (
          <span>
            旧基线{' '}
            <span className="font-mono text-ink" title={alert.baselineSha}>
              {shortSha(alert.baselineSha)}
            </span>
          </span>
        ) : (
          <span title="这条告警没有记录到旧基线（例如上游仓库被整体替换）：本次直接拿本地历史与当前上游比对">
            没有旧基线可比对
          </span>
        )}
        <span>
          当前上游{' '}
          <span className="font-mono text-ink" title={alert.observedSha}>
            {shortSha(alert.observedSha)}
          </span>
        </span>
        <span title="告警只对这条上游成立；换 remote 或切到别的分支不会把它带过去">
          跟踪 <span className="font-mono text-ink-2">{upstream}</span>
        </span>
        <span title={`第一次检测到这次改写的时间：${alert.detectedAt}`}>
          检测于 {formatRelative(alert.detectedAt)}
        </span>
      </div>

      {/*
        确认的后果**写在按钮之前**，而且按判决分开说：
        - rewritten：基线推进到当前上游，更新入口恢复（若确实落后才可按 ff-only）；
        - unrelated：基线推进、告警解除，但两边历史仍没有共同祖先，git 无法
          fast-forward——不能承诺「更新恢复」，否则又是一句做不到的话。
        也点明自动检查与切分支不会解除它——用户不必反复点「联网同步」等它自己好。
      */}
      <p className="mt-1.5 text-[12px] leading-5 text-ink-2">
        {alert.verdict === 'unrelated' ? (
          <>
            确认后：把当前上游{' '}
            <span className="font-mono text-[11.5px] text-ink" title={alert.observedSha}>
              {shortSha(alert.observedSha)}
            </span>{' '}
            记为新的基线、基线推进到它并解除告警；但本地与当前上游仍没有共同祖先，git 无法
            fast-forward，所以更新仍不会执行（需要你手动处理这个仓库）。自动检查与切分支都不会解除这条告警。
          </>
        ) : (
          <>
            确认后：把当前上游{' '}
            <span className="font-mono text-[11.5px] text-ink" title={alert.observedSha}>
              {shortSha(alert.observedSha)}
            </span>{' '}
            记为新的基线，基线推进到它，更新入口恢复（若确实落后，可按 ff-only
            更新）；如果上游再次被改写，会重新进入待确认。自动检查与切分支都不会解除这条告警。
          </>
        )}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="primary"
          data-testid="confirm-rewrite"
          disabled={confirmingRewrite === true}
          onClick={onConfirmRewrite}
          title="把告警观察到的当前上游视为新基线并重新检查；若上游又改写了 / 没有上游 / 网络失败，告警会保留并说明原因"
        >
          {confirmingRewrite ? '正在确认…' : '我已确认，继续'}
        </Button>
        <span className="text-[11px] leading-4 text-ink-3">
          只有点这里才会解除告警；不确认的话，更新入口一直关着。
        </span>
      </div>
    </div>
  )
}

export function StatusCard({
  status,
  isFetching,
  onRefresh,
  onSync,
  syncing,
  onUpdate,
  updateState,
  lastCheckAt,
  lastCheckStatus,
  lastAttempt,
  rewriteAlert,
  onConfirmRewrite,
  confirmingRewrite,
}: {
  status: RepoStatus | undefined
  isFetching: boolean
  onRefresh: () => void
  /** 联网同步这一个仓库（fetch + 算，会写库） */
  onSync?: () => void
  syncing?: boolean
  /**
   * 更新这一个仓库（`pull --ff-only`，**会写工作区**）。不传 = 不给这个入口。
   *
   * 只在算得出「能干净快进」时才调用方会给：`recommendation.canPull`（判决 safe
   * 且确实落后）。和清单行内那颗「更新」是同一个判据的两种读法——行内读库里的
   * `attention === 'ready'`，这里读现场现算的 recommendation。
   */
  onUpdate?: () => void
  /**
   * 这一次更新跑到哪了（按仓库取，不是全局）；没跑过 / 不是 apply 任务 = null。
   * 四类结果（已更新 / 已是最新 / 已跳过 / 更新失败）都要在卡里可见，见 `UpdateState`。
   */
  updateState?: UpdateState | null
  lastCheckAt: string | null
  lastCheckStatus: UpdateStatus | null
  /**
   * 最近一次检查尝试（不管成败）。失败时显示归因；**不拿它刷新 `lastCheckAt`**
   * （那个时间只来自更早一次成功检查，否则断网后界面会显示刚确认过的绿色结论）。
   */
  lastAttempt?: LastUpdateAttempt | null
  /**
   * 待确认的改写告警（`GET /projects/:id` 带回来的 `rewriteAlert`）。有它时：
   * - 顶栏改走红色告警语义（`not-recommended` 桶）与「待确认：…」主词；
   * - **隐藏更新按钮**（服务端更新闸已关，不给死按钮），联网同步 / 重读仍在；
   * - 卡内渲染可见告警块与唯一解除入口「我已确认，继续」。
   *
   * `null` / 不传 = 没有告警，卡片行为与以前完全一致。
   */
  rewriteAlert?: RewriteAlert | null
  /** 点「我已确认，继续」（唯一解除入口）。不传 = 按钮没有动作（调用方总会传）。 */
  onConfirmRewrite?: () => void
  /** 确认请求进行中：按钮禁用并显示「正在确认…」 */
  confirmingRewrite?: boolean
}) {
  /*
    **读状态的时候要先占住位置。**

    读一次 git 要几个进程 + 磁盘，慢的时候一两秒；而这张卡一出现就把下面的标签栏
    整个推下去 100 来 px。那一下的抖动比等待本身更烦人——它让你以为界面出错了。

    所以这里不是一行字，而是**一个先占住卡片位置的框**：同样的宽度、同样的圆角与
    内边距，高度先按最常见的那一档占住（有判决 + 一句理由，量出来是 120px = 7.5rem）。

    两个刻意的选择：

    - **虚线描边，不是实线**。虚线是这个界面里「这里还没有东西」的说法（`Meta` 的
      placeholder、`EmptyState` 都是虚线）；换成实线灰框，就会先装成一张「没有判决
      的卡」，等真卡片来了再变颜色。
    - **不铺骨架条、不加动画**。全仓的读中状态都是一行等宽灰字（清单 / README /
      项目都是），这里再引入一套跳动的骨架条，等于为了 0.5 秒另开一种视觉语言；
      而静态的它也不会在慢加载里一直闪。

    真实高度会差一档：已同步那种没有理由，矮 26px；「别拉」的长理由会更高。所以
    抖动没有归零，但从「一行字撑成一张卡」降到了几十 px。

    **7.5rem 这个数是量出来的，不是猜的**（有判决 + 一句理由，120px）。它跟着上面
    那张字号表走：哪天改了字号或行高，这里要重量一次——量法就是拿一张最常见的卡
    截图，看像素高度。
  */
  if (!status) {
    return (
      <div
        role="status"
        className="flex min-h-[7.5rem] w-full min-w-0 items-center rounded-[4px] border border-dashed border-line px-3 py-2.5"
      >
        <p className="font-mono text-[12px] text-ink-3">正在读 git 状态…</p>
      </div>
    )
  }

  // server 侧的 latestCheck 只在「真正问到远程」时才非空；这里再用共享判定守一道。
  // 拿不到合格状态就按「从没查过」处理——宁可说不知道，也不说没依据的肯定。
  const hasRemoteCheck = Boolean(lastCheckStatus && isRemoteCheckStatus(lastCheckStatus))
  const freshness = hasRemoteCheck ? freshnessOf({ checkedAt: lastCheckAt }) : 'never'
  /*
    最近一次检查失败了吗？只认 `error.message`（与清单「上次检查」格同一份判据）；
    归因句与时间来源说明也共用 `checkFailureNote`，两处不会各说各的。
  */
  const checkFailure = checkFailureOf(lastAttempt, lastCheckAt ? { checkedAt: lastCheckAt } : null)

  /*
    **不是仓库时不要重算状态。**
    `deriveStatus` 的第一条是「不是仓库就返回 not_a_repo」，而 `missing`（目录不在了）
    与 `error`（读不出来 / 路径过长）在 core 里同样是 `isRepo: false`——重算会把它们
    一起说成「不是 git 仓库」，与同屏顶部的横幅自相矛盾。是仓库才降级 dirty 重算。
  */
  const verdict = status.isRepo
    ? deriveStatus({
        isRepo: true,
        dirty: status.dirty,
        detached: status.detached,
        hasCommits: status.status !== 'no_commits',
        upstream: status.upstream !== null,
        ahead: status.ahead,
        behind: status.behind,
        upstreamGone: status.upstreamGone,
        hasRemote: status.remoteUrl !== null,
        // 这一条要回答的是「跟远程差多少、该不该拉」，所以**脏标记不当主角**：
        // 它只是「拉了会不会踩到你」的一句提醒，退到条件那一行。
        skipDirty: true,
      })
    : status.status

  const detailTitle = statusTitle(
    { ...status, status: verdict },
    { checkedAt: hasRemoteCheck ? lastCheckAt : null },
  )

  /** 状态词（落后远程 / 已是最新 / 目录不在了…）。**没有判决时它就是主行** */
  const statusWord = textFor(verdict, freshness)
  const provenance = detailTitle === statusWord ? '' : detailTitle
  /*
    **待确认改写告警的优先级最高**（DESIGN §13.1：「告警优先于『可更新』：同一仓库
    不能同时展示两个行动；以『待确认』为准」）：

    - 顶栏走红色告警语义（`not-recommended` 桶），主词直接说「待确认：…」；
    - 脏工作区门禁让位：告警在时本来就不给更新入口，再挂一句「有改动，更新会跳过」
      等于把两件不同的事混成同一个行动项；
    - 更新按钮隐藏：服务端更新闸关着，给一个按下去必然被拒的按钮就是死控件。
      联网同步与重读本地状态仍可用（它们不写工作区，也不会解除告警）。
  */
  const alert = rewriteAlert ?? null
  /*
    **脏工作区门禁**：远端判决确实能快进（canPull），但工作区有改动时，pull 的
    preflight 必然跳过。这里不能继续显示「可更新」+ 可点的更新按钮——否则用户点下去
    只会得到一次跳过。改用琥珀色提醒「有改动，更新会跳过」，并把更新按钮收起；
    改动说明仍保留在下面条件行里（已跟踪/未跟踪分开说）。
  */
  const worktreeBlocked = !alert && Boolean(status.recommendation?.canPull && status.dirty)
  const bucket = alert ? 'not-recommended' : worktreeBlocked ? 'needs-decision' : bucketOf(status)
  const tone = STATUS_ICON_TONE[bucket]
  /*
    没有判决时（目录不在了 / 读不出来 / 还没查过）没东西可分类，卡顶就直说那句
    状态词：`目录不在了` 比一个笼统的「待检查」有用得多。

    有告警时卡顶说告警自己的主词（待确认：…），不再说「可更新 / 已同步」，
    也不说「不推荐」——告警不是终审，它只等用户确认。
  */
  const primary = alert
    ? rewriteHeadline(alert)
    : worktreeBlocked
      ? '有改动，更新会跳过'
      : status.recommendation
        ? ATTENTION_TEXT[BUCKET_ATTENTION[bucket]]
        : statusWord
  /*
    「能不能动手」的判据是 `canPull`——判决 safe **且**真的落后。不是「落后 > 0」：
    本地领先、已是最新、上游被删这些都不该给更新按钮；也不能只看判决 safe，
    因为「已是最新」也是 safe。清单行内那颗按钮用的是同一件事的另一份读数
    （`attention === 'ready'`，读库），这里读现场。

    有告警时一律 false：即使现场算出的 recommendation 仍是 safe+canPull（比如告警
    来自库里、状态是旧的），服务端更新闸也会拒绝，界面不能先于服务端放行。
  */
  const canUpdate = !alert && Boolean(status.recommendation?.canPull) && !worktreeBlocked
  /*
    更新按钮与结果的展示口径：
    - `canUpdate` 仍是「现在可点更新」的唯一判据（没有死控件）；
    - 但本次会话已经有更新结果时（例如刚更新完 canPull 已变 false），按钮要留下来
      显示 phase 文案，否则「已更新 / 已是最新」只闪一下就没了；
    - 失败用红色 danger、跳过用中性 ghost（原因行用琥珀），已更新 / 已是最新在不可再拉时
      禁用（它此时是结果，不是动作）；
    - **有告警时不显示更新按钮**（连结果态按钮也不显示）：此刻唯一该点的按钮在告警块里。
      结果行本身仍可见——例如刚才那次 pull 就是因改写被跳过的，那句原因有上下文价值。
  */
  const updateBusy = updateState?.phase === 'updating'
  const updateCanRetry =
    !alert &&
    (canUpdate ||
      (!worktreeBlocked &&
        (updateState?.phase === 'failed' || updateState?.phase === 'skipped')))
  const showUpdate = !alert && onUpdate !== undefined && (canUpdate || updateState != null)
  const updateVariant = updateState?.failed
    ? 'danger'
    : updateState?.phase === 'skipped'
      ? 'ghost'
      : updateCanRetry
        ? 'primary'
        : 'ghost'
  const updateTitle = updateState
    ? updateStateSentence(updateState)
    : '把这一个仓库快进到远程（只做 fast-forward，不产生 merge commit；工作区有改动时会被跳过）'

  /*
    下面三行**按需出现，空行不出空位**。

    `missing` / `不是 git 仓库` 这两个状态下三行全是空的，而原来那个 `mt-2` 的盒子
    照样渲染——卡片底部于是多出 8px 谁也不负责的空白，看起来像少了点东西。
  */
  /*
    什么时候才允许出现「…联网查的」这一格：**只有这张卡正在比较远程的时候**。

    `hasRemoteCheck` 只说明「库里有过一次合格的远程检查」，而那次检查可能属于很久
    以前那个还存在的仓库。目录不在了 / 上游被删了 / 游离 HEAD 之后，那些数字已经不
    适用——把「13 分钟前联网查的」挂在「目录不在了」旁边，读起来像是我刚查过这个目录
    却得出这么个结论。所以再守一道：这次展示的结论本身得是远程比较（`isRemoteCheckStatus`）。
  */
  const checkNote =
    hasRemoteCheck && lastCheckAt && isRemoteCheckStatus(verdict) ? formatRelative(lastCheckAt) : null
  /*
    这一行到底写哪句话——**只有一处决定**：
    - 有告警：不写。原因和后果已经在上面那块告警里说完了；而且现场的
      `recommendation` 可能仍是旧结论（例如「可以直接快进」），写出来会跟
      「更新已暂停」直接打架。
    - 有判决：问 `reasonFor()`。它决定「写不写、写 core 的哪一份」：不用动的那档
      不写，「可以快进」那档换成 core 不带数字的说法（数字上面已经印着了）；
    - 没判决（目录不在了 / 读不出来 / 没上游…）：写 `provenance`，也就是这类状态
      唯一能说的那句解释。它不能借用判决的理由，因为压根没有判决。
  */
  const reasonText = alert
    ? ''
    : worktreeBlocked
      ? '远端可以干净快进，但工作区有改动；现在点更新会被跳过。先提交或清理改动后再更新。'
      : status.recommendation
        ? reasonFor(status.recommendation)
        : provenance
  /*
    **告警在时不说「已是最新」**：本地 HEAD 恰好等于被改写后的上游时，
    `deriveStatus` 仍会算出 up_to_date；把绿色事实挂在「待确认：上游历史被改写」
    旁边，读起来像「其实没事」——这正是告警要防的假绿。数字与上游 ref 照给
    （它们是事实），只把那个「没事」的状态词压掉。
  */
  const hideStatusWord = alert !== null && verdict === 'up_to_date'
  /*
    两个数字**任何时候都不许被省掉**（它们是这一块最该被扫到的东西），所以
    `hasFacts` 除了状态词和 ref，也把 ahead/behind 算进来——万一哪天判决的短标签
    和状态词变成了同一个词，这一行也不至于整块消失。
  */
  const hasFacts =
    (!hideStatusWord && statusWord !== primary) ||
    Boolean(status.behind) ||
    Boolean(status.ahead) ||
    status.upstream !== null
  const hasReason = reasonText !== ''
  const worktreeBase = worktreeNote(status)
  /*
    有改动 + 远端可快进时，把「更新会被跳过」写进可见的条件行——不只靠按钮 title。
    即使不显示更新按钮，用户也能从这一句知道为什么没有更新入口。
  */
  const worktree = worktreeBase && worktreeBlocked
    ? {
        text: `${worktreeBase.text}，更新会跳过`,
        title: `${worktreeBase.title}；因此现在更新会被跳过（先提交或清理改动）`,
      }
    : worktreeBase
  const hasConditions = checkNote !== null || status.lastCommit !== null || worktree !== null
  // 失败行独立于依据 / 理由 / 条件：只有它是空的（目录不在了 / 读不出来）时也要显示
  const hasContent = hasFacts || hasReason || hasConditions || checkFailure !== null

  return (
    /*
      一个盒子，**边框与底色都取语气色**（`border-current` 和 `color-mix` 吃下面那个
      `tone`）：底色是**同色 20% 的水洗**——浅到能认出语气、又不把结论喊成状态区；
      边框 + 浅底 + 图标 + 一个词，四样同色，就是这整块的强调。
    */
    <section
      role="status"
      aria-atomic="true"
      data-testid="status-summary"
      className={`w-full min-w-0 rounded-[4px] border border-current bg-[color-mix(in_srgb,currentColor_10%,transparent)] px-3 py-2.5 ${tone}`}
    >
      {/*
        顶栏：状态（图标 + 一个词）+ 你能对它做的事（更新 / 联网同步 / 重读本地状态）。

        上一版把"落后多少 / 上游 / 上游最后提交 / 未提交改动"也挤在这一行里，于是
        这一行同时承担「结论」和「依据」两件事，读起来像一堆并列的碎片。现在这条线
        只回答"这个仓库现在算哪一档、能不能动手"，依据整块挪到下面。
      */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <Icon name={bucket} size={16} className={`shrink-0 ${tone}`} aria-hidden />
        <span className={`text-[15px] font-medium ${tone}`}>{primary}</span>

        <span className="ml-auto flex shrink-0 items-center gap-1">
          {/*
            **更新**：能干净快进时才出现（`canPull`），不出现禁用态——一个按下去
            只会被服务端跳过的按钮，就是死控件。它是这三枚里唯一**会写工作区**的，
            所以用主按钮的蓝（这个应用里蓝 = 你能点的），另外两枚保持灰。
            顺序：动手的（更新）→ 先问远程的（联网同步）→ 只重读的（重读本地状态）。
          */}
          {showUpdate ? (
            <Button
              size="sm"
              /* 失败那一下要看得出来：蓝底白字说「更新失败」等于没说。红边（danger
                 那档就是鬼影红）和清单行内那颗按钮的做法一致；跳过用中性 ghost。 */
              variant={updateVariant}
              disabled={updateBusy || !updateCanRetry}
              onClick={onUpdate}
              title={updateTitle}
            >
              <ArrowDownToLine size={12} aria-hidden />
              {updateState ? updatePhaseLabel(updateState.phase) : '更新'}
            </Button>
          ) : null}
          {onSync ? (
            <Button
              size="sm"
              disabled={syncing}
              onClick={onSync}
              title="联网 fetch 这个仓库（只动 refs/remotes/*），再重算落后多少、推不推荐更新"
            >
              <Globe size={12} aria-hidden className={syncing ? 'animate-spin' : ''} />
              {syncing ? '同步中…' : '联网同步'}
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={isFetching}
            onClick={onRefresh}
            title="不联网：只重读本机的 git 状态（绕开几秒缓存）。要问远程用左边那个「联网同步」"
          >
            <RefreshCw size={12} aria-hidden className={isFetching ? 'animate-spin' : ''} />
            {isFetching ? '重读中…' : '重读本地状态'}
          </Button>
        </span>
      </div>

      {/*
        **待确认改写告警**：紧贴顶栏、在更新结果与依据之前——它是这张卡此刻
        最该被读到、也唯一需要用户动手的一块。顶栏只说「待确认：…」，这里说清
        拿什么跟什么比、为什么暂停、确认后的后果，以及唯一解除按钮
        「我已确认，继续」。
      */}
      {alert ? (
        <RewriteAlertBlock
          alert={alert}
          onConfirmRewrite={onConfirmRewrite}
          confirmingRewrite={confirmingRewrite}
        />
      ) : null}

      {/*
        **更新结果可见**（不只 title）：成功 / 已是最新 / 跳过 / 失败都写一行；
        跳过用琥珀、失败用告警红，与清单行内那颗按钮 / 原因行同一套颜色。
        更新中不重复这一行（按钮上已经是「更新中…」）。
        有告警时按钮收起，但结果行保留：例如刚才那次 pull 正是因改写被跳过的。
      */}
      {updateState && updateState.phase !== 'updating' ? (
        <p
          data-testid="update-result"
          data-update-phase={updateState.phase}
          className={`mt-1.5 text-[12px] leading-5 ${UPDATE_PHASE_TONE[updateState.phase]}`}
        >
          {updateStateSentence(updateState)}
        </p>
      ) : null}

      {/* 内容：依据 → 理由 → 条件（三个字号，见文件头那张表） */}
      {hasContent ? (
        <div className="mt-2.5 flex flex-col gap-y-1">
          {/*
            最近一次检查失败：**可见地**写在这里，不只放在 title。
            它说的是「哪一次尝试失败、为什么」以及「上面的结论来自更早一次成功」，
            所以显示的时间仍由 `lastCheckAt` 决定——失败不刷新它。
          */}
          {checkFailure ? (
            <p
              data-testid="check-failure"
              className="flex items-start gap-1.5 text-[12.5px] leading-5 font-medium text-signal-bad"
            >
              <AlertTriangle size={13} aria-hidden className="mt-1 shrink-0" />
              <span>{checkFailureNote(checkFailure, formatRelative(checkFailure.at))}</span>
            </p>
          ) : null}

          {/*
            依据。**两组、两种间距**：「落后远程 ↓22」是标签与值，`origin/main` 是
            「跟谁比」——另一件事。原来五样东西等距（gap-x-3）排成一串，读起来像
            五个并列的碎片；而且窄栏换行时，被挤下去的那一样会落到不相干的事实底下。
            现在组内 8px、组间 12px，换行至少按「组」换。
          */}
          {hasFacts ? (
            <div
              className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5"
              title={detailTitle}
            >
              <span className="inline-flex flex-wrap items-baseline gap-x-2">
                {/*
                  状态词只在**和顶栏那个词不同**时出现：顶栏是行动分类（可更新 /
                  已同步 / 不推荐 / 需要确认 / 待检查），这里是 git 的事实（落后远程 /
                  已是最新）。同一个词不写两遍。
                */}
                {!hideStatusWord && statusWord !== primary ? (
                  <span className="text-[12px] text-ink-2">{statusWord}</span>
                ) : null}
                {status.behind ? <Delta n={status.behind} dir="behind" /> : null}
                {status.ahead ? <Delta n={status.ahead} dir="ahead" /> : null}
              </span>
              {status.upstream ? <UpstreamRef name={status.upstream} /> : null}
            </div>
          ) : null}

          {/*
           理由：**整块里唯一按正文排的一句**——13px、行高 1.65、用的是正文的 `ink`
           而不是旁边那两档的 `ink-2`。依据和条件是用来扫的，这一句是要**读**的
           （很多情况下它是「别拉」背后唯一让人停手的说明）。

           这不会把判决喊下去：判决是 15px + 一枚图标 + 全卡唯一的一处颜色，
           三样一起压着；而深色的正文在这个应用里本来就是常态，不是强调手段。
          */}
          {hasReason ? (
            <p className="max-w-[80ch] text-[13px] leading-[1.65] text-ink [overflow-wrap:anywhere]">
              {reasonText}
            </p>
          ) : null}

          {/*
           条件：一个**可能改变答案**的本地事实（工作区里的改动）+ 这组依据有多新
           （上游最后一次提交 / 什么时候联网查的）。**都是「前提」，不是结论**，
           所以整行压在 11px。

           顺序与深浅不是随手定的：工作区那句排第一、并且单独深一档（`ink-2`）。
           判决本身**故意不管脏**（见上面 `skipDirty`），而更新遇到脏工作区会**跳过**
           （`pull.ts` 的 preflight），所以「这次更新可能动不了」只在这里出现——把它
           混在两个时间戳中间、还同一档灰，就等于让它自生自灭。时间戳是来路，
           这句是**提醒**：提醒该配得上更重的那一档。

           它说的也是**具体的**那一类改动，不是「有未提交的改动」这一句笼统话
           （见 `worktreeNote`）：改过的已跟踪文件会被更新踩到，未跟踪的新文件多半
           只是构建产物——两者被同一句话盖住，用户就会觉得这工具在没事拦路。

           第三个时间点是**我们什么时候看的**，不是仓库什么时候变的。这一格原来
           还驮着一整句方法论（为什么要这样算），现在那句话在 `detailTitle` 里，
           鼠标停一下能看全。
          */}
          {hasConditions ? (
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11px] leading-4 text-ink-3">
              {worktree ? (
                <span className="text-ink-2" title={worktree.title}>
                  {worktree.text}
                </span>
              ) : null}
              {status.lastCommit ? (
                <span title="上游分支上最后一个提交距今多久——它就是这次要拉到的终点">
                  上游最后提交 {formatRelative(status.lastCommit.date)}
                </span>
              ) : null}
              {checkNote ? (
                <span title={detailTitle}>{checkNote}联网查的</span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
