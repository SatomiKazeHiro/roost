import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { migrations } from '../src/db/migrations.ts'
import {
  SchemaCompatibilityError,
  assertSchemaCompatible,
  evaluateSchema,
  migrationChecksum,
  readAppliedMigrations,
  schemaFingerprint,
  schemaStatus,
  verifySchema,
} from '../src/db/schema.ts'

/**
 * schema 指纹与兼容性校验（第 3 批）。
 *
 * 要钉住的行为：
 * - 指纹稳定、按约定的公式算（导出 JSON 带的也是它）；
 * - 新库 / 删除旧表后状态正常；`GET /api/schema` 形状稳定；
 * - 未知迁移、已应用迁移内容被改过 → 启动**抛错中止**，绝不静默按错结构读写；
 * - 旧库（001–009、没有指纹、旧 001 建的流水表还在）首次启动 → 走基线、补 010、删旧表，不报错；
 * - 新增迁移（010）的正常升级：前缀指纹一致 → 只补新迁移并更新记录；
 * - 重复打开同一个文件不报错；
 * - 新库不再建 `update_checks`。
 */

const sha256 = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex')

let root: string

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-schema-')))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const dbFile = (name: string) => path.join(root, name)

/** 绕开 `openDatabase` 的 migrate，直接改库文件（模拟「另一个版本的程序」留下的状态）。 */
function withRaw<T>(file: string, fn: (db: Database.Database) => T): T {
  const raw = new Database(file)
  try {
    return fn(raw)
  } finally {
    raw.close()
  }
}

const tableNames = (db: DB): Set<string> =>
  new Set(
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(
      (r) => r.name,
    ),
  )

describe('指纹公式与稳定性', () => {
  it('migrationChecksum = sha256(id + "\\n" + sql)，改 id 或 sql 都会变', () => {
    const a = { id: '001_a', sql: 'CREATE TABLE a(x)' }
    expect(migrationChecksum(a)).toBe(sha256('001_a\nCREATE TABLE a(x)'))
    expect(migrationChecksum(a)).toMatch(/^[0-9a-f]{64}$/)
    expect(migrationChecksum(a)).not.toBe(migrationChecksum({ ...a, sql: 'CREATE TABLE a(y)' }))
    expect(migrationChecksum(a)).not.toBe(migrationChecksum({ ...a, id: '002_a' }))
  })

  it('schemaFingerprint 稳定，且按约定公式由全部迁移的 id + checksum 决定', () => {
    expect(schemaFingerprint()).toBe(schemaFingerprint())
    expect(schemaFingerprint()).toMatch(/^[0-9a-f]{64}$/)
    const expected = sha256(
      JSON.stringify(
        migrations.map((m) => ({ id: m.id, checksum: sha256(`${m.id}\n${m.sql}`) })),
      ),
    )
    expect(schemaFingerprint()).toBe(expected)
    // 010 是本批新增的；001 已不再建 update_checks（旧表由 010 删）
    expect(migrations.map((m) => m.id)).toContain('010_data_safety')
  })
})

describe('evaluateSchema / assertSchemaCompatible（纯函数）', () => {
  const fake = [
    { id: '001_a', sql: 'CREATE TABLE a(x)' },
    { id: '002_b', sql: 'CREATE TABLE b(x)' },
  ]
  const checksumOf = (id: string) => migrationChecksum(fake.find((m) => m.id === id)!)

  it('缺待应用迁移不算不兼容（正常升级会补上）；ok 仍是 false', () => {
    const e = evaluateSchema({ appliedIds: ['001_a'], storedChecksums: null, migrations: fake })
    expect(e.missing).toEqual(['002_b'])
    expect(e.unknownApplied).toEqual([])
    expect(e.checksumMismatch).toEqual([])
    expect(e.ok).toBe(false)
    expect(() => assertSchemaCompatible(e)).not.toThrow()
    expect(e.fingerprint).toBe(
      sha256(JSON.stringify(fake.map((m) => ({ id: m.id, checksum: migrationChecksum(m) })))),
    )
  })

  it('库里有当前程序不认识的迁移 → 抛错（「数据库由更新版本创建」）', () => {
    const e = evaluateSchema({
      appliedIds: ['001_a', '002_b', '003_from_future'],
      storedChecksums: null,
      migrations: fake,
    })
    expect(e.unknownApplied).toEqual(['003_from_future'])
    expect(e.ok).toBe(false)
    expect(() => assertSchemaCompatible(e)).toThrow(SchemaCompatibilityError)
    expect(() => assertSchemaCompatible(e)).toThrow(/更新版本/)
    expect(() => assertSchemaCompatible(e)).toThrow(/003_from_future/)
  })

  it('已应用且存过 checksum 的迁移内容漂移 → 抛错（结构指纹不一致）', () => {
    const drift = evaluateSchema({
      appliedIds: ['001_a', '002_b'],
      storedChecksums: { '001_a': 'deadbeef'.repeat(8), '002_b': checksumOf('002_b') },
      migrations: fake,
    })
    expect(drift.checksumMismatch).toEqual(['001_a'])
    expect(drift.ok).toBe(false)
    expect(() => assertSchemaCompatible(drift)).toThrow(SchemaCompatibilityError)
    expect(() => assertSchemaCompatible(drift)).toThrow(/指纹/)
    expect(() => assertSchemaCompatible(drift)).toThrow(/001_a/)
  })

  it('旧库没有指纹记录 → 不判漂移（以当前代码为基线）', () => {
    const legacy = evaluateSchema({
      appliedIds: ['001_a', '002_b'],
      storedChecksums: null,
      migrations: fake,
    })
    expect(legacy.checksumMismatch).toEqual([])
    expect(legacy.ok).toBe(true)
    expect(() => assertSchemaCompatible(legacy)).not.toThrow()
  })

  it('只比对「已应用且存过」的迁移：没存过的不算漂移', () => {
    const e = evaluateSchema({
      appliedIds: ['001_a'],
      storedChecksums: { '002_b': checksumOf('002_b') },
      migrations: fake,
    })
    expect(e.checksumMismatch).toEqual([])
  })
})

describe('新库 / schemaStatus / GET /api/schema', () => {
  it('新库：迁移全部应用、指纹落库、状态 ok、不再建 update_checks', () => {
    const db = openDatabase(':memory:')
    try {
      const st = schemaStatus(db)
      expect(st.ok).toBe(true)
      expect(st.fingerprint).toBe(schemaFingerprint())
      expect(st.expected).toEqual(migrations.map((m) => m.id))
      expect(st.applied.map((a) => a.id)).toEqual(st.expected)
      expect(st.applied.every((a) => a.appliedAt.length > 0)).toBe(true)
      expect(st.storedFingerprint).toBe(schemaFingerprint())
      expect(st.checksumMismatch).toEqual([])
      expect(st.unknownApplied).toEqual([])

      const meta = new Map(
        (
          db.prepare('SELECT key, value FROM schema_meta').all() as { key: string; value: string }[]
        ).map((r) => [r.key, r.value]),
      )
      const stored = JSON.parse(meta.get('migration_checksums') ?? 'null') as Record<
        string,
        string
      > | null
      expect(stored).not.toBeNull()
      for (const m of migrations) expect(stored?.[m.id]).toBe(migrationChecksum(m))
      expect(meta.get('schema_fingerprint')).toBe(schemaFingerprint())

      const tables = tableNames(db)
      expect(tables.has('update_checks')).toBe(false)
      expect(tables.has('project_trash')).toBe(true)
    } finally {
      db.close()
    }
  })

  it('GET /api/schema 返回契约形状（ok / fingerprint / migrations / applied / storedFingerprint）', async () => {
    const db = openDatabase(':memory:')
    const app = buildApp({ db, logger: false }).app
    try {
      const res = await app.inject({ method: 'GET', url: '/api/schema' })
      expect(res.statusCode).toBe(200)
      const body = res.json() as {
        ok: boolean
        fingerprint: string
        migrations: { id: string }[]
        applied: { id: string; appliedAt: string }[]
        storedFingerprint: string
      }
      expect(body.ok).toBe(true)
      expect(body.fingerprint).toBe(schemaFingerprint())
      expect(body.storedFingerprint).toBe(schemaFingerprint())
      expect(body.migrations).toEqual(migrations.map((m) => ({ id: m.id })))
      expect(body.applied.map((a) => a.id)).toEqual(migrations.map((m) => m.id))
      expect(body.applied[0]?.appliedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    } finally {
      await app.close()
      db.close()
    }
  })
})

describe('文件库与兼容性检查', () => {
  it('重复打开同一个数据库文件不报错（第二次全部已应用、指纹一致）', () => {
    const file = dbFile('reopen.db')
    const first = openDatabase(file)
    const before = schemaStatus(first)
    first.close()

    const second = openDatabase(file)
    try {
      const after = schemaStatus(second)
      expect(after.ok).toBe(true)
      expect(after.fingerprint).toBe(before.fingerprint)
      expect(after.applied).toEqual(before.applied)
      expect(after.storedFingerprint).toBe(before.storedFingerprint)
    } finally {
      second.close()
    }
  })

  it('库里出现当前程序不认识的迁移 → openDatabase 抛 SchemaCompatibilityError，不静默继续', () => {
    const file = dbFile('future.db')
    openDatabase(file).close()
    withRaw(file, (raw) => {
      raw
        .prepare(`INSERT INTO schema_migrations (id, applied_at) VALUES ('999_from_future', ?)`)
        .run(new Date().toISOString())
    })

    expect(() => openDatabase(file)).toThrow(SchemaCompatibilityError)
    try {
      openDatabase(file)
      throw new Error('应当抛 SchemaCompatibilityError')
    } catch (err) {
      expect(err).toBeInstanceOf(SchemaCompatibilityError)
      const message = (err as Error).message
      expect(message).toContain('999_from_future')
      expect(message).toContain('更新版本')
    }

    // 库里原样未动；不抛错的 schemaStatus 能把问题列出来（供排查）
    withRaw(file, (raw) => {
      const st = schemaStatus(raw)
      expect(st.ok).toBe(false)
      expect(st.unknownApplied).toEqual(['999_from_future'])
      expect(st.checksumMismatch).toEqual([])
    })
  })

  it('已应用迁移的 checksum 被改过 → openDatabase 抛错；schemaStatus 列出漂移项', () => {
    const file = dbFile('drift.db')
    openDatabase(file).close()
    withRaw(file, (raw) => {
      const row = raw
        .prepare(`SELECT value FROM schema_meta WHERE key = 'migration_checksums'`)
        .get() as { value: string }
      const checksums = JSON.parse(row.value) as Record<string, string>
      checksums['001_init'] = 'deadbeef'.repeat(8)
      raw
        .prepare(`UPDATE schema_meta SET value = ? WHERE key = 'migration_checksums'`)
        .run(JSON.stringify(checksums))
    })

    withRaw(file, (raw) => {
      const st = schemaStatus(raw)
      expect(st.ok).toBe(false)
      expect(st.checksumMismatch).toEqual(['001_init'])
      expect(st.unknownApplied).toEqual([])
      // 不经过 migrate 的纯校验同样要抛
      expect(() => verifySchema(raw)).toThrow(SchemaCompatibilityError)
    })

    expect(() => openDatabase(file)).toThrow(SchemaCompatibilityError)
    try {
      openDatabase(file)
      throw new Error('应当抛 SchemaCompatibilityError')
    } catch (err) {
      expect(err).toBeInstanceOf(SchemaCompatibilityError)
      const message = (err as Error).message
      expect(message).toContain('001_init')
      expect(message).toContain('指纹')
    }
  })

  it('库里记的总指纹与当前代码不一致：schemaStatus.ok=false；启动本身不拒绝并把它写回当前值', () => {
    const file = dbFile('fingerprint-only.db')
    openDatabase(file).close()
    withRaw(file, (raw) => {
      raw.prepare(`UPDATE schema_meta SET value = 'old-fingerprint' WHERE key = 'schema_fingerprint'`).run()
    })

    withRaw(file, (raw) => {
      const st = schemaStatus(raw)
      expect(st.ok).toBe(false)
      expect(st.checksumMismatch).toEqual([])
      expect(st.unknownApplied).toEqual([])
      expect(st.storedFingerprint).toBe('old-fingerprint')
      expect(st.fingerprint).toBe(schemaFingerprint())
    })

    // 结构本身没被改过 → 不拦启动；`writeSchemaMeta` 把总指纹写回当前值（自愈）
    const db = openDatabase(file)
    try {
      const st = schemaStatus(db)
      expect(st.ok).toBe(true)
      expect(st.storedFingerprint).toBe(schemaFingerprint())
    } finally {
      db.close()
    }
  })

  /*
    旧库首次升级到本版本：
    - `schema_migrations` 里只有 001–009（010 还没做过）；
    - `schema_meta` 根本没有（上一版没有指纹机制）——所以即使 001 的 SQL 与旧版不同
      （旧 001 建过 update_checks），也不能判漂移，要以当前代码为基线；
    - 旧库里还留着 update_checks 表与数据。
    预期：不报错，补 010（建回收站、删旧表），指纹从这一版开始记录，用户数据原样还在。
  */
  it('旧库（001–009、无指纹、旧 update_checks 表还在）首次启动：走基线 + 补 010 + 删旧表', () => {
    const file = dbFile('legacy.db')
    const seed = openDatabase(file)
    seed
      .prepare(
        `INSERT INTO projects (name, path, category, added_at) VALUES ('老项目', 'C:/old/repo', 'tools', ?)`,
      )
      .run('2026-01-01T00:00:00.000Z')
    seed.close()

    withRaw(file, (raw) => {
      raw.exec('DROP TABLE project_trash')
      raw.prepare(`DELETE FROM schema_migrations WHERE id = '010_data_safety'`).run()
      raw.exec('DROP TABLE schema_meta')
      // 造出上一版 001 建过的那张只写不读流水表（新 001 已经不再建它）
      raw.exec(`CREATE TABLE update_checks (
        id           INTEGER PRIMARY KEY,
        project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        checked_at   TEXT NOT NULL,
        status       TEXT NOT NULL,
        ahead_count  INTEGER,
        behind_count INTEGER,
        detail       TEXT
      )`)
      raw.exec('CREATE INDEX idx_update_checks_project ON update_checks(project_id, checked_at DESC)')
      raw
        .prepare(`INSERT INTO update_checks (project_id, checked_at, status) VALUES (1, ?, 'behind')`)
        .run('2026-01-01T00:00:00.000Z')
    })

    // 第一次打开 = 旧库升级；关掉再开一次验证升级后的库可以正常重复启动
    const upgraded = openDatabase(file)
    upgraded.close()
    const db = openDatabase(file)
    try {
      const tables = tableNames(db)
      expect(tables.has('project_trash')).toBe(true)
      expect(tables.has('update_checks')).toBe(false)
      expect(tables.has('schema_meta')).toBe(true)

      expect(readAppliedMigrations(db).map((m) => m.id)).toEqual(migrations.map((m) => m.id))
      // 用户数据还在
      expect(db.prepare('SELECT name, path, category FROM projects').get()).toEqual({
        name: '老项目',
        path: 'C:/old/repo',
        category: 'tools',
      })

      // 指纹从这一版开始记录；此后就能严格比对了
      const st = schemaStatus(db)
      expect(st.ok).toBe(true)
      expect(st.unknownApplied).toEqual([])
      expect(st.checksumMismatch).toEqual([])
      expect(st.storedFingerprint).toBe(schemaFingerprint())
      const meta = db
        .prepare(`SELECT value FROM schema_meta WHERE key = 'migration_checksums'`)
        .get() as { value: string }
      const checksums = JSON.parse(meta.value) as Record<string, string>
      const m010 = migrations.find((m) => m.id === '010_data_safety')
      expect(m010).toBeTruthy()
      expect(checksums['010_data_safety']).toBe(migrationChecksum(m010!))
      expect(checksums['001_init']).toBe(migrationChecksum(migrations[0]!))
    } finally {
      db.close()
    }
  })

  /*
    新增迁移（010）的正常升级路径：库是「上一版」建的（指纹记到 009 为止），
    001–009 的 checksum 与当前代码一致 → 不判漂移，只补 010 并更新指纹记录。
  */
  it('新增迁移的正常升级：前缀指纹一致 → 只补 010 并更新记录', () => {
    const file = dbFile('upgrade.db')
    openDatabase(file).close()
    withRaw(file, (raw) => {
      raw.exec('DROP TABLE project_trash')
      raw.prepare(`DELETE FROM schema_migrations WHERE id = '010_data_safety'`).run()
      const row = raw
        .prepare(`SELECT value FROM schema_meta WHERE key = 'migration_checksums'`)
        .get() as { value: string }
      const checksums = JSON.parse(row.value) as Record<string, string>
      delete checksums['010_data_safety']
      raw
        .prepare(`UPDATE schema_meta SET value = ? WHERE key = 'migration_checksums'`)
        .run(JSON.stringify(checksums))
      raw.prepare(`UPDATE schema_meta SET value = 'old-fingerprint' WHERE key = 'schema_fingerprint'`).run()
    })

    const db = openDatabase(file)
    try {
      const st = schemaStatus(db)
      expect(st.ok).toBe(true)
      expect(st.checksumMismatch).toEqual([])
      expect(st.unknownApplied).toEqual([])
      expect(st.applied.map((a) => a.id)).toContain('010_data_safety')
      expect(st.storedFingerprint).toBe(schemaFingerprint())
      expect(tableNames(db).has('project_trash')).toBe(true)
      expect(tableNames(db).has('update_checks')).toBe(false)
    } finally {
      db.close()
    }
  })
})
