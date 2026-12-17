import { useState } from 'react'
import { Link } from 'react-router'
import { AlertTriangle, ChevronDown, Pencil, Trash2 } from 'lucide-react'
import type { ProjectListItem, RepoStatus } from '@git-nest/core'
import { formatRelative } from '@/lib/format'
import {
  UPDATE_PHASE_TONE,
  checkFailureNote,
  checkFailureOf,
  updatePhaseLabel,
  updatePhaseReason,
  updateStateSentence,
  type UpdateState,
} from '@/lib/updateState'
import { useUiStore } from '@/store/ui'
import { AttentionBadge, Diff, type Comparability } from '@/features/status/badges'
import { worktreeNote } from '@/features/status/text'
import { ProjectLogo } from './ProjectLogo'
import { ProjectTypeBadge } from './ProjectTypeBadge'
import folderUrl from '@/assets/folder.svg'

/**
 * 「上次检查」那一格的悬停说明。
 *
 * 这一格显示的时间**来自更早一次成功的检查**（`latestCheck.checkedAt`）——
 * 库里的失败记录不能刷新它，否则断网后点一次检查，清单页反而会显示刚刚确认过的
 * 绿色「已是最新」。而最近一次尝试失败时又必须说出来，不然用户看到的是
 * 「42 分钟前 / 落后 631」配上一片安静，无从知道那是个旧结论。
 *
 * 所以措辞把**两件事分开写**，并点明时间的来源：先说是哪一次尝试失败了、为什么，
 * 再说显示的那个时间是哪一次的。只说「检查失败」会被读成「这一格的时间不可信」
 * 或者「没有数据」，而它其实是**上一次成功的结论仍然有效**。
 */
function checkedCellTitle(p: ProjectListItem): string {
  const failure = checkFailureOf(p.lastAttempt, p.latestCheck)
  if (!failure) return p.latestCheck ? `上次检查结果：${p.latestCheck.status}` : '还没检查过'
  // 「没有一次成功」和「有更早一次成功」是两种事实，指错方向比不说更坏；
  // 措辞与详情卡共用 `checkFailureNote`，两处不会各说各的。
  return checkFailureNote(failure, formatRelative(failure.at))
}

/**
 * 那两个数字有没有可比的对象。**四种情况分开写**，因为它们都回答「有没有依据」，
 * 而依据缺在哪一步完全不同——把 `null` 当 0 就会说出没依据的话
 * （刷新时「同步状态」先显示「一致」那个 bug 就是这么来的；只分出「读没读到」
 * 一种，它会从「读到了但没有上游」这个门回来）。
 */
function comparabilityOf(s: RepoStatus | undefined): Comparability {
  if (!s) return 'reading'
  if (!s.isRepo) return 'unreadable'
  return s.upstream === null ? 'no-upstream' : 'ready'
}

/**
 * 清单里的一行。
 *
 * 一整行可点：桌面软件的清单表是「点哪一行就选中哪一行」，只让名称那几个像素
 * 可点是网页的做法。三列 git 事实（状态 / 同步 / 差异）都是**读服务端算好的值**，
 * 这一层不按 verdict 重算——算的地方只有一个，在服务端。
 */
export function ProjectRow({
  project: p,
  status,
  current,
  onOpen,
  onRemove,
  onUpdate,
  updateOf,
  selected,
  onToggleSelect,
}: {
  project: ProjectListItem
  status: RepoStatus | undefined
  /** 这一行是不是正显示在右边详情栏里的那个 */
  current: boolean
  onOpen: () => void
  onRemove: () => void
  /** 行内「更新」：只更这一个仓库（ff-only）。不传 = 不给更新入口 */
  onUpdate?: (id: number) => void
  /** 这一行当前的更新状态；没有就是「没跑过」 */
  updateOf?: (id: number) => UpdateState | null
  /** 勾选（批量更新的入口）。只有能拉的行才会出现勾选框 */
  selected?: boolean
  onToggleSelect?: (id: number) => void
}) {
  const openEdit = useUiStore((s) => s.openEdit)
  /*
    行内折叠：**默认收着**。展开的是「上次同步时要拉进来的前几条提交」——
    它和「上次检查」那一格来自同一条记录（repo_state），所以时间上对得上。
    展开行的按钮在「差异」格里，不带自己的 onClick 冒泡（整行可点会打开详情栏）。
  */
  const [openCommits, setOpenCommits] = useState(false)
  const commits = p.latestCheck?.incoming ?? []
  // 「还有 N 个」用 behindCount 算：incoming 是被截断过的那几条
  const moreCommits = Math.max(0, (p.latestCheck?.behindCount ?? commits.length) - commits.length)
  // 目录没了：置灰但保留入口，让用户能改路径或移除——不自动消失
  const gone = status?.status === 'missing'
  /*
    最近一次检查失败了吗？**有原因才显示警示**（`missing` / `not_a_repo` 这类状态
    也带着 error，见 `classifyError`，一起照顾到）。标题与警示图标读同一个结果，
    所以不会出现「有警示却没写原因」。
  */
  const checkFailure = checkFailureOf(p.lastAttempt, p.latestCheck)
  /*
    本次会话里这一行的更新结果（只认 apply 任务；check 任务返回 null，见 sync.ts）。
    **跳过/失败的原因要在行内可见**：除了按钮与 title，再渲染紧随其后的 row-detail 行。
  */
  const updateState = updateOf?.(p.id) ?? null
  const updateNotice = updateState && updatePhaseReason(updateState) !== null ? updateState : null
  /*
    **脏工作区门禁**：远端判决 ready，但工作区有改动时，pull 的 preflight 必然跳过；
    所以不能给「更新」按钮/勾选框，状态药丸也不能再说「可更新」。

    列表主状态是 lean 档（不含 dirty）；这里读的是 ProjectsPage 对 ready 行额外查回来的
    `/status/worktree` 结果（已合进 status）。读不出来（未知）时不动手拦——真正的
    安全闸仍在服务端 pull。未知不等于干净，也不等于脏。
  */
  const worktreeBlocked = p.attention === 'ready' && status?.dirty === true
  const blockedHint = worktreeBlocked && status ? worktreeNote(status) : null
  const blockedTitle = worktreeBlocked
    ? `${blockedHint?.title ?? '工作区有改动'}；因此更新会被跳过——先提交或清理改动后再更新。`
    : undefined
  /*
    **待确认改写告警**：上游历史被改写 / 仓库被替换后，更新闸由服务端关着，
    直到用户在详情里点「我已确认，继续」。行内因此不给更新按钮、不给勾选框——
    即使服务端某天把 `attention` 意外算成 ready，这里也兜底排除（告警本身是硬事实）。
  */
  const rewritePending = Boolean(p.rewriteAlert)
  /*
    行内「更新」入口：只有 **attention === ready 且工作区没有改动且没有待确认告警** 才可点。
    本次会话已经有结果时（例如刚更新完 attention 已变 synced），结果本身要保住可见——
    否则「已更新 2 个提交 / 已是最新」只闪一下就消失。此时不再给按钮，只报结果。
  */
  const canUpdate =
    p.attention === 'ready' && !worktreeBlocked && !rewritePending && !p.archived
  /*
    整行 title：目录没了 / 待确认改写各自要指一条下一步。两个都成立时都写上——
    取其一会让用户以为另一件事不存在。没有它们时保持 undefined（不占 title）。
  */
  const rowTitle =
    [
      gone ? '目录不在了。点「编辑资料」可以把它指到新位置。' : null,
      rewritePending
        ? '上游历史被改写或仓库被替换，更新已暂停；打开详情点「我已确认，继续」'
        : null,
      p.archived
        ? '已归档：默认从主列表隐藏、不参与自动/批量检查与更新；可在「编辑资料」里恢复。'
        : null,
      p.paused
        ? '已暂停自动检查：auto-fetch 与默认批量检查会跳过它；仍可手动同步/更新。'
        : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined

  return (
    <>
    <tr
      className={`row-link ${current ? 'row-current' : ''} ${gone ? 'opacity-50' : ''}`}
      title={rowTitle}
      onClick={(e) => {
        /*
          整行可点，但**行里有三个自带行为的元件**：名称链接、编辑、删除。
          点到它们时不能顺带跳走——用户明明在点「删除」，却发现右栏也换了项目，
          那是在跟他抢点击。`closest` 一把排除掉。
        */
        if ((e.target as HTMLElement).closest('button, a, input')) return
        onOpen()
      }}
    >
      {/*
        「仓库」一列把名称与路径并在一起（两行），不是两个列：列宽省下来的
        地方正好给「当前分支」腾位置，而路径本来就是「哪一份」的唯一凭据，
        跟在名字下面比单开一列更好认。
      */}
      <td className="col-select">
        {/*
          批量更新的入口：**只有能拉的行才有勾选框**（attention = ready）。
          给「别拉」「要你决定」的行一个勾选框，等于让人挑一堆点下去必然失败的东西。
          待确认改写同样排除：告警未解除前服务端不会放行更新。
        */}
        {onToggleSelect &&
        p.attention === 'ready' &&
        !worktreeBlocked &&
        !rewritePending &&
        !p.archived ? (
          <input
            type="checkbox"
            className="list-check cursor-pointer"
            checked={selected === true}
            onChange={() => onToggleSelect(p.id)}
            aria-label={`选中 ${p.name}`}
          />
        ) : null}
      </td>

      <td className="col-repo">
        <span className="flex min-w-0 items-start gap-1.5">
          {/*
            这一格原来固定是一枚文件夹图标。**认出 logo 时它就被 logo 顶掉**——
            因为它们是同一件事的两种答案（「这是哪个仓库」），并排放两个图标
            只是在占地方。没认出来就还是那枚文件夹：认不出来是常态。

            默认图用的是 `assets/folder.svg`（32×32，与 logo 同尺寸），不再是 lucide
            的图标——同一格里两种东西长得完全不一样，会显得像两个不同的字段。
          */}
          {p.hasLogo ? (
            <ProjectLogo projectId={p.id} />
          ) : (
            /* 角标要压在图的右下角，所以这一格得是定位容器 */
            <span className="relative shrink-0">
              <img
                src={folderUrl}
                alt=""
                aria-hidden
                width={32}
                height={32}
                className="shrink-0 rounded-[3px]"
              />
              <ProjectTypeBadge type={p.projectType} />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              {/*
                「我自己的」在**清单里不再出现**（原来这里有一枚小人的图标）。
                它不是被丢了：详情页的概览里仍有「身份 · 我自己的」那枚 chip，
                而批量检查跳过谁，检查弹窗顶部会点名说清楚。
              */}
              <Link
                /* 当前这一行：链接指回清单——**再点一次就是反选**（见 `detailPath`）。
                   名字是这一行最显眼的点击目标，它不跟着变的话，
                   用户点名字关不掉、点空白处却关得掉，那才叫怪。 */
                to={current ? '/' : `/projects/${p.id}`}
                aria-current={current ? 'page' : undefined}
                className="min-w-0 cursor-pointer truncate text-[14px] font-semibold text-ink hover:text-accent-ink"
              >
                {p.name}
              </Link>
              {/*
                每仓控制的状态（第 2 批）：暂停 / 归档都必须一眼看得见，
                否则「为什么它没被自动检查」「为什么少了几行」会变成猜谜。
                归档只在打开「显示归档」时才会出现在表里。
              */}
              {p.archived ? (
                <span
                  className="shrink-0 rounded-[2px] border border-line px-1 py-px font-mono text-[10.5px] text-ink-3"
                  title="归档：默认隐藏，不参与自动/批量检查与更新；记录仍保留"
                >
                  已归档
                </span>
              ) : null}
              {p.paused ? (
                <span
                  className="shrink-0 rounded-[2px] border border-line px-1 py-px font-mono text-[10.5px] text-ink-3"
                  title="暂停自动检查：auto-fetch 与默认批量检查跳过；仍可手动同步/更新"
                >
                  已暂停
                </span>
              ) : null}
            </span>
            <span
              className="mt-px block truncate font-mono text-[11.5px] text-ink-3"
              title={p.path}
            >
              {p.path}
            </span>
          </span>
        </span>
      </td>

      <td className="col-branch">
        <span className="block truncate font-mono text-[12px] text-ink-2">
          {status && status.isRepo ? (status.detached ? '游离 HEAD' : (status.branch ?? '—')) : '—'}
        </span>
      </td>

      {/* 状态：读服务端算好的 attention，前端不按 verdict 重算 */}
      <td className="col-attention">
        <AttentionBadge
          attention={p.attention}
          checkedAt={p.latestCheck?.checkedAt ?? null}
          worktreeBlocked={worktreeBlocked}
          {...(blockedTitle ? { worktreeTitle: blockedTitle } : {})}
          rewritePending={rewritePending}
        />
      </td>

      {/*
        差异：两个方向都给。↓ 绿是「远程有新东西」，与状态列的「可更新」对得上。

        **「没有依据」的几种说法也在这里**（正在读 / 读不出来 / 上游被删 / 没配上游）
        ——它们原来住在「同步状态」那一列，那一列按设计文档收掉了
        （5 列：仓库 / 分支 / 状态 / 差异 / 上次检查）。少一列不等于少一句话。
      */}
      <td className="col-delta text-right">
        <span className="inline-flex items-center justify-end gap-1">
          <Diff
            ahead={status?.ahead ?? null}
            behind={status?.behind ?? null}
            upstreamGone={status?.upstreamGone ?? false}
            hasCheck={p.attention !== 'unchecked'}
            comparable={comparabilityOf(status)}
          />
          {/*
            展开「要拉进来的是哪几条」。只有一个**真正有东西可拉**的行才有它：
            没有提交可看的行给一枚展开钮，等于让人点开一个空抽屉。
            `aria-expanded` 让读屏知道这是可展开的（展开后那张 `<tr>` 紧随其后）。
          */}
          {commits.length > 0 ? (
            <button
              type="button"
              aria-expanded={openCommits}
              aria-label={openCommits ? `收起 ${p.name} 要拉进来的提交` : `展开 ${p.name} 要拉进来的提交`}
              title={openCommits ? '收起' : '看看要拉进来的是哪几条'}
              onClick={() => setOpenCommits((v) => !v)}
              className="shrink-0 cursor-pointer rounded-[3px] p-0.5 text-ink-3 hover:bg-paper hover:text-ink"
            >
              <ChevronDown
                size={12}
                aria-hidden
                className={openCommits ? 'rotate-180 transition-transform' : 'transition-transform'}
              />
            </button>
          ) : null}
        </span>
      </td>

      {/*
        「上次检查」这一格。时间来自**最近一次成功的检查**（`latestCheck`），
        而最近一次尝试失败时旁边挂一枚警示——理由见 `checkedCellTitle`。
        警示只在**有归因**时出现（见 `failureReason`）：一枚说不出原因的警示
        只会让人更慌，而它旁边那个时间一点也不假。
      */}
      <td
        className="col-checked truncate text-right font-mono text-[12px] text-ink-3"
        title={checkedCellTitle(p)}
      >
        <span className="inline-flex items-center justify-end gap-1">
          {checkFailure !== null ? (
            <AlertTriangle
              size={12}
              role="img"
              aria-label="最近一次检查失败"
              className="shrink-0 text-signal-bad"
            />
          ) : null}
          {p.latestCheck ? formatRelative(p.latestCheck.checkedAt) : '没查过'}
        </span>
      </td>
      <td className="col-actions">
        <span className="row-actions flex items-center justify-end gap-1">
          {/*
            行内「更新」：**只有真的能拉的行才给按钮**（attention = ready，即判决 safe 且落后）。
            「别拉」「要你决定」那些行了给了按钮也只会失败——那正是弹窗时代那道闸在
            防止的事，现在它挪到了这里。
            单仓库更新没有「批量确认」那一步：它只动一个仓库，而且只 ff-only。
          */}
          {onUpdate && canUpdate ? (
            <UpdateButton
              state={updateState}
              onClick={() => onUpdate(p.id)}
            />
          ) : onUpdate && updateState ? (
            <UpdateResultLabel state={updateState} />
          ) : null}
          <button
            onClick={() => openEdit(p.id)}
            title="编辑资料"
            aria-label={`编辑资料 ${p.name}`}
            className="cursor-pointer rounded-[3px] p-1 text-ink-2 hover:bg-paper hover:text-ink"
          >
            <Pencil size={13} aria-hidden />
          </button>
          <button
            onClick={onRemove}
            title="移到回收站（可恢复；磁盘上的仓库不动）"
            aria-label={`移到回收站 ${p.name}`}
            className="cursor-pointer rounded-[3px] p-1 text-ink-2 hover:bg-paper hover:text-signal-bad"
          >
            <Trash2 size={13} aria-hidden />
          </button>
        </span>
      </td>
    </tr>

    {/*
      更新结果的可见原因行：**跳过与失败不许只躲在 title 里**。
      紧随主行之后（在提交展开行之前），因为它是这一行刚刚发生的结果，不是预览。
      成功 / 已是最新不需要这一行（按钮 / 结果标签 + title 已带完整结果）。
    */}
    {updateNotice ? (
      <tr className="row-detail" data-update-result={updateNotice.phase}>
        <td colSpan={7}>
          <p
            className={`flex items-start gap-1.5 text-[12px] leading-5 ${UPDATE_PHASE_TONE[updateNotice.phase]}`}
            {...(updateNotice.phase === 'failed' ? { role: 'alert' as const } : {})}
          >
            {updateNotice.phase === 'failed' ? (
              <AlertTriangle size={12} aria-hidden className="mt-1 shrink-0" />
            ) : null}
            <span>{updateStateSentence(updateNotice)}</span>
          </p>
        </td>
      </tr>
    ) : null}

    {/*
      展开的那一行：**上次同步时要拉进来的前几条**。
      只读、不可点——它是上面那一行的注解，不是另一条记录。

      「还有 N 个」用 `behindCount - incoming.length` 算（`moreCommits`）：
      `incoming` 是被截断过的那几条，拿它当总数会少报（631 个落后写成「还有 46 个」）。
    */}
    {openCommits && commits.length > 0 ? (
      <tr className="row-detail">
        <td colSpan={7}>
          <div className="flex flex-col gap-1">
            <span className="text-[12px] text-ink-1">
              上次同步时要拉进来的（<span className="text-accent">{formatRelative(p.latestCheck?.checkedAt ?? null)}</span>查的）
            </span>
            <ul className="flex flex-col gap-0.5">
              {commits.map((c) => (
                <li key={c.shortHash} className="flex gap-2 text-[12.5px] pl-2">
                  <span className="w-20 shrink-0 truncate font-mono font-medium text-[11.5px] text-ink-3">
                    {c.shortHash}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ink-2">{c.subject}</span>
                </li>
              ))}
            </ul>
            {moreCommits > 0 ? (
              <span className="text-[12px] text-ink-3">还有 <span className="text-accent">{moreCommits}</span> 个提交</span>
            ) : null}
          </div>
        </td>
      </tr>
    ) : null}
    </>
  )
}

/**
 * 行内那枚「更新」。
 *
 * 文案**只看 phase**（更新 / 更新中… / 已更新 / 已是最新 / 已跳过 / 更新失败），
 * 不再出现「有 text 就算已更新」。完整结果（含原因）放 `title`；跳过与失败的原因
 * 还会在紧随其后的 row-detail 行里可见（见上面 `updateNotice`）。
 * 失败用告警红、跳过用琥珀；两者都不显示「已更新」。
 */
function UpdateButton({
  state,
  onClick,
}: {
  state: UpdateState | null
  onClick: () => void
}) {
  const phase = state?.phase
  const label = phase ? updatePhaseLabel(phase) : '更新'
  const tone = phase ? UPDATE_PHASE_TONE[phase] : 'text-accent'
  return (
    <button
      type="button"
      disabled={phase === 'updating'}
      onClick={onClick}
      title={state ? updateStateSentence(state) : '把这个仓库快进到远程（只做 fast-forward）'}
      data-update-phase={phase ?? 'idle'}
      className={`shrink-0 rounded-[3px] px-1.5 py-0.5 text-[11.5px] ${tone} ${
        phase === 'updating' ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-paper'
      }`}
    >
      {label}
    </button>
  )
}

/**
 * 行本身已经不可更新（attention 不再是 ready），但本次会话还留着它的更新结果。
 * **不给按钮**：按下去没有意义（死控件）；只把结果报出来，原因仍由 row-detail 行承担。
 */
function UpdateResultLabel({ state }: { state: UpdateState }) {
  return (
    <span
      role="status"
      title={updateStateSentence(state)}
      data-update-phase={state.phase}
      className={`shrink-0 rounded-[3px] px-1.5 py-0.5 text-[11.5px] ${UPDATE_PHASE_TONE[state.phase]}`}
    >
      {updatePhaseLabel(state.phase)}
    </span>
  )
}
