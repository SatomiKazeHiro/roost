/**
 * 项目的读写。
 *
 * **缓存键与失效政策不在这里**：键在 `lib/queryKeys.ts`（唯一一张表），
 * 写后失效在 `lib/invalidate.ts`。两者都下沉到 `lib/`，是为了不出现
 * feature ↔ feature 的边——`settings` / `updates` / `readme` 以前都得
 * import 这个文件才能干活。理由写在那两个文件各自的头部。
 */
import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useDebounce } from 'ahooks'
import type { ProjectDetail, ProjectListItem } from '@git-nest/core'
import { api } from '@/lib/api'
import { useInvalidate } from '@/lib/invalidate'
import { queryKeys, type ListParams } from '@/lib/queryKeys'
import { dataKeys } from '@/features/data/queries'
import { useUiStore } from '@/store/ui'

/**
 * 列表参数 → 线路上那串 query string。
 *
 * 参数的**类型**住在 `lib/queryKeys.ts`，因为它同时是缓存键的身份；
 * 这里只管把同一个对象编码成请求。键要的是对象本身，请求要的是规范化字符串，
 * 两件事分开写。
 */
function toQuery(params: ListParams) {
  const search = new URLSearchParams()
  // 空串是**合法取值**（「只看没分类的」），所以不能用真值判断——
  // 那样 category='' 会被当成「没这个筛选」，侧栏里「未分类」点了等于没点。
  // （这个坑在服务端与前端各犯过一次，加上测试 mock 里那次，一共三次。）
  if (params.category !== null && params.category !== undefined) {
    search.set('category', params.category)
  }
  if (params.tag) search.set('tag', params.tag)
  if (params.q) search.set('q', params.q)
  // 布尔要显式发 '0'：只发 '1' 的话「关掉筛选」与服务端返回的「不过滤」同义，
  // 切回「都要」就没有请求能发出去了
  if (params.own) search.set('own', params.own)
  if (params.attention) search.set('attention', params.attention)
  if (params.sort) search.set('sort', params.sort)
  // 方向只在有排序键时才有意义；单独发一个 dir 服务端也会忽略（它走 default 那支）
  if (params.sort && params.dir) search.set('dir', params.dir)
  // 归档默认隐藏；只有显式勾了「显示归档」才带 `includeArchived=1`
  if (params.includeArchived === '1') search.set('includeArchived', '1')
  const qs = search.toString()
  return qs ? `?${qs}` : ''
}

export function useProjects(params: ListParams) {
  return useQuery({
    queryKey: queryKeys.projects(params),
    queryFn: () =>
      api.get<{ projects: ProjectListItem[] }>(`/projects${toQuery(params)}`).then((r) => r.projects),
  })
}

/**
 * 「清单页当前可见列表」的查询参数：防抖后的 `q` + 「显示归档」开关。
 *
 * 清单页（`ProjectsPage`）与底部状态栏（`StatusBar` 的「显示 M / 共 N」）共用这一份，
 * 保证两边是**同一个缓存键、同一份计数**。各写一遍参数，改了一处忘了另一处时，
 * 状态栏显示的筛选结果就会和表里的不是同一份。
 */
export function useVisibleProjectListParams(): ListParams {
  const filters = useUiStore((s) => s.filters)
  const showArchived = useUiStore((s) => s.showArchived)
  const debouncedQuery = useDebounce(filters.q, { wait: 200 })
  return useMemo<ListParams>(
    () => ({
      ...filters,
      q: debouncedQuery,
      includeArchived: showArchived ? '1' : undefined,
    }),
    [filters, debouncedQuery, showArchived],
  )
}

export function useProject(id: number | null) {
  return useQuery({
    queryKey: queryKeys.project(id ?? 0),
    queryFn: () => api.get<{ project: ProjectDetail }>(`/projects/${id}`).then((r) => r.project),
    enabled: id !== null,
  })
}

interface ProjectPayload {
  name: string
  path: string
  category: string
  remoteUrl: string | null
  record: string
  /** 仅编辑时用：暂停自动检查 / 归档（新建时服务端忽略这两位） */
  paused?: boolean
  archived?: boolean
}

export function useCreateProject() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (payload: ProjectPayload) =>
      api.post<{ project: ProjectDetail }>('/projects', payload),
    onSuccess: invalidate,
  })
}

export function useUpdateProject() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: Partial<ProjectPayload> }) =>
      api.patch<{ project: ProjectDetail }>(`/projects/${id}`, patch),
    onSuccess: invalidate,
  })
}

/**
 * 移出清单。**第 3 批起这不是硬删**：服务端把整条项目（记录 / 标签 / 分类 / 暂停归档 /
 * 检查状态 / 待确认改写告警）快照进回收站，返回 `{ removed: id, trashId }`；
 * 磁盘上的仓库与 git 历史一个字节都不动。
 */
export function useRemoveProject() {
  const invalidate = useInvalidate()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => api.del<{ removed: number; trashId: number }>(`/projects/${id}`),
    onSuccess: () => {
      invalidate()
      // 移出清单现在会往回收站里多一条：设置里的「回收站（N）」与已打开的回收站列表都要跟上
      void qc.invalidateQueries({ queryKey: dataKeys.trash })
    },
  })
}

/** 清单批量手动设置（第 2 批）：分类 / 标签（整体替换）/ 暂停 / 归档。 */
export function useBatchProjects() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (input: {
      ids: number[]
      category?: string
      tagNames?: string[]
      paused?: boolean
      archived?: boolean
    }) =>
      api.post<{ updated: number[]; missing: number[] }>('/projects/batch', input),
    onSuccess: invalidate,
  })
}

export function useSetProjectTags() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, tagNames }: { id: number; tagNames: string[] }) =>
      api.put<{ project: ProjectDetail }>(`/projects/${id}/tags`, { tagNames }),
    onSuccess: invalidate,
  })
}
