import { Eraser, FolderPlus, FolderSearch, ListTodo, RefreshCw } from 'lucide-react'
import { Button, Input } from '@/components/ui'
import { hasFilter, useUiStore } from '@/store/ui'
import { FilterToggle } from './FilterToggle'

/**
 * 清单页的控件行：过滤开关 / 顶部动作 / 批量更新区 / 搜索。
 *
 * **常驻信息（自动检查状态、项目计数、版本）已挪到底部状态栏**
 * （`layouts/StatusBar.tsx`）：这一行只留「现在能做什么」，状态栏放「现在是什么状态」。
 *
 * **这里原来还有第二行**（状态 / 分组 / 排序 三个下拉）。它被删掉了，因为那三件事
 * 各自都有更好的入口：
 *
 * - **状态、分组** → 左栏的过滤面板（那边带计数、点一下筛、再点一下取消）；
 * - **排序** → **表头**（点一下按那一列排、再点翻方向、第三下复位回默认序）。
 *
 * 最后一条是删掉那一行的前提：在表头支持「复位」之前，排序下拉是**唯一**能回到
 * 「默认（按分类）」的入口，所以那一行只能留着。表头三态循环落地之后，它才真的
 * 只是同一件事的第二个入口。
 *
 * 逐个字段订阅 store，而不是 `useUiStore()` 整店订阅——整店订阅会让任何一处
 * 状态变化（比如详情栏折叠）都重渲染这一行。
 */
export function Toolbar({
  onScan,
  onCheckUpdates,
  checking,
  checkError,
  onOpenTasks,
  updatableCount,
  onUpdateAll,
  busy,
  onBatchEdit,
  selection,
}: {
  onScan: () => void
  /**
   * 顶部「检查更新」：走任务式检查（`POST /updates/check` + SSE）。
   * 页面负责调 `sync.syncAll()` 并打开任务中心，这里只把点击交出去。
   */
  onCheckUpdates: () => void
  /**
   * 检查任务进行中：按钮转圈并禁用，避免连点造出多个任务。
   * 同时更新类按钮也暂时禁用——本页只有一条任务进度流（`useSync` 的单槽），
   * 更新任务顶掉检查流会让进度与结束清理失去依据；任务中心仍能看到全部任务。
   */
  checking: boolean
  /** 启动检查失败的原因。必须可见地摆在按钮旁，不能只进 console */
  checkError?: string | null
  /** 打开任务中心（进度 / 取消 / 逐仓结果） */
  onOpenTasks: () => void
  /** 当前筛选里可更新的仓库数：没有勾选也能一键更新全部 */
  updatableCount: number
  onUpdateAll: () => void
  /** 更新（apply）任务进行中：批量按钮与「检查更新」都禁用，进度由勾选区展示 */
  busy: boolean
  /** 打开批量设置（分类 / 标签 / 暂停 / 归档）；有勾选时可用 */
  onBatchEdit: () => void
  /** 勾选之后的动作组；没有勾选就传 null（那一组整块不出现） */
  selection?: {
    count: number
    /** 已选中但不在当前筛选里的个数——选择集跨筛选保留，必须说出来 */
    hiddenCount: number
    /** 已选中且在当前筛选里可更新的个数（「更新选中的」的说明用） */
    selectedUpdatableCount: number
    done: number
    total: number
    summary: Record<string, number> | null
    onRun: () => void
    onClear: () => void
    /** 只清掉不在当前筛选里的已选项；当前筛选里的勾选保留 */
    onClearHidden: () => void
  } | null
}) {
  const filters = useUiStore((s) => s.filters)
  const setQuery = useUiStore((s) => s.setQuery)
  const clearFilters = useUiStore((s) => s.clearFilters)
  const openCreate = useUiStore((s) => s.openCreate)

  const updateAllTitle = checking
    ? `正在检查更新——等这一轮跑完再更新当前筛选里这 ${updatableCount} 个可更新仓库`
    : `更新当前筛选里全部 ${updatableCount} 个可更新的仓库：逐个 ff-only 快进（fast-forward，只动工作区、不产生 merge commit），不碰其它仓库`
  /* 检查与更新互斥：同一页只有一条进度流，新任务顶掉旧流会让进度与结束清理失去依据 */
  const updateDisabled = busy || checking

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-paper px-4 py-2">
      <FilterToggle />

      {/*
        顶部动作。添加 / 扫描仍是纯图标（最常用、图标本身认得出）；「检查更新」与
        「任务」带可见文字：前者取代了原来那枚图标叫「刷新」的 auto-fetch 按钮——
        它现在创建任务、有进度与逐仓结果，也不再和「更新全部」混淆；后者是任务中心
        的入口，纯图标认不出来（docs/REVIEW.md §2）。
      */}
      <Button variant="primary" onClick={openCreate} title="添加项目">
        <FolderPlus size={14} aria-hidden />
      </Button>
      <Button onClick={onScan} title="扫描目录，把本机仓库批量加进清单">
        <FolderSearch size={14} aria-hidden />
      </Button>
      <Button
        className="shrink-0"
        onClick={onCheckUpdates}
        disabled={checking || busy}
        title={
          checking
            ? '正在检查更新——进度与逐仓结果在任务中心里'
            : busy
              ? '正在更新中——等这一轮跑完再检查更新'
              : '联网检查更新：创建一个检查任务（只 fetch 远程引用，不碰工作区）。进度、取消与逐仓结果在任务中心里'
        }
      >
        <RefreshCw size={14} aria-hidden className={checking ? 'animate-spin' : ''} />
        检查更新
      </Button>
      {/*
        检查启动失败必须当场看得见：原来清单页从不渲染 `sync.error`，用户点了
        「刷新」失败后界面一动不动，像没反应。摆在这里（而不是只进 console）。
      */}
      {checkError ? (
        <span role="alert" className="min-w-0 text-[12px] text-signal-bad">
          {checkError}
        </span>
      ) : null}
      <Button
        className="shrink-0"
        onClick={onOpenTasks}
        title="打开任务中心：查看检查 / 更新的进度、取消任务与逐仓结果"
      >
        <ListTodo size={14} aria-hidden />
        任务
      </Button>

      {/*
        **批量更新区**：勾选发生在表格里，动完就在上面，视线不用来回跳。
        按钮与搜索框共用一套尺寸（都是 `h-7`）——高度不一致是工具条最容易看出来
        的毛病，而那套尺寸只有 `Button` 的 `md` 与 `Input` 一处定义。

        两枚更新按钮的主次跟着上下文走（同时提供，但只让「现在最可能的那个」当主按钮）：
        - 有勾选 → 「更新选中的」是主按钮，「更新全部可更新」是次按钮；
        - 没有勾选 → 「更新全部可更新」才是主按钮（100 个可更新不必逐行勾）。
        目标不同，所以两个都保留：一个作用于自己挑的，一个作用于当前筛选里所有可更新的。
      */}
      {selection && selection.count > 0 ? (
        <>
          <span className="shrink-0 font-mono text-[12px] text-ink-2">已选 {selection.count} 个</span>
          {selection.hiddenCount > 0 ? (
            <>
              <span
                className="shrink-0 font-mono text-[12px] text-ink-3"
                title="选择集跨筛选保留：这些已选项不在当前筛选结果里，仍会参与「更新选中的」"
              >
                其中 {selection.hiddenCount} 个在当前筛选外
              </span>
              <Button
                className="shrink-0"
                onClick={selection.onClearHidden}
                title="只清掉不在当前筛选里的已选项；当前筛选里的勾选保留"
              >
                清掉筛选外
              </Button>
            </>
          ) : null}
          {busy ? (
            <span className="shrink-0 font-mono text-[12px] text-ink-3">
              更新中 {selection.done}/{selection.total}…
            </span>
          ) : selection.summary ? (
            <SelectionSummary summary={selection.summary} />
          ) : null}
          <Button className="shrink-0" onClick={selection.onClear}>
            清空勾选
          </Button>
          <Button
            className="shrink-0"
            onClick={onBatchEdit}
            title="给已选的仓库批量设置分类 / 标签 / 暂停自动检查 / 归档（只改你显式选的项，不按目录名猜分类）"
          >
            批量设置…
          </Button>
          <Button
            className="shrink-0"
            variant="primary"
            onClick={selection.onRun}
            disabled={updateDisabled}
            title={
              checking
                ? `正在检查更新——等这一轮跑完再更新已选的 ${selection.count} 个仓库`
                : selection.selectedUpdatableCount === selection.count
                  ? `把已选的 ${selection.count} 个仓库逐个 fast-forward（只动工作区、只快进，不产生 merge commit）`
                  : `已选 ${selection.count} 个，其中当前筛选里可更新 ${selection.selectedUpdatableCount} 个；其余也会交给服务端逐项判断（不可更新的会被跳过）`
            }
          >
            {busy ? '更新中…' : `更新选中的 ${selection.count} 个`}
          </Button>
          {updatableCount > 0 ? (
            <Button
              className="shrink-0"
              onClick={onUpdateAll}
              disabled={updateDisabled}
              title={updateAllTitle}
            >
              更新全部可更新（{updatableCount}）
            </Button>
          ) : null}
        </>
      ) : updatableCount > 0 ? (
        <Button
          className="shrink-0"
          variant="primary"
          onClick={onUpdateAll}
          disabled={updateDisabled}
          title={updateAllTitle}
        >
          更新全部可更新（{updatableCount}）
        </Button>
      ) : null}

      {hasFilter(filters) ? (
        <Button className="shrink-0" onClick={clearFilters}>
          <Eraser size={14} aria-hidden />
          清掉筛选
        </Button>
      ) : null}

      <div className="ml-auto flex shrink-0 items-center gap-2">
        {/*
          搜索框在**右侧**：左侧留给「勾选之后的动作」，而搜索是随时会用、
          用完就离开的控件，贴着动作那一组放，宽的搜索框也不会把动作挤到第二行。
        */}
        <div className="w-56 min-w-32">
          <Input
            id="project-search"
            value={filters.q}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="按名称、路径、远程地址搜"
            aria-label="搜索项目"
          />
        </div>
      </div>
    </div>
  )
}

/**
 * 批量更新的汇总：**四种结局都要说出来**，不能只报「已更新」。
 *
 * 旧实现只渲染 `updated / commits / failed`，而且一有失败就把整句涂红：
 * `already_up_to_date` 与 `skipped`（脏工作区、判决拦截、没上游…）在汇总里
 * 完全消失——用户勾了 5 个、看到「已更新 1 个」，剩下 4 个去哪了没人知道。
 *
 * 颜色按「要不要人管」分：失败红；跳过琥珀（不是错，但这几个没更新，值得看
 * 一眼原因）；已更新/已是最新中性。每个桶用 `<span>` 分开，一个桶的颜色不会
 * 染到另一个桶上。
 */
function SelectionSummary({ summary }: { summary: Record<string, number> }) {
  const updated = summary.updated ?? 0
  const commits = summary.commits ?? 0
  const upToDate = summary.upToDate ?? 0
  const skipped = summary.skipped ?? 0
  const failed = summary.failed ?? 0
  const cancelled = summary.cancelled ?? 0

  return (
    <span
      className="inline-flex min-w-0 shrink-0 flex-wrap items-center gap-x-1.5 text-[12px] text-ink-3"
      data-testid="batch-summary"
    >
      <span>
        已更新 {updated} 个{commits > 0 ? `，共 ${commits} 个提交` : ''}
      </span>
      {upToDate > 0 ? <span>已是最新 {upToDate} 个</span> : null}
      {skipped > 0 ? <span className="text-signal-ahead">跳过 {skipped} 个</span> : null}
      {failed > 0 ? <span className="text-signal-bad">失败 {failed} 个</span> : null}
      {/* 取消既不是成功也不是失败：如实报个数，不涂红也不冒充成功 */}
      {cancelled > 0 ? <span>已取消 {cancelled} 个</span> : null}
    </span>
  )
}
