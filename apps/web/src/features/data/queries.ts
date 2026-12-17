/**
 * 数据这个域的读写：回收站、导出 / 导入、数据库结构指纹。
 *
 * 服务端契约（第 3 批，接口形状以这里为准）：
 * - `GET /api/trash` → `{ items: TrashItem[] }`（`deletedAt` 降序）
 * - `POST /api/trash/:id/restore` → `{ project }`；404 没这条；409 路径冲突
 * - `DELETE /api/trash/:id` → `{ removed: trashId }`
 * - `POST /api/data/export` → 导出结果（`projects/categories/tags` 是**数量**）
 * - `POST /api/data/import` → 导入摘要
 * - `GET /api/schema` → 指纹与迁移状态
 *
 * **为什么键放在这个文件、而不是 `lib/queryKeys.ts`**：回收站与 schema 这两族
 * 只被数据模块（设置 → 数据组、回收站弹窗）自己读，而且它们互相关联（恢复 / 彻底
 * 删除后必须让回收站列表与设置里的数量一起刷新）。跨 feature 的失效政策仍然只有
 * `lib/invalidate.ts` 一份：恢复 / 删除除了刷本模块的键，还要调 `useInvalidate()`，
 * 让清单、详情、状态、标签、分类、设置、README 一起对齐。将来若别的 feature 也要
 * 直接失效回收站，再把键上移到 `lib/queryKeys.ts`。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ProjectDetail } from '@git-nest/core'
import { api } from '@/lib/api'
import { useInvalidate } from '@/lib/invalidate'

export interface TrashTag {
  name: string
  color: string | null
}

/** 回收站里的一条：移出清单那一刻的快照（记录 / 标签 / 分类 / 暂停归档都在）。 */
export interface TrashItem {
  id: number
  originalId: number
  name: string
  path: string
  category: string
  record: string
  tags: TrashTag[]
  paused: boolean
  archived: boolean
  addedAt: string
  deletedAt: string
}

export interface ExportResult {
  format: 'json' | 'markdown'
  path: string
  dir: string
  bytes: number
  projects: number
  categories: number
  tags: number
  exportedAt: string
  schemaFingerprint: string
}

export interface ImportSkipped {
  path: string
  reason: string
}

export interface ImportResult {
  projectsCreated: number
  projectsSkipped: number
  categoriesCreated: number
  tagsCreated: number
  skipped: ImportSkipped[]
  /** 导入文件里的分类 key → 实际落到的 key（界面不展示，留给排查 / 后续使用） */
  categoriesMapped?: Record<string, string>
  schemaFingerprint?: string
}

export interface SchemaInfo {
  ok: boolean
  fingerprint: string
  migrations: { id: string }[]
  applied: { id: string; appliedAt: string }[]
  storedFingerprint: string | null
}

export const dataKeys = {
  /** 回收站列表；设置 → 数据里的「回收站（N）」与回收站弹窗共用这一条缓存 */
  trash: ['trash'] as const,
  /** 数据库结构指纹；设置 → 数据读它 */
  schema: ['schema'] as const,
}

/**
 * 回收站列表。
 *
 * `enabled` 必须由调用方传：回收站弹窗挂在组合根上（全应用只有一份），
 * 关着的时候**一个请求都不该发**——不然每个页面都会顺手问一次回收站。
 * 设置的数据组本来就是「打开设置才挂载」，用默认的 `true` 即可。
 */
export function useTrash(enabled = true) {
  return useQuery({
    queryKey: dataKeys.trash,
    queryFn: () => api.get<{ items: TrashItem[] }>('/trash').then((r) => r.items),
    enabled,
  })
}

/** 数据库结构指纹。迁移只在启动时发生，所以这份数据短期内不会变。 */
export function useSchema() {
  return useQuery({
    queryKey: dataKeys.schema,
    queryFn: () => api.get<SchemaInfo>('/schema'),
    staleTime: 60_000,
  })
}

/** 导出成 JSON / Markdown。只写数据目录的 `exports/`，不改清单，所以不需要失效任何查询。 */
export function useExportData() {
  return useMutation({
    mutationFn: (format: 'json' | 'markdown') =>
      api.post<ExportResult>('/data/export', { format }),
  })
}

/**
 * 导入 JSON。**会改清单、标签、分类**（还可能建分类 / 标签），所以成功后走
 * `useInvalidate()`：清单、详情、状态、标签、分类、设置、README 一起对齐。
 */
export function useImportData() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (data: unknown) => api.post<ImportResult>('/data/import', { data }),
    onSuccess: invalidate,
  })
}

/**
 * 从回收站恢复。
 *
 * 成功后做两件事：
 * 1. **先把这一条从回收站缓存里拿掉**——恢复成功这一刻列表与设置里的数量就该
 *    跟着变，不等重取回来（重取万一慢或失败，也不会让一条已经恢复的项目看起来
 *    还在回收站里）；
 * 2. 失效所有与项目有关的查询（`useInvalidate`）+ 重新取回收站（与服务端对齐）。
 */
export function useRestoreTrashItem() {
  const qc = useQueryClient()
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: number) => api.post<{ project: ProjectDetail }>(`/trash/${id}/restore`),
    onSuccess: (_result, id) => {
      qc.setQueryData<TrashItem[]>(dataKeys.trash, (prev) => prev?.filter((item) => item.id !== id))
      invalidate()
      void qc.invalidateQueries({ queryKey: dataKeys.trash })
    },
  })
}

/**
 * 彻底删除回收站里的一条。
 *
 * 服务端只删回收站里的快照，磁盘上的仓库始终不动。与恢复同一套失效政策：
 * 先把它从缓存里拿掉，再失效清单 / 标签 / 分类 / 设置等（虽然彻底删除不会改清单，
 * 但 `useInvalidate()` 是仓库里「任何写操作之后」的统一入口，多刷一次本地接口
 * 换来的是不会漏掉某个受影响的视图）。
 */
export function usePurgeTrashItem() {
  const qc = useQueryClient()
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: number) => api.del<{ removed: number }>(`/trash/${id}`),
    onSuccess: (_result, id) => {
      qc.setQueryData<TrashItem[]>(dataKeys.trash, (prev) => prev?.filter((item) => item.id !== id))
      invalidate()
      void qc.invalidateQueries({ queryKey: dataKeys.trash })
    },
  })
}
