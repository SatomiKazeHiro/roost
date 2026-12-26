import { APP_VERSION } from '@git-nest/core'
import { RefreshCw } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { formatRelative } from '@/lib/format'
import { hasFilter, useUiStore } from '@/store/ui'
import { useAutoFetchStatus, type AutoFetchStatus } from '@/features/updates/autoFetch'
import { useProjects, useVisibleProjectListParams } from '@/features/projects/queries'

/**
 * 底部状态栏（VSCode 式）：**只放被动信息，不放动作按钮**。
 *
 * 顶部工具条（`ListToolbar`）是「现在能做什么」，这条窄栏是「现在是什么状态」：
 * - 自动检查状态（正在检查 / 上次自动检查时间 / 失败数 / 等待首轮）
 * - 项目计数（没有筛选时「共 N 个项目」；有筛选时「显示 M / 共 N 个项目」）
 * - 版本号（右下角）
 *
 * 它挂在 `AppShell` 的 `main.content` 里、路由内容下方（`App.tsx` 传入）：
 * 高度固定 `h-6`（24px），不随列表或详情滚动；遮罩弹窗仍然会盖住它（设置等
 * `tier="light"` 的遮罩从标题栏下方开始，覆盖整个内容区）。
 *
 * 数据源注意：项目计数复用与过滤面板 / 清单页**完全相同**的查询参数
 * （`queryKeys.projects` 是同一个键），React Query 会直接共享缓存，不额外发请求。
 */
export function StatusBar() {
  return (
    <footer
      aria-label="状态栏"
      data-testid="status-bar"
      className="chrome flex h-6 shrink-0 items-center gap-3 overflow-hidden border-t border-line bg-paper px-3 text-[11.5px] text-ink-3"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <AutoCheckStatus />
        <ProjectCount />
      </div>
      <span className="shrink-0 font-mono" title={`GitNest ${APP_VERSION}`}>
        v{APP_VERSION}
      </span>
    </footer>
  )
}

/**
 * 常驻的自动检查状态：`正在检查` / `上次自动检查（相对时间）` / `等待首轮`。
 *
 * 它回答的是「后台那个每 30 分钟一轮的东西到底有没有在干活、上一次是什么时候」。
 * 原来住在工具条里，现在挪到底部状态栏（顶部留给动作按钮）。
 * `title` 里放完整计数与下一轮时间（HH:mm）——常驻内容要短，明细放悬浮。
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

/**
 * 项目计数。**「共 N 个」是全量口径**（与过滤面板「全部仓库」一致，跟随
 * 「显示归档」开关）；有筛选时同时说「显示 M 个」，避免把「表里只有 3 行」
 * 误读成清单只剩 3 个项目。
 */
function ProjectCount() {
  const filters = useUiStore((s) => s.filters)
  const showArchived = useUiStore((s) => s.showArchived)
  const filtering = hasFilter(filters)
  // 与清单页（ProjectsPage）同一份参数，共享同一个缓存条目
  const visibleParams = useVisibleProjectListParams()
  const { data: visible } = useProjects(visibleParams)
  // 全量口径：与过滤面板（FilterPanel）同一份参数，共享同一个缓存条目
  const { data: all } = useProjects({
    category: null,
    tag: null,
    q: '',
    includeArchived: showArchived ? '1' : undefined,
  })

  if (!all) return null

  const total = all.length
  const shown = visible?.length
  return (
    <span
      className="min-w-0 truncate whitespace-nowrap font-mono"
      data-testid="project-count"
      title={
        filtering
          ? `当前筛选显示 ${shown ?? '…'} 个；清单共 ${total} 个项目（归档按「显示归档」开关计入）`
          : `清单共 ${total} 个项目（归档按「显示归档」开关计入）`
      }
    >
      {filtering ? `显示 ${shown ?? '…'} / 共 ${total} 个项目` : `共 ${total} 个项目`}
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
