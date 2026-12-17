import type { ProjectDetail } from '@git-nest/core'
import type { DB } from '../db/index.ts'
import { deleteProject, getProject, pathExists, setProjectFlags } from './projects.ts'

/**
 * 回收站（第 3 批）：移出清单不再硬删，而是整行快照后移进来，可恢复 / 可彻底删除。
 *
 * ## 为什么是「快照表」而不是给 projects 加 `deleted_at`
 *
 * 删除项目时外键级联会把 `project_tags` / `project_flags` / `repo_state` /
 * `upstream_baselines` / `rewrite_alerts` 一起清掉。用户要的「撤销」不是只把项目行
 * 塞回来——标签颜色、记录、加入时间、暂停/归档、检查结论、作用域基线，尤其是
 * **待确认的改写告警**都必须原样回来：告警一旦在「移出→恢复」之间丢掉，更新闸就
 * 悄悄松开了，那是这批最不能出的错。
 *
 * 所以 `project_trash` 存的是删除那一刻的完整快照（含三张派生表的原始行 JSON），
 * 恢复时按原始行写回、只把 `project_id` 映射到恢复后的新 id。
 *
 * ## 边界
 *
 * - **磁盘上的仓库目录一个字节都不动**：移出、恢复、彻底删除都只动数据库；
 * - `project_logos` / `project_transports` 不进快照：它们是能从仓库重算的结论
 *   （logo 会按 README 指纹重新识别、传输方式会在下一次 fetch 重新记住）；
 * - `original_id` 不是外键：项目行已经删了，它只是「原 id 空闲就沿用」的线索
 *   （沿用原 id 能让旧链接/收藏的详情页 id 继续有效）。
 */

/** 快照里的标签：只保存名字与当时的颜色（tag id 不是稳定身份，恢复时按名字找/建）。 */
export interface TrashTag {
  name: string
  color: string | null
}

/** `GET /api/trash` 列表项（不含三张派生表的原始行——那是恢复用的内部细节）。 */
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

interface ProjectRow {
  id: number
  name: string
  path: string
  remote_url: string | null
  is_own: number
  category: string
  record: string
  added_at: string
  sort_order: number
}

interface TrashRow {
  id: number
  original_id: number
  name: string
  path: string
  remote_url: string | null
  is_own: number
  category: string
  record: string
  added_at: string
  sort_order: number
  paused: number
  archived: number
  tags_json: string
  repo_state_json: string | null
  baseline_json: string | null
  alert_json: string | null
  deleted_at: string
}

/**
 * 解析快照里的标签。读不懂就当没有（与 `repo-state.ts` 读 `incoming` 同一个态度：
 * 一段坏元数据不该让整个回收站打不开）；恢复时同理，损失只限这条快照的标签。
 */
function parseTags(json: string): TrashTag[] {
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    const out: TrashTag[] = []
    for (const raw of parsed) {
      if (typeof raw !== 'object' || raw === null) continue
      const { name, color } = raw as { name?: unknown; color?: unknown }
      if (typeof name !== 'string' || name.trim() === '') continue
      out.push({ name, color: typeof color === 'string' ? color : null })
    }
    return out
  } catch {
    return []
  }
}

/**
 * 把项目移进回收站：事务内快照 + 删除项目行（关联表由外键级联清掉）。
 *
 * 返回 `null` = 没有这个项目（路由据此回 404）。`deletedAt` 只给测试注入固定时间用。
 */
export function moveProjectToTrash(
  db: DB,
  id: number,
  deletedAt = new Date().toISOString(),
): { trashId: number; originalId: number } | null {
  const tx = db.transaction(() => {
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      | ProjectRow
      | undefined
    if (!project) return null

    const flags = db
      .prepare('SELECT paused, archived FROM project_flags WHERE project_id = ?')
      .get(id) as { paused: number; archived: number } | undefined
    const tags = db
      .prepare(
        `SELECT t.name, t.color FROM project_tags pt JOIN tags t ON t.id = pt.tag_id
         WHERE pt.project_id = ? ORDER BY t.name COLLATE NOCASE`,
      )
      .all(id) as TrashTag[]

    /*
      三张派生表整行快照（`SELECT *` 原样 JSON 化）：
      - repo_state：检查结论 + 尝试/错误 + 旧基线列；
      - upstream_baselines：带作用域的基线；
      - rewrite_alerts：含 `acknowledged_at` / `acknowledged_sha`——待确认（NULL）的
        告警必须原样恢复成待确认，更新闸才仍然关着。
    */
    const repoState = db.prepare('SELECT * FROM repo_state WHERE project_id = ?').get(id) ?? null
    const baseline =
      db.prepare('SELECT * FROM upstream_baselines WHERE project_id = ?').get(id) ?? null
    const alert = db.prepare('SELECT * FROM rewrite_alerts WHERE project_id = ?').get(id) ?? null

    const info = db
      .prepare(
        `INSERT INTO project_trash
           (original_id, name, path, remote_url, is_own, category, record, added_at, sort_order,
            paused, archived, tags_json, repo_state_json, baseline_json, alert_json, deleted_at)
         VALUES (@originalId, @name, @path, @remoteUrl, @isOwn, @category, @record, @addedAt,
                 @sortOrder, @paused, @archived, @tagsJson, @repoStateJson, @baselineJson,
                 @alertJson, @deletedAt)`,
      )
      .run({
        originalId: project.id,
        name: project.name,
        path: project.path,
        remoteUrl: project.remote_url,
        isOwn: project.is_own,
        category: project.category,
        record: project.record,
        addedAt: project.added_at,
        sortOrder: project.sort_order,
        paused: flags?.paused ?? 0,
        archived: flags?.archived ?? 0,
        tagsJson: JSON.stringify(tags),
        repoStateJson: repoState ? JSON.stringify(repoState) : null,
        baselineJson: baseline ? JSON.stringify(baseline) : null,
        alertJson: alert ? JSON.stringify(alert) : null,
        deletedAt,
      })

    // 只删 DB 行：外键级联清掉 project_tags / project_flags / repo_state /
    // upstream_baselines / rewrite_alerts（以及可重算的 project_logos / project_transports）。
    deleteProject(db, id)

    return { trashId: Number(info.lastInsertRowid), originalId: project.id }
  })
  return tx()
}

/** 回收站列表：最近删的在前（同一时刻按 id 倒序，保证顺序稳定）。 */
export function listTrash(db: DB): TrashItem[] {
  const rows = db
    .prepare('SELECT * FROM project_trash ORDER BY deleted_at DESC, id DESC')
    .all() as TrashRow[]
  return rows.map((r) => ({
    id: r.id,
    originalId: r.original_id,
    name: r.name,
    path: r.path,
    category: r.category,
    record: r.record,
    tags: parseTags(r.tags_json),
    paused: r.paused === 1,
    archived: r.archived === 1,
    addedAt: r.added_at,
    deletedAt: r.deleted_at,
  }))
}

/** 回收站里有多少条（设置页/工具栏显示用）。 */
export function countTrash(db: DB): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM project_trash').get() as { n: number }
  return row.n
}

export type RestoreTrashResult =
  | {
      ok: true
      project: ProjectDetail
      projectId: number
      trashId: number
      /** 是否沿用了删除前的 id（原 id 仍空闲时为 true；被占用则分配了新 id） */
      reusedOriginalId: boolean
    }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'path_conflict'; path: string }

/** 三张派生表的列清单：恢复时按白名单写回，快照里多出来的键不会被拼进 SQL。 */
const REPO_STATE_COLUMNS = [
  'project_id',
  'checked_at',
  'status',
  'ahead',
  'behind',
  'verdict',
  'can_pull',
  'upstream_sha',
  'incoming',
  'attempt_at',
  'attempt_status',
  'error',
] as const
const BASELINE_COLUMNS = ['project_id', 'remote', 'upstream_ref', 'sha', 'updated_at'] as const
const ALERT_COLUMNS = [
  'project_id',
  'remote',
  'upstream_ref',
  'baseline_sha',
  'observed_sha',
  'verdict',
  'detected_at',
  'acknowledged_at',
  'acknowledged_sha',
] as const

/**
 * 解析快照里的原始行。**失败就抛**（不跳过）：待确认告警如果因为快照坏了被静默丢掉，
 * 更新闸会悄悄松开——宁可恢复失败、项目留在回收站，也不能恢复出一个「看起来正常、
 * 实际没了告警」的项目。
 */
function parseRawRow(table: string, json: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error(`回收站里的 ${table} 快照不是合法 JSON，无法恢复`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`回收站里的 ${table} 快照形状不对，无法恢复`)
  }
  return parsed as Record<string, unknown>
}

/** 把快照的一行按列白名单写回，`project_id` 一律映射到恢复后的新 id。 */
function insertRawRow(
  db: DB,
  table: string,
  columns: readonly string[],
  row: Record<string, unknown>,
  projectId: number,
): void {
  const params: Record<string, unknown> = { project_id: projectId }
  for (const column of columns) {
    if (column === 'project_id') continue
    if (!(column in row)) {
      throw new Error(`回收站里的 ${table} 快照缺少列 ${column}，无法恢复`)
    }
    params[column] = row[column]
  }
  const placeholders = columns.map((c) => `@${c}`)
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`).run(
    params,
  )
}

/** 插入 projects 行：原 id 空闲就显式沿用，否则让 SQLite 分配新 id。 */
function insertRestoredProject(db: DB, trash: TrashRow, explicitId: number | null): number {
  const params = {
    name: trash.name,
    path: trash.path,
    remoteUrl: trash.remote_url,
    isOwn: trash.is_own,
    category: trash.category,
    record: trash.record,
    addedAt: trash.added_at,
    sortOrder: trash.sort_order,
  }
  if (explicitId !== null) {
    const info = db
      .prepare(
        `INSERT INTO projects
           (id, name, path, remote_url, category, is_own, record, added_at, sort_order)
         VALUES (@id, @name, @path, @remoteUrl, @category, @isOwn, @record, @addedAt, @sortOrder)`,
      )
      .run({ ...params, id: explicitId })
    return Number(info.lastInsertRowid)
  }
  const info = db
    .prepare(
      `INSERT INTO projects (name, path, remote_url, category, is_own, record, added_at, sort_order)
       VALUES (@name, @path, @remoteUrl, @category, @isOwn, @record, @addedAt, @sortOrder)`,
    )
    .run(params)
  return Number(info.lastInsertRowid)
}

/**
 * 从回收站恢复一个项目（事务内完成：写项目 + 标志 + 标签 + 三张派生表原始行，再删回收站行）。
 *
 * - 回收站里没有 → `{ ok:false, reason:'not_found' }`（路由 404）；
 * - 路径已在清单里（大小写不敏感）→ `{ ok:false, reason:'path_conflict' }`（路由 409）。
 *   这里**不排除任何 id**：回收站这一条已经不在 `projects` 表里，表里同路径的任何一行
 *   都是另一个项目（哪怕它复用了原 id），都算冲突；否则恢复会撞上 `lower(path)` 唯一索引。
 *
 * 标签：缺失的按快照颜色创建；已存在的保留它**现在**的颜色（用户可能在项目删除后改过）。
 * 派生表：整行原样写回（`checked_at` / `attempt_*` / `acknowledged_*` 都不动），只换
 * `project_id`——待确认改写告警恢复后仍是待确认，`/api/updates/apply` 的闸继续拦住。
 */
export function restoreTrash(db: DB, trashId: number): RestoreTrashResult {
  const tx = db.transaction((): RestoreTrashResult => {
    const trash = db.prepare('SELECT * FROM project_trash WHERE id = ?').get(trashId) as
      | TrashRow
      | undefined
    if (!trash) return { ok: false, reason: 'not_found' }

    if (pathExists(db, trash.path)) {
      return { ok: false, reason: 'path_conflict', path: trash.path }
    }

    const originalTaken =
      db.prepare('SELECT 1 AS hit FROM projects WHERE id = ?').get(trash.original_id) !== undefined
    const projectId = insertRestoredProject(db, trash, originalTaken ? null : trash.original_id)

    setProjectFlags(db, projectId, {
      paused: trash.paused === 1,
      archived: trash.archived === 1,
    })

    // 标签按名字重挂：缺失的按快照重建，已存在的保留原颜色（不覆盖用户改过的颜色）。
    const findTag = db.prepare('SELECT id FROM tags WHERE name = ?')
    const insertTag = db.prepare('INSERT INTO tags (name, color) VALUES (?, ?)')
    const linkTag = db.prepare(
      'INSERT OR IGNORE INTO project_tags (project_id, tag_id) VALUES (?, ?)',
    )
    for (const tag of parseTags(trash.tags_json)) {
      const existing = findTag.get(tag.name) as { id: number } | undefined
      const tagId = existing
        ? existing.id
        : Number(insertTag.run(tag.name, tag.color).lastInsertRowid)
      linkTag.run(projectId, tagId)
    }

    if (trash.repo_state_json !== null) {
      insertRawRow(
        db,
        'repo_state',
        REPO_STATE_COLUMNS,
        parseRawRow('repo_state', trash.repo_state_json),
        projectId,
      )
    }
    if (trash.baseline_json !== null) {
      insertRawRow(
        db,
        'upstream_baselines',
        BASELINE_COLUMNS,
        parseRawRow('upstream_baselines', trash.baseline_json),
        projectId,
      )
    }
    if (trash.alert_json !== null) {
      insertRawRow(
        db,
        'rewrite_alerts',
        ALERT_COLUMNS,
        parseRawRow('rewrite_alerts', trash.alert_json),
        projectId,
      )
    }

    db.prepare('DELETE FROM project_trash WHERE id = ?').run(trashId)

    const project = getProject(db, projectId)
    if (!project) throw new Error('回收站恢复后项目读不回来')
    return {
      ok: true,
      project,
      projectId,
      trashId,
      reusedOriginalId: !originalTaken,
    }
  })
  return tx()
}

/** 彻底删除一条回收站记录（只删快照，不动磁盘）。返回是否真的删到了行。 */
export function purgeTrash(db: DB, trashId: number): boolean {
  return db.prepare('DELETE FROM project_trash WHERE id = ?').run(trashId).changes > 0
}
