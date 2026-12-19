/**
 * 数据这个域的读写：回收站、导出 / 导入、数据库备份、日志与诊断包、数据库结构指纹。
 *
 * 服务端契约（第 3 批，接口形状以这里为准）：
 * - `GET /api/trash` → `{ items: TrashItem[] }`（`deletedAt` 降序）
 * - `POST /api/trash/:id/restore` → `{ project }`；404 没这条；409 路径冲突
 * - `DELETE /api/trash/:id` → `{ removed: trashId }`
 * - `POST /api/data/export` → 导出结果（`projects/categories/tags` 是**数量**）
 * - `POST /api/data/import` → 导入摘要
 * - `GET /api/data/backups` → `{ dir, items, retention }`（备份新→旧）
 * - `POST /api/data/backup` → `{ backup }`；无可用目录 409、备份失败 500
 * - `GET /api/data/logs` → `{ dir, appLog, shellLog, diagnosticsDir, files, limits }`
 * - `POST /api/data/diagnostics` → `{ path, dir, bytes, generatedAt }`；无目录 409、失败 500
 * - `GET /api/schema` → 指纹与迁移状态
 *
 * **为什么键放在这个文件、而不是 `lib/queryKeys.ts`**：回收站与 schema 这两族
 * 只被数据模块（设置 → 数据组、回收站弹窗）自己读，而且它们互相关联（恢复 / 彻底
 * 删除后必须让回收站列表与设置里的数量一起刷新）。跨 feature 的失效政策仍然只有
 * `lib/invalidate.ts` 一份：恢复 / 删除除了刷本模块的键，还要调 `useInvalidate()`，
 * 让清单、详情、状态、标签、分类、设置、README 一起对齐。将来若别的 feature 也要
 * 直接失效回收站，再把键上移到 `lib/queryKeys.ts`。
 *
 * 备份列表同理只被设置 → 数据组读；它也会被别的数据动作影响（导入前、彻底删除
 * 回收站项目前服务端会自动留一份），所以这几条 mutation 成功后顺手失效它。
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

/** 备份原因：手动 / 迁移前 / 导入前 / 清空回收站前。保留策略按原因分别计数。 */
export type BackupReason = 'manual' | 'pre-migration' | 'pre-import' | 'pre-purge'

/** 一份数据库备份（`GET /api/data/backups` 的条目；服务端按时间新→旧返回）。 */
export interface BackupInfo {
  name: string
  path: string
  size: number
  reason: BackupReason
  /** 服务端给的人读标签（如「迁移前自动备份」）；界面直接显示，不自己拼 */
  label: string
  /** ISO 时间；来自备份文件 mtime */
  createdAt: string
}

/**
 * 备份列表与可用性。
 *
 * `dir === null` 是**正常状态**而不是错误：当前数据库没有文件路径（例如测试 /
 * 内存库），服务端无法创建或列出备份；界面要如实说明「不可用」，不能显示成空列表
 * 或假装备份成功。
 */
export interface BackupsInfo {
  dir: string | null
  items: BackupInfo[]
  /** 每种原因各自保留最近 N 份（manual / pre-migration / pre-import / pre-purge） */
  retention: Record<string, number>
}

/** 日志文件列表里的一条（`GET /api/data/logs` 的 `files[]`；服务端已按 mtime 新→旧列好）。 */
export interface LogFileInfo {
  name: string
  /** 字节数 */
  size: number
  /** ISO 时间；来自文件 mtime */
  updatedAt: string
}

/**
 * 日志的有界轮转策略（服务端事实，界面只照它说，不写死数字）。
 * `maxBytes` 是单份日志的大小上限，`keepFiles` 是保留的份数；超出由服务端自动裁剪。
 */
export interface LogsLimits {
  maxBytes: number
  keepFiles: number
}

/**
 * 日志与诊断包的现状。
 *
 * `dir === null` 是**正常状态**而不是错误：当前数据目录不可用（测试 / 内存库）时，
 * 服务端没有可写日志的位置；界面要如实说明，不能显示成「还没有日志」或假装成功。
 */
export interface LogsInfo {
  dir: string | null
  appLog: string | null
  shellLog: string | null
  diagnosticsDir: string | null
  files: LogFileInfo[]
  limits: LogsLimits
}

/** 一次诊断包导出的结果。`path` 是完整文件路径，`dir` 是它所在目录（给「打开目录」用）。 */
export interface DiagnosticsResult {
  path: string
  dir: string
  bytes: number
  generatedAt: string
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
  /** 数据库备份列表与备份目录；设置 → 数据里的「数据库备份」区块读它 */
  backups: ['backups'] as const,
  /** 日志目录、文件列表与诊断包目录；设置 → 数据里的「排查与日志」区块读它 */
  logs: ['logs'] as const,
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

/**
 * 数据库备份列表（含备份目录与保留策略）。
 *
 * 设置的数据组本来就是「打开设置才挂载」，所以这里用默认的 `enabled: true`：
 * 关着设置时一个请求都不发。`staleTime: 0` 是刻意的——自动备份会在迁移 / 导入 /
 * 彻底删除前由服务端顺手发生，界面不能拿一份旧缓存说「还没有备份」。
 */
export function useBackups() {
  return useQuery({
    queryKey: dataKeys.backups,
    queryFn: () => api.get<BackupsInfo>('/data/backups'),
    staleTime: 0,
  })
}

/**
 * 日志与诊断包的现状（日志目录、文件列表、轮转上限、诊断包目录）。
 *
 * 和备份列表同一个理由：设置的数据组只在打开设置时挂载，所以 `enabled` 用默认 true；
 * `staleTime: 0` 是因为服务端随时可能在写日志 / 轮转，不能拿一份旧缓存说「还没有日志」。
 */
export function useLogsInfo() {
  return useQuery({
    queryKey: dataKeys.logs,
    queryFn: () => api.get<LogsInfo>('/data/logs'),
    staleTime: 0,
  })
}

/**
 * 导出诊断包。`note` 是可选的用户现象描述（服务端上限 1000 字，界面先校验）。
 *
 * 成功后失效日志 / 诊断包信息：服务端导出时会往 `app.log` 记一条
 * `diagnostics.exported`（文件大小 / 更新时间会变，也可能触发轮转），诊断包目录也归
 * 这一块展示，所以顺手刷新一次。失败（409 没有可用目录 / 500 生成失败）**不在这里
 * 吞掉**，服务端的 message 由区块显示在界面上。
 *
 * 说明为空（或只有空白）时不发 `note` 字段：契约里它是可选的，空串没有信息量。
 */
export function useCreateDiagnostics() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (note: string) => {
      const trimmed = note.trim()
      return api.post<DiagnosticsResult>('/data/diagnostics', trimmed ? { note: trimmed } : {})
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: dataKeys.logs })
    },
  })
}

/**
 * 立即做一份整库备份。
 *
 * 成功后失效备份列表（新文件马上出现在列表里）；失败原因**不在这里吞掉**——
 * 409（没有可用目录）/ 500（备份失败）的消息由调用方（数据组）显示在界面上。
 */
export function useCreateBackup() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => api.post<{ backup: BackupInfo }>('/data/backup'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: dataKeys.backups })
    },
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
 * 另外服务端在导入前会自动留一份 `pre-import` 备份，所以备份列表也要失效
 * （否则刚导入完，备份区块还停在旧列表上）。
 */
export function useImportData() {
  const qc = useQueryClient()
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (data: unknown) => api.post<ImportResult>('/data/import', { data }),
    onSuccess: () => {
      invalidate()
      void qc.invalidateQueries({ queryKey: dataKeys.backups })
    },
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
 *
 * 服务端在彻底删除前会自动留一份 `pre-purge` 备份（或复用本批已有的那份），
 * 所以备份列表也要失效——否则设置里看到的还是删除前的旧列表。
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
      void qc.invalidateQueries({ queryKey: dataKeys.backups })
    },
  })
}
