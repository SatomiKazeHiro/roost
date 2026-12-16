import { useEffect, useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useInvalidateRepoState } from '@/lib/invalidate'
import { queryKeys } from '@/lib/queryKeys'

/**
 * 自动检查（auto-fetch）结果到达界面。
 *
 * ## 它在解决什么
 *
 * 服务端每 :00/:30 在后台跑一轮 fetch 并写 `repo_state`，但界面原先只在用户
 * 点按钮/切筛选时取数——窗口开着的时候，后台那一轮在屏幕上等于没发生：
 * 「上次检查」停在打开那一刻，相对时间也不走。用户只能自己点「刷新」，
 * 而那恰好削弱了「自动检查可信」的感知。
 *
 * ## 为什么是「轻量状态轮询 + 变化才失效」
 *
 * 清单与状态查询不便宜（状态要读本机 git），让它们自己轮询既浪费又会让整张表
 * 每 10 秒闪一次。这里只轮询一个便宜的 `GET /api/auto-fetch`：`{ last, running,
 * nextAt }`。只有 `last.at` 真的变成新的非空值时，才失效清单/详情/状态——
 * 那是「后台有一轮刚刚完成」的唯一稳定信号。`running` 与 `nextAt` 另供工具栏
 * 常驻显示「正在检查 / 上次自动检查 / 下次时间」。
 */

/** 与 `apps/server/src/lib/auto-fetch.ts` 的 `AutoFetchSummary` 对齐。 */
export interface AutoFetchSummary {
  at: string
  /** 参与本轮的项目数 */
  projects: number
  /** 其中真的 fetch 了且有结论的 */
  checked: number
  skipped: number
  failed: number
}

/** `GET /api/auto-fetch` 的响应。 */
export interface AutoFetchStatus {
  last: AutoFetchSummary | null
  running: boolean
  nextAt: string | null
}

/**
 * 轮询间隔。
 *
 * 12 秒是验收与成本之间的折中：验收要求「不点按钮，auto-fetch 完成后 ≤60 秒
 * 列表与详情更新」，而本地状态接口很便宜；12 秒最迟在完成后 12 秒发现变化，
 * 随后失效触发的重取是毫秒级。再密没有意义（后台一轮是 30 分钟一次），
 * 再稀则要吃掉一半以上的 60 秒预算。
 */
export const AUTO_FETCH_POLL_MS = 12_000

/**
 * 自动检查的轻量状态（`GET /api/auto-fetch`）。
 *
 * - 每 12 秒轮询一次；窗口不可见时不轮询（`refetchIntervalInBackground: false`），
 *   切回前台立刻重取（`refetchOnWindowFocus` + `staleTime: 0`）——合盖/最小化
 *   期间可能已经跑过一轮，回到前台的第一个动作就该发现它；
 * - `staleTime: 0` 是刻意的：这个查询的全部意义就是「现在的最新状态」，
 *   任何一次聚焦都值得问一次，而它只有一个轻量响应。
 */
export function useAutoFetchStatus() {
  return useQuery({
    queryKey: queryKeys.autoFetch,
    queryFn: () => api.get<AutoFetchStatus>('/auto-fetch'),
    refetchInterval: AUTO_FETCH_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  })
}

/**
 * 盯住「一轮自动检查刚刚完成」：仅当 `last.at` 变成新的非空值、且不是首次
 * 观测时，失效 repo_state 三族（清单 / 详情 / 状态）。
 *
 * 为什么这样定边界：
 * - **首次观测不失效**：页面刚打开时清单/详情本来就是这一轮之后取的，
 *   多失效一次只会让首屏多打一轮请求；
 * - **服务重启让 last 变回 null 不算完成**：它没有产生新结论，不失效；
 *   之后首轮跑完 `at` 变成新的非空值，仍然会触发；
 * - **只认 `at`**：`running` 从 true→false 与 `last.at` 更新是同一份响应带来的，
 *   但 `at` 才是「这是哪一轮」的稳定身份，不会因为轮询次数而重复触发。
 *
 * 挂在 `ProjectsPage` 上：清单与详情都渲染在它下面，所以两者可见期间都生效。
 */
export function useAutoFetchWatch(): void {
  const invalidateRepoState = useInvalidateRepoState()
  const { data } = useAutoFetchStatus()
  const seenAt = useRef<string | null | undefined>(undefined)

  useEffect(() => {
    // 第一份状态还没到：此刻无从判断「变化」，等它到了再记
    if (data === undefined) return
    const at = data.last?.at ?? null

    if (seenAt.current === undefined) {
      seenAt.current = at
      return
    }
    if (at === null || at === seenAt.current) return

    seenAt.current = at
    invalidateRepoState()
  }, [data, invalidateRepoState])
}

/**
 * 「现在跑一轮」与工具条「刷新」**共用**的动作。
 *
 * `POST /api/auto-fetch` 写的是 repo_state，所以成功之后失效的不只是命令日志：
 * 清单 / 详情 / 状态必须立刻重取（设置页原先只失效 `['commands']`，点完
 * 「现在跑一轮」看到的还是旧数字）；自动状态本身与命令日志也要重新对齐。
 *
 * 成功/失败提示留给调用方：设置页只显示错误横幅，工具条还要把「已刷新 / 跳过 /
 * 失败」说出来——它们可以通过 `mutate(undefined, { onSuccess, onError })` 挂
 * 自己的回调，而失效政策只在这一处。
 */
export function useRunAutoFetch() {
  const qc = useQueryClient()
  const invalidateRepoState = useInvalidateRepoState()

  return useMutation({
    mutationFn: () => api.post<{ summary: AutoFetchSummary }>('/auto-fetch', {}),
    onSuccess: () => {
      // 自动状态（上次/下次/正在检查）与命令日志都跟着这轮变
      void qc.invalidateQueries({ queryKey: queryKeys.autoFetch })
      void qc.invalidateQueries({ queryKey: queryKeys.commands })
      // 这一轮写下的 repo_state 影响清单、详情与状态三族
      invalidateRepoState()
    },
  })
}
