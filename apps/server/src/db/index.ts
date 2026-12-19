import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { config } from '../config.ts'
import { createBackup, resolveBackupsDir } from '../lib/backups.ts'
import { migrations } from './migrations.ts'
import { verifySchema, writeSchemaMeta } from './schema.ts'

export type DB = Database.Database

export interface OpenDatabaseOptions {
  /**
   * 迁移前自动备份写去哪（见 `lib/backups.ts`）。`undefined` = 默认规则（环境变量
   * `GIT_NEST_BACKUPS_DIR` 或数据库同目录的 `backups/`）；`null` = 显式禁用。
   * 内存库（`:memory:`）默认解析为 null，不会把测试备份写进仓库的 `data/`。
   */
  backupsDir?: string | null
}

export function openDatabase(file: string = config.dbFile, options: OpenDatabaseOptions = {}): DB {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  }

  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  try {
    migrate(db, options)
  } catch (err) {
    // 迁移 / 兼容性检查 / 迁移前备份失败时不要把半开的连接（和 WAL 句柄）留给调用方：
    // 关掉再抛，错误本身（SchemaCompatibilityError / BackupError）原样交给上层。
    db.close()
    throw err
  }
  return db
}

function migrate(db: DB, options: OpenDatabaseOptions = {}): void {
  /*
    这两张元数据表在这里 bootstrap，不依赖任何迁移：它们要在**应用迁移之前**就能读写。
    - `schema_migrations`：按 id 记哪些迁移做过（老机制）；
    - `schema_meta`：存迁移内容指纹与库指纹（`db/schema.ts`）。
      不能等 010 建——旧库启动时要在跑 010 之前先验指纹。
  */
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id         TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS schema_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`)

  /*
    **先验再迁**：未知的已应用迁移 / 已应用迁移的内容被改过 → 抛 SchemaCompatibilityError。
    旧库（还没有 migration_checksums 记录）在这里不判漂移，以当前代码为基线；
    只差待应用迁移（`missing`）是正常状态，不拦。
  */
  const evaluation = verifySchema(db)

  const applied = new Set(evaluation.appliedIds)
  const pending = migrations.filter((m) => !applied.has(m.id))
  /*
    升级旧库之前先留一份整库快照：迁移可能建表/删表（010 就删了 update_checks），
    万一升级本身出错，这是唯一能回到旧结构的副本。

    只在「旧库确有数据」且「真的有迁移要跑」时备份：
    - `applied.size === 0` = 全新库，没有任何用户数据，备出来只是空库（别在每次
      初始化时造垃圾文件，也让备份列表保持干净）；
    - 没有待应用迁移 = 普通启动，不备份。

    备份失败直接抛 `BackupError`：此时**一条迁移都还没跑**，`openDatabase` 会关库后
    原样抛出；`index.ts` 把它当成「启动失败」友好退出，绝不带着半升级的库继续跑。
    目录由 `resolveBackupsDir` 决定（`:memory:` / 显式 null → 跳过；默认数据库同目录）。
  */
  if (applied.size > 0 && pending.length > 0) {
    const backupsDir = resolveBackupsDir(db.name, options.backupsDir)
    if (backupsDir !== null) {
      createBackup(db, { reason: 'pre-migration', dir: backupsDir })
    }
  }

  for (const m of pending) {
    const run = db.transaction(() => {
      db.exec(m.sql)
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        m.id,
        new Date().toISOString(),
      )
    })
    run()
  }

  // 全部迁移应用完之后才落指纹：中途崩了下次启动还能按「没有记录」重新走基线。
  writeSchemaMeta(db)
}
