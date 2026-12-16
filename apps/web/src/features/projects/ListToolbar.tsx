import { useState } from 'react'
import { Eraser, FolderPlus, FolderSearch, RefreshCw } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { formatRelative } from '@/lib/format'
import { Button, Input } from '@/components/ui'
import {
  useAutoFetchStatus,
  useRunAutoFetch,
  type AutoFetchStatus,
} from '@/features/updates/autoFetch'
import { hasFilter, useUiStore } from '@/store/ui'
import { FilterToggle } from './FilterToggle'

/**
 * 清单页的控件行：搜索 / 计数 / 四个动作。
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
  total,
  onScan,
  selection,
}: {
  total: number
  onScan: () => void
  /** 勾选之后的动作组；没有勾选就传 null（那一组整块不出现） */
  selection?: {
    count: number
    busy: boolean
    done: number
    total: number
    summary: Record<string, number> | null
    onRun: () => void
    onClear: () => void
  } | null
}) {
  const filters = useUiStore((s) => s.filters)
  const setQuery = useUiStore((s) => s.setQuery)
  const clearFilters = useUiStore((s) => s.clearFilters)
  const openCreate = useUiStore((s) => s.openCreate)

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-paper px-4 py-2">
      <FilterToggle />

      {/*
        三个最常用的动作放在最左：添加 / 扫描 / 刷新——纯图标按钮，靠 title 说清
        各自干什么。刷新**只同步状态，不开弹窗**：这是最常用的一枚——看一眼就走。
      */}
      <Button variant="primary" onClick={openCreate} title="添加项目">
        <FolderPlus size={14} aria-hidden />
      </Button>
      <Button onClick={onScan} title="扫描目录，把本机仓库批量加进清单">
        <FolderSearch size={14} aria-hidden />
      </Button>
      <RefreshButton />
      <AutoCheckStatus />

      {/*
        **勾选之后的动作组，放在这一行最左边**：勾选发生在表格里，动完就在上面，
        视线不用来回跳。它只在有勾选时出现，所以平时这一行不会被撑宽。
        按钮与搜索框共用一套尺寸（都是 `h-7`）——高度不一致是工具条最容易看出来
        的毛病，而那套尺寸只有 `Button` 的 `md` 与 `Input` 一处定义。
      */}
      {selection && selection.count > 0 ? (
        <>
          <span className="shrink-0 font-mono text-[12px] text-ink-2">已选 {selection.count} 个</span>
          {selection.busy ? (
            <span className="shrink-0 font-mono text-[12px] text-ink-3">
              更新中 {selection.done}/{selection.total}…
            </span>
          ) : selection.summary ? (
            <SelectionSummary summary={selection.summary} />
          ) : null}
          <Button className="shrink-0" onClick={selection.onClear}>
            清空勾选
          </Button>
          <Button className="shrink-0" variant="primary" onClick={selection.onRun} disabled={selection.busy}>
            {selection.busy ? '更新中…' : `更新选中的 ${selection.count} 个`}
          </Button>
        </>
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
        <span className="shrink-0 font-mono text-[12px] text-ink-3">{total} 个项目</span>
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
    </span>
  )
}

/**
 * 常驻的自动检查状态：`正在检查` / `上次自动检查（相对时间）` / `等待首轮`。
 *
 * 它回答的是「后台那个每 30 分钟一轮的东西到底有没有在干活、上一次是什么时候」。
 * 之前这个信息只在设置页的「上一轮」里，清单页完全看不见——于是「自动检查是不是
 * 坏了」只能靠猜。这里做成一行紧凑的灰字（与工具条其他计数同一字号），
 * `title` 里放完整计数与下一轮时间（HH:mm）——常驻内容要短，明细放悬浮。
 *
 * 失败数用告警色（`text-signal-bad`）：0 个失败不该被涂红，有失败也不能藏在灰字里。
 */
function AutoCheckStatus() {
  const { data, error } = useAutoFetchStatus()

  if (!data) {
    if (!error) return null
    const message = error instanceof ApiError ? error.message : '服务端没应答'
    return (
      <span
        className="shrink-0 whitespace-nowrap text-[12px] text-signal-bad"
        title={`读不到自动检查状态：${message}`}
      >
        自动检查状态读不到
      </span>
    )
  }

  const title = autoStatusTitle(data)

  if (data.running) {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] text-ink-3"
        title={title}
        aria-live="polite"
      >
        <RefreshCw size={12} aria-hidden className="animate-spin" />
        正在检查…
      </span>
    )
  }

  const last = data.last
  if (!last) {
    return (
      <span
        className="shrink-0 whitespace-nowrap text-[12px] text-ink-3"
        title={title}
        aria-live="polite"
      >
        等待首轮自动检查
      </span>
    )
  }

  return (
    <span
      className="shrink-0 whitespace-nowrap text-[12px] text-ink-3"
      title={title}
      aria-live="polite"
    >
      上次自动检查 {formatRelative(last.at)}
      {last.failed > 0 ? <span className="text-signal-bad"> · 失败 {last.failed} 个</span> : null}
    </span>
  )
}

/** `title` 里的明细：上次的四个计数 + 下次时间（本地 HH:mm）。 */
function autoStatusTitle(status: AutoFetchStatus): string {
  const lines: string[] = []
  if (status.running) lines.push('正在跑一轮自动检查（只 fetch 远程引用，不碰工作区）')
  if (status.last) {
    const { projects, checked, skipped, failed } = status.last
    lines.push(
      `上次自动检查：${projects} 个参与，${checked} 个有结论，${skipped} 个跳过，${failed} 个失败`,
    )
  } else if (!status.running) {
    lines.push('自动检查还没跑过：启动约 30 秒后跑首轮，之后每 30 分钟一轮')
  }
  const next = hhmm(status.nextAt)
  lines.push(next ? `下次自动检查：${next}` : '下次自动检查：未排程')
  return lines.join('\n')
}

/** ISO → 本地 HH:mm；非法/空值给 null。 */
function hhmm(iso: string | null): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 「刷新」：联网同步一遍状态，**不开弹窗**。
 *
 * 它调的是 `POST /api/auto-fetch` —— 和后台每 :00/:30 那一轮**同一个入口**，
 * 所以拿到的结论与屏幕上原本的数字来自同一条路径（`repo_state`）。
 *
 * 三件事必须做对：
 * - **进行中要看得出来**：15 个仓库大约几秒，没有反馈的话用户会连点三次；
 * - **结果要说出来**：成功几个、跳过几个（自己写的项目默认不联网）；
 * - **失败不许沉默**：`ApiError` 的 message 直接摆出来。刷新失败却显示「刷新好了」
 *   是最坏的一种反馈——排查时什么都看不到（这条在平台模块那边也写着）。
 */
function RefreshButton() {
  const [done, setDone] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 「刷新」与设置页的「现在跑一轮」是同一个动作（共享 POST + 失效政策）
  const refresh = useRunAutoFetch()

  return (
    <>
      <Button
        className="shrink-0"
        onClick={() =>
          refresh.mutate(undefined, {
            onSuccess: ({ summary }) => {
              setError(null)
              const parts = [`已刷新 ${summary.checked} 个`]
              if (summary.skipped > 0) parts.push(`跳过 ${summary.skipped} 个（自己的项目）`)
              if (summary.failed > 0) parts.push(`${summary.failed} 个失败`)
              setDone(parts.join('，'))
            },
            onError: (e) => {
              setDone(null)
              setError(e instanceof ApiError ? e.message : '刷新失败')
            },
          })
        }
        disabled={refresh.isPending}
        aria-label="刷新"
        title="联网 fetch 远程引用，重算每个仓库的状态。只动 refs/remotes/*，不碰工作区，也不会打开弹窗"
      >
        <RefreshCw size={14} aria-hidden className={refresh.isPending ? 'animate-spin' : ''} />
      </Button>
      {error ? (
        <span role="alert" className="shrink-0 text-[12px] text-signal-bad">
          {error}
        </span>
      ) : done ? (
        <span className="shrink-0 text-[12px] text-ink-3">{done}</span>
      ) : null}
    </>
  )
}
