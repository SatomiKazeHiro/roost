import { useQuery } from '@tanstack/react-query'
import type { GitLogEntry } from '@git-nest/core/git'
import { ApiError, api } from '@/lib/api'
import { formatRelative } from '@/lib/format'
import { Button, ErrorNote } from '@/components/ui'

/**
 * 详情页的「提交」页：当前分支的完整提交列表（最多 200 条）。
 *
 * 为什么要有它：清单行与状态卡只显示「要拉进来的前几条」；想认真看这个仓库
 * 最近发生了什么（作者、时间、哪几条是本次要拉的），原来的界面没有入口。
 * 后端 `GET /projects/:id/log` 一直存在且被测试覆盖，只是界面上没有消费者。
 *
 * **只在切到这一页时才请求**（`enabled: active`）：三个 panel 都挂在 DOM 里是
 * 为了 ARIA 的 `aria-controls` 指向真实元素（见 ProjectDetailPage 注释），但如果
 * 一打开详情就为 200 条提交跑一次 git log，概览页就白白多一次进程。切换后再取。
 */
export function CommitList({ projectId, active }: { projectId: number; active: boolean }) {
  const query = useQuery({
    queryKey: ['projectLog', projectId],
    queryFn: () =>
      api.get<{ entries: GitLogEntry[]; branch: string }>(`/projects/${projectId}/log?max=200`),
    enabled: active,
  })

  if (query.isPending) {
    return <p className="p-4 font-mono text-[13px] text-ink-3">正在读提交记录…</p>
  }
  if (query.error) {
    return (
      <div className="p-4">
        <ErrorNote
          message={
            query.error instanceof ApiError ? query.error.message : '读不到提交记录，请稍后再试。'
          }
        />
        <div className="mt-2">
          <Button onClick={() => void query.refetch()} disabled={query.isFetching}>
            {query.isFetching ? '重试中…' : '重试'}
          </Button>
        </div>
      </div>
    )
  }

  const data = query.data
  if (!data || data.entries.length === 0) {
    return (
      <p className="p-4 text-[13px] text-ink-3">
        这个分支还没有提交
        {data?.branch ? `（${data.branch}）` : ''}。
      </p>
    )
  }

  /*
    接口上限命中时把「接口上限」写在**顶部标题行**里，而不是只在底部加一条提示：
    列表有 200 行，底部的提示要滚到最后才看得见，第一眼会把「最近 200 个提交」
    误读成这条分支一共只有 200 条。一个位置说清列表的全部信息，也不再重复同一句。
  */
  const capped = data.entries.length >= 200

  return (
    <div className="flex h-full flex-col">
      <p className="border-b border-line-soft px-4 py-2 text-[12px] text-ink-3">
        当前分支 <span className="font-mono text-ink-2">{data.branch}</span> 最近{' '}
        <span className="font-mono text-ink-2">{data.entries.length}</span> 个提交
        <span className="text-ink-3">（{capped ? '接口上限；' : ''}只列本机已有的历史，不联网）</span>
      </p>
      <ol className="min-h-0 flex-1 overflow-auto px-4 py-2" data-testid="commit-list">
        {data.entries.map((c) => (
          <li key={c.hash} className="flex gap-2 border-b border-line-soft py-2 last:border-b-0">
            <span
              className="w-[68px] shrink-0 pt-px font-mono text-[11.5px] text-ink-3"
              title={c.hash}
            >
              {c.shortHash}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
                <span className="min-w-0 text-[13px] font-medium text-ink [overflow-wrap:anywhere]">
                  {c.subject}
                </span>
                {c.refs.map((ref) => (
                  <span
                    key={ref}
                    className="shrink-0 rounded-[2px] border border-line px-1 py-px font-mono text-[10.5px] text-ink-3"
                  >
                    {ref}
                  </span>
                ))}
              </span>
              <span className="mt-0.5 block text-[11.5px] text-ink-3">
                {c.authorName} · <span title={c.date}>{formatRelative(c.date)}</span>
              </span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  )
}
