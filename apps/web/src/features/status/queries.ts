/**
 * 状态这个资源的数据访问。
 *
 * **缓存键在 `lib/queryKeys.ts`**（`statusRoot` / `statusBatch` / `statusOne`）。
 * 它们以前就定义在这个文件里（`statusKeys`），于是 `['status']` 这个根在
 * `features/projects/queries.ts` 里还有一份——同一个名字两处声明，
 * 改一处另一处不会报错，只会**默默地不再失效**。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MAX_STATUS_IDS, type RepoStatus } from '@git-nest/core'
import { api } from '@/lib/api'
import { normalizedIds, queryKeys } from '@/lib/queryKeys'

 interface ProjectStatus {
  projectId: number
  status: RepoStatus
}

/**
 * 列表页一次问全部状态（**超过上限会自动分块**）。
 *
 * 原来是一发一条、把当前筛出的全部 id 都塞进 URL：项目超过 200 个时服务端 400，
 * 而页面把那个错误丢掉了 —— 于是每一行永远显示「读状态…」，用户看不出是为什么。
 * 现在按服务端同一个常量（`MAX_STATUS_IDS`）切片，正常路径永远碰不到那条上限。
 *
 * 分块是**顺序**的：服务端的 scheduler 本来就是全局并发上限（默认 4），同时打几发
 * 只会互相抢那几个槽、还容易把 3 秒短缓存打散。失败由调用方负责显示出来
 * （`useStatuses` 的 error）——静默失败比慢更糟。
 */
export function useStatuses(ids: number[]) {
  return useQuery({
    queryKey: queryKeys.statusBatch(ids),
    queryFn: async () => {
      // 与键用同一个归一：键里是排序去重后的 id，请求也必须按同一顺序切块
      const all = normalizedIds(ids)
      const merged = new Map<number, RepoStatus>()
      for (let i = 0; i < all.length; i += MAX_STATUS_IDS) {
        const chunk = all.slice(i, i + MAX_STATUS_IDS)
        const res = await api.get<{ statuses: ProjectStatus[] }>(`/status?ids=${chunk.join(',')}`)
        for (const s of res.statuses) merged.set(s.projectId, s.status)
      }
      return merged
    },
    enabled: ids.length > 0,
    staleTime: 3_000,
  })
}

/** 工作区「脏不脏」的批量结果：只有列表里 `attention=ready` 的行才查。 */
export interface WorktreeFlag {
  dirty: boolean
  dirtyCount: number
  dirtyTracked: number
  dirtyUntracked: number
}

interface ProjectWorktree {
  projectId: number
  worktree: WorktreeFlag | null
}

/**
 * 把 ready 行的 worktree 标记合进列表状态（纯函数，便于单测）。
 *
 * - 只覆盖 `dirty*` 四个字段：其余（分支 / ahead / behind / lastCommit）仍来自 lean 状态；
 * - 未知（null）或 status 缺失时保持原样——不把未知当干净，也不当脏；
 * - 不修改入参 Map（返回新 Map），避免 React Query 缓存被就地改写。
 */
export function mergeWorktreeIntoStatuses(
  statuses: Map<number, RepoStatus> | undefined,
  worktrees: Map<number, WorktreeFlag | null> | undefined,
): Map<number, RepoStatus> | undefined {
  if (!statuses || !worktrees || worktrees.size === 0) return statuses
  const merged = new Map(statuses)
  for (const [projectId, worktree] of worktrees) {
    const s = merged.get(projectId)
    if (!s || !worktree) continue
    merged.set(projectId, {
      ...s,
      dirty: worktree.dirty,
      dirtyCount: worktree.dirtyCount,
      dirtyTracked: worktree.dirtyTracked,
      dirtyUntracked: worktree.dirtyUntracked,
    })
  }
  return merged
}

/**
 * 给 ready 行补一份工作区脏标记（只发 `/status/worktree`，每仓库 1 条 git 命令）。
 *
 * 列表主状态查询故意是 lean 档（不读工作区）；但 ready 行如果有改动，更新必然在
 * `pull` 的 preflight 被跳过。这个查询只针对 ready 的 id，用来在行上提前说
 * 「有改动，会跳过」并收起更新/勾选入口；读不到（null）按未知处理，不硬拦。
 *
 * 与 `useStatuses` 同样按 `MAX_STATUS_IDS` 分块、同样排序去重后作为缓存键；
 * 键在 `lib/queryKeys.ts` 的 `statusWorktree`，失效跟着 `statusRoot` 走。
 */
export function useReadyWorktrees(ids: number[]) {
  return useQuery({
    queryKey: queryKeys.statusWorktree(ids),
    queryFn: async () => {
      const all = normalizedIds(ids)
      const merged = new Map<number, WorktreeFlag | null>()
      for (let i = 0; i < all.length; i += MAX_STATUS_IDS) {
        const chunk = all.slice(i, i + MAX_STATUS_IDS)
        const res = await api.get<{ worktrees: ProjectWorktree[] }>(
          `/status/worktree?ids=${chunk.join(',')}`,
        )
        for (const w of res.worktrees) merged.set(w.projectId, w.worktree)
      }
      return merged
    },
    enabled: ids.length > 0,
    staleTime: 3_000,
  })
}

/**
 * 单仓库状态。
 *
 * `refresh()` 是「重读本地状态」那个按钮：它**不联网**，只绕开服务端那 3 秒短缓存
 * 重读一次本机 git。做成 mutation 而不是「把 fresh 拼进 query key」，
 * 是为了让「这一次请求绕缓存」这件事不污染 query 的身份：
 * 读完把结果写回同一条缓存，之后自动重取走的还是普通路径。
 */
export function useProjectStatus(id: number | null) {
  const qc = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.statusOne(id ?? 0),
    queryFn: () =>
      api.get<{ status: RepoStatus }>(`/projects/${id}/status`).then((r) => r.status),
    enabled: id !== null,
    staleTime: 3_000,
  })

  const refresh = useMutation({
    mutationFn: async () => {
      if (id === null) throw new Error('没有项目 id')
      return api.get<{ status: RepoStatus }>(`/projects/${id}/status?fresh=true`).then((r) => r.status)
    },
    onSuccess: (status) => {
      qc.setQueryData(queryKeys.statusOne(id ?? 0), status)
    },
  })

  return { ...query, refresh }
}
