import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { config } from '../config.ts'
import { migrations } from './migrations.ts'
import { readAppliedMigrations, verifySchema, writeSchemaMeta } from './schema.ts'

export type DB = Database.Database

export function openDatabase(file: string = config.dbFile): DB {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  }

  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  try {
    migrate(db)
  } catch (err) {
    // 迁移 / 兼容性检查失败时不要把半开的连接（和 WAL 句柄）留给调用方：
    // 关掉再抛，错误本身（比如 SchemaCompatibilityError）原样交给上层。
    db.close()
    throw err
  }
  return db
}

function migrate(db: DB): void {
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
  verifySchema(db)

  const applied = new Set(readAppliedMigrations(db).map((m) => m.id))
  for (const m of migrations) {
    if (applied.has(m.id)) continue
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
