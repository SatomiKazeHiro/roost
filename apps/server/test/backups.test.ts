import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { migrations } from '../src/db/migrations.ts'
import {
  BACKUP_REASON_LABEL,
  BACKUP_RETENTION,
  BackupError,
  createBackup,
  latestBackup,
  listBackups,
  pruneBackups,
  resolveBackupsDir,
  type BackupInfo,
  type BackupReason,
} from '../src/lib/backups.ts'

/**
 * 轻量版数据库备份（第 3 批补做）。
 *
 * 要钉住的行为：
 * - **整库快照是 WAL 安全的**：连接不关、已提交数据还在 `-wal` 里时备份，打开备份能读到；
 *   备份自包含（旁边没有 `-wal`/`-shm`，journal_mode=delete）；
 * - **不覆盖**：同秒连备得到 `-2`/`-3`；list 新→旧（mtime 优先、同毫秒用时间戳+后缀兜底）；
 * - **按 reason 各自保留**（manual 10 / pre-migration 5 / pre-import 5 / pre-purge 3），
 *   不跨原因互相挤掉，非备份文件不碰；
 * - **迁移前自动备份**：只有「旧库 + 有待应用迁移」才做；全新库不做；备份失败时一条迁移
 *   都不跑、连接关闭，修好后重启还能升级；默认目录是数据库同目录 `backups/`；
 * - **导入前自动备份**：备份里是导入前的库；备份失败 → 500 `backup_failed` 且一条都不导；
 * - **清空回收站前自动备份**：备份里有回收站行；连续彻底删除时同批合并（复用 mtime 严格
 *   晚于 deletedAt 的最近 pre-purge 备份），新入回收站的条目一定另拍；备份失败不删；
 * - **API**：`GET /api/data/backups` / `POST /api/data/backup` 的形状与错误码；
 *   内存库默认 `backupsDir=null`（不写仓库 `data/`）。
 *
 * 所有文件都落在临时目录；备份目录全部注入或来自临时库同目录，绝不写仓库的 `data/`。
 */

const json = { 'content-type': 'application/json' }
const ENV_KEY = 'GIT_NEST_BACKUPS_DIR'
const MANUAL_NAME = /^git-nest-manual-\d{8}-\d{6}(?:-\d+)?\.db$/
const PRE_MIGRATION_NAME = /^git-nest-pre-migration-\d{8}-\d{6}(?:-\d+)?\.db$/
const PRE_IMPORT_NAME = /^git-nest-pre-import-\d{8}-\d{6}(?:-\d+)?\.db$/
const PRE_PURGE_NAME = /^git-nest-pre-purge-\d{8}-\d{6}(?:-\d+)?\.db$/

type FastifyApp = ReturnType<typeof buildApp>['app']

interface AppCtx {
  db: DB
  app: FastifyApp
  exportsDir: string
  /** 测试里实际传入的 backupsDir（未传 = 内存库默认的 null） */
  backupsDir: string | null
}

let root: string
let dirSeq = 0
let originalBackupEnv: string | undefined
const apps: { app: FastifyApp; db: DB }[] = []
const dbs: DB[] = []

/** 隔离环境变量：本文件默认在「没有 GIT_NEST_BACKUPS_DIR」下跑（单独用例会自己设置再还原）。 */
beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-backups-')))
  originalBackupEnv = process.env[ENV_KEY]
  delete process.env[ENV_KEY]
})

afterEach(async () => {
  vi.useRealTimers()
  while (apps.length > 0) {
    const { app, db } = apps.pop()!
    await app.close()
    try {
      db.close()
    } catch {
      // 用例里可能已经手动关过
    }
  }
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close()
    } catch {
      // 用例里可能已经手动关过
    }
  }
})

afterAll(() => {
  if (originalBackupEnv === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = originalBackupEnv
  fs.rmSync(root, { recursive: true, force: true })
})

function tempDir(name: string): string {
  dirSeq += 1
  const dir = path.join(root, `${name}-${dirSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function trackDb(db: DB): DB {
  dbs.push(db)
  return db
}

function trackApp(db: DB, app: FastifyApp): void {
  apps.push({ app, db })
}

/** 临时建一个目录并返回路径（POST /projects 要求目录真实存在）。 */
function makeProjectDir(name: string): string {
  return tempDir(`repo-${name}`)
}

/** 内存库 + 注入临时 exportsDir；backupsDir 不传时就是内存库默认（null）。 */
function memoryApp(tag: string, options: { backupsDir?: string | null } = {}): AppCtx {
  const db = openDatabase(':memory:')
  const exportsDir = tempDir(`${tag}-exports`)
  const app = buildApp({
    db,
    logger: false,
    exportsDir,
    ...(options.backupsDir === undefined ? {} : { backupsDir: options.backupsDir }),
  }).app
  trackApp(db, app)
  return {
    db,
    app,
    exportsDir,
    backupsDir: options.backupsDir === undefined ? null : options.backupsDir,
  }
}

/** 在当前测试期间设置/清除 GIT_NEST_BACKUPS_DIR，结束后还原。 */
function withBackupsEnv<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env[ENV_KEY]
  if (value === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = value
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = previous
  }
}

/** 用只读连接打开一个库文件（备份产物 / 迁移后核对用），用完即关。 */
function withRawDb<T>(file: string, fn: (db: DB) => T): T {
  const raw = new Database(file, { readonly: true, fileMustExist: true })
  try {
    return fn(raw)
  } finally {
    raw.close()
  }
}

function count(db: DB, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
}

function readMigrationIds(db: DB): string[] {
  return (db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: string }[]).map(
    (r) => r.id,
  )
}

/** 当前代码里 010 之前的迁移（用来手工构造「上一版的旧库」）。 */
const LEGACY_MIGRATIONS = migrations.filter((m) => m.id < '010_data_safety')
const ALL_MIGRATION_IDS = migrations.map((m) => m.id)

/**
 * 手工构造上一版的库：001–009 已应用、没有 `schema_meta`（还没有指纹机制）、保留旧版
 * 001 建过的只写不读流水表 `update_checks`（010 会删它），并放一个用户项目。
 */
function buildLegacyDb(file: string, projectName = '老项目'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const raw = new Database(file)
  try {
    raw.exec(`CREATE TABLE schema_migrations (
      id         TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`)
    for (const m of LEGACY_MIGRATIONS) {
      raw.exec(m.sql)
      raw
        .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run(m.id, '2026-01-01T00:00:00.000Z')
    }
    raw
      .prepare(`INSERT INTO projects (name, path, category, added_at) VALUES (?, ?, 'tools', ?)`)
      .run(projectName, 'C:/old/repo', '2026-01-01T00:00:00.000Z')
    raw.exec(`CREATE TABLE update_checks (
      id           INTEGER PRIMARY KEY,
      project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      checked_at   TEXT NOT NULL,
      status       TEXT NOT NULL,
      ahead_count  INTEGER,
      behind_count INTEGER,
      detail       TEXT
    )`)
    raw
      .prepare(`INSERT INTO update_checks (project_id, checked_at, status) VALUES (1, ?, 'behind')`)
      .run('2026-01-01T00:00:00.000Z')
  } finally {
    raw.close()
  }
}

/* ============================================================ 配置：目录解析 */

describe('resolveBackupsDir', () => {
  it('显式 null 禁用（压过 env）；显式字符串压过 env；env 非空生效', () => {
    withBackupsEnv('/env/backups', () => {
      expect(resolveBackupsDir('C:/app/data/git-nest.db', null)).toBeNull()
      expect(resolveBackupsDir('C:/app/data/git-nest.db', '/explicit/backups')).toBe('/explicit/backups')
      expect(resolveBackupsDir('C:/app/data/git-nest.db')).toBe('/env/backups')
      // 按约定顺序：env 的判断在内存库之前（显式 null 才是最高优先级的禁用）。
      expect(resolveBackupsDir(':memory:')).toBe('/env/backups')
    })
  })

  it('无 env：内存库/空文件名 → null；文件库 → 同目录 backups/（与 exports/ 同级）', () => {
    withBackupsEnv(undefined, () => {
      expect(resolveBackupsDir(':memory:', undefined)).toBeNull()
      expect(resolveBackupsDir('', undefined)).toBeNull()
      const dbFile = path.join(root, 'data-layout', 'git-nest.db')
      expect(resolveBackupsDir(dbFile)).toBe(path.join(root, 'data-layout', 'backups'))
      // 空字符串视为「没配」，继续落到默认规则；不会把备份写进进程当前目录。
      expect(resolveBackupsDir(dbFile, '')).toBe(path.join(root, 'data-layout', 'backups'))
      withBackupsEnv('', () => {
        expect(resolveBackupsDir(dbFile)).toBe(path.join(root, 'data-layout', 'backups'))
      })
    })
  })
})

/* ============================================================ 快照：VACUUM INTO */

describe('createBackup · VACUUM INTO 整库快照', () => {
  it('连接不关、数据还在 WAL 里时备份：备份能读到已提交项目，自包含且旁边无 -wal/-shm', () => {
    const work = tempDir('wal-snapshot')
    const dbFile = path.join(work, 'git-nest.db')
    const backupsDir = path.join(work, 'backups')
    const db = trackDb(openDatabase(dbFile, { backupsDir }))

    db.prepare(`INSERT INTO projects (name, path, category, added_at) VALUES (?, ?, 'tools', ?)`).run(
      'wal-project',
      'C:/wal/repo',
      '2026-12-01T00:00:00.000Z',
    )
    // **不关闭连接**：此刻数据还在 WAL 里（确认一下，证明后面的备份确实覆盖了 WAL 内容）。
    expect(fs.existsSync(`${dbFile}-wal`)).toBe(true)
    expect(fs.statSync(`${dbFile}-wal`).size).toBeGreaterThan(0)

    const info = createBackup(db, { reason: 'manual', dir: backupsDir })
    expect(info, '显式注入的目录应当生成备份').not.toBeNull()
    const backup = info!

    expect(backup.reason).toBe('manual')
    expect(backup.label).toBe('手动备份')
    expect(path.isAbsolute(backup.path)).toBe(true)
    expect(path.dirname(backup.path)).toBe(path.resolve(backupsDir))
    expect(backup.name).toMatch(MANUAL_NAME)

    const stat = fs.statSync(backup.path)
    expect(backup.size).toBe(stat.size)
    expect(backup.size).toBeGreaterThan(0)
    expect(backup.createdAt).toBe(stat.mtime.toISOString())

    // 备份目录里只有那份 .db：没有 -wal / -shm / -journal，备份是自包含的。
    expect(fs.readdirSync(backupsDir)).toEqual([backup.name])
    for (const suffix of ['-wal', '-shm', '-journal']) {
      expect(fs.existsSync(`${backup.path}${suffix}`), `备份旁不该有 ${suffix}`).toBe(false)
    }

    withRawDb(backup.path, (bak) => {
      // 已提交但仍在源库 WAL 里的项目，在备份里读得到。
      expect(bak.prepare('SELECT name, path FROM projects').all()).toEqual([
        { name: 'wal-project', path: 'C:/wal/repo' },
      ])
      expect(bak.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({
        n: migrations.length,
      })
      expect(bak.prepare('SELECT COUNT(*) AS n FROM project_trash').get()).toEqual({ n: 0 })
      expect(bak.pragma('integrity_check', { simple: true })).toBe('ok')
      // 快照落成 rollback journal 模式：不依赖任何 sidecar 就能直接打开/拷走。
      expect(bak.pragma('journal_mode', { simple: true })).toBe('delete')
    })

    // 源连接原样可用（备份没有关它、也没有把它弄坏）。
    expect(count(db, 'projects')).toBe(1)
  })

  it('目录不可用（内存库默认 / dir:null）返回 null 且不落盘；显式给内存库注入目录则可用', () => {
    withBackupsEnv(undefined, () => {
      const mem = trackDb(openDatabase(':memory:'))
      const before = fs.readdirSync(root).sort()
      expect(createBackup(mem, { reason: 'manual' })).toBeNull()
      expect(createBackup(mem, { reason: 'pre-import', dir: null })).toBeNull()
      expect(fs.readdirSync(root).sort(), '内存库默认不该在任何地方建目录/写文件').toEqual(before)

      // 测试要备份时用 buildApp({ backupsDir }) 或（这里）直接给 createBackup 注入目录。
      const dir = tempDir('memory-explicit-backups')
      const info = createBackup(mem, { reason: 'manual', dir })
      expect(info).not.toBeNull()
      expect(info!.reason).toBe('manual')
      expect(fs.existsSync(info!.path)).toBe(true)
    })
  })

  it('备份目录含单引号：VACUUM INTO 的路径字面量转义正确，产物可用', () => {
    const mem = trackDb(openDatabase(':memory:'))
    const dir = path.join(tempDir('quote-path'), "it's backups")
    const info = createBackup(mem, { reason: 'manual', dir })
    expect(info).not.toBeNull()
    expect(path.dirname(info!.path)).toBe(path.resolve(dir))
    expect(fs.existsSync(info!.path)).toBe(true)
    withRawDb(info!.path, (bak) => {
      expect(bak.pragma('integrity_check', { simple: true })).toBe('ok')
    })
  })

  it('在事务里调用备份：VACUUM 拒绝进事务 → 抛 BackupError，且不留下半成品', () => {
    const mem = trackDb(openDatabase(':memory:'))
    const dir = tempDir('backup-in-transaction')
    let caught: unknown
    try {
      mem.transaction(() => {
        createBackup(mem, { reason: 'manual', dir })
      })()
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(BackupError)
    expect((caught as Error).message).toContain('VACUUM')
    expect((caught as Error).message).toContain('手动备份')
    expect(fs.readdirSync(dir), '失败后不该留下半成品').toEqual([])
    expect(listBackups(dir)).toEqual([])
  })
})

/* ============================================================ 命名 / 列表 */

describe('命名、不覆盖与列表', () => {
  it('同秒连备不覆盖：依次得到无后缀 / -2 / -3；list 新→旧；元信息来自文件本身', () => {
    const mem = trackDb(openDatabase(':memory:'))
    const dir = tempDir('naming')
    const now = new Date(2026, 11, 18, 10, 30, 0) // 本地时间 2026-12-18 10:30:00

    const first = createBackup(mem, { reason: 'manual', dir, now })!
    const second = createBackup(mem, { reason: 'manual', dir, now })!
    const third = createBackup(mem, { reason: 'manual', dir, now })!

    expect([first.name, second.name, third.name]).toEqual([
      'git-nest-manual-20261218-103000.db',
      'git-nest-manual-20261218-103000-2.db',
      'git-nest-manual-20261218-103000-3.db',
    ])
    expect(new Set([first.path, second.path, third.path]).size).toBe(3)
    for (const info of [first, second, third]) {
      expect(fs.existsSync(info.path)).toBe(true)
      const stat = fs.statSync(info.path)
      expect(info.size).toBe(stat.size)
      expect(info.createdAt).toBe(stat.mtime.toISOString())
      expect(info.reason).toBe('manual')
      expect(info.label).toBe('手动备份')
      expect(info.path).toBe(path.join(path.resolve(dir), info.name))
    }

    // 同秒（mtime 相同或递增）时，最新的是 -3；list 必须新→旧。
    expect(listBackups(dir).map((b) => b.name)).toEqual([third.name, second.name, first.name])
  })

  it('只认备份文件名、按 mtime 新→旧；缺目录/非目录/null 返回 []；latestBackup 与 prune 忽略非备份', () => {
    const dir = tempDir('list-rules')
    const write = (name: string, mtime: string): string => {
      const file = path.join(dir, name)
      fs.writeFileSync(file, 'x')
      const at = new Date(mtime)
      fs.utimesSync(file, at, at)
      return file
    }
    // 文件名里的时间戳与 mtime 故意不一致：排序按 createdAt（mtime），不是按名字里的秒。
    const manualOldName = write('git-nest-manual-20260101-000000.db', '2026-12-18T10:00:00.000Z')
    const manualNewName = write('git-nest-manual-20260102-000000.db', '2026-12-18T09:00:00.000Z')
    const importFile = write('git-nest-pre-import-20260103-000000.db', '2026-12-18T11:00:00.000Z')
    const junk = [
      write('README.txt', '2026-12-18T12:00:00.000Z'),
      write('git-nest-export-20260101-000000.json', '2026-12-18T12:00:00.000Z'),
      write('git-nest-manual-20260101-000000.db.bak', '2026-12-18T12:00:00.000Z'),
      write('git-nest-unknown-20260101-000000.db', '2026-12-18T12:00:00.000Z'),
      write('git-nest-manual-20260101-000000.db-wal', '2026-12-18T12:00:00.000Z'),
    ]
    // 同名的目录不是备份，忽略。
    fs.mkdirSync(path.join(dir, 'git-nest-manual-20260104-000000.db'))

    const items = listBackups(dir)
    expect(items.map((b) => b.name)).toEqual([
      'git-nest-pre-import-20260103-000000.db',
      'git-nest-manual-20260101-000000.db',
      'git-nest-manual-20260102-000000.db',
    ])
    expect(items.map((b) => b.reason)).toEqual(['pre-import', 'manual', 'manual'])
    expect(items.map((b) => b.label)).toEqual([
      '导入前自动备份',
      '手动备份',
      '手动备份',
    ])
    const oldest = items[2]!
    expect(oldest.path).toBe(path.resolve(manualNewName))
    expect(oldest.createdAt).toBe('2026-12-18T09:00:00.000Z')
    expect(oldest.size).toBe(1)
    expect(items[1]!.path).toBe(path.resolve(manualOldName))
    expect(items[0]!.path).toBe(path.resolve(importFile))

    // 缺目录 / null / 文件路径（ENOTDIR）都是「没有备份」，不抛。
    expect(listBackups(null)).toEqual([])
    expect(listBackups(path.join(root, 'missing-backups-dir'))).toEqual([])
    expect(listBackups(importFile)).toEqual([])

    // latestBackup 按 createdAt 取最新，不受文件名里的「看起来更新」影响。
    expect(latestBackup(dir, 'manual')?.path).toBe(path.resolve(manualOldName))
    expect(latestBackup(dir, 'pre-purge')).toBeNull()
    expect(latestBackup(null, 'manual')).toBeNull()

    // 按原因裁剪：manual 保留 1 份（最新 = mtime 10:00 的那个），pre-import 默认 5 份不动。
    expect(pruneBackups(dir, { manual: 1 })).toBe(1)
    expect(fs.existsSync(manualNewName)).toBe(false)
    expect(fs.existsSync(manualOldName)).toBe(true)
    expect(listBackups(dir).map((b) => b.name)).toEqual([
      'git-nest-pre-import-20260103-000000.db',
      'git-nest-manual-20260101-000000.db',
    ])
    // 非备份文件（含同名目录）一个都没动。
    for (const file of junk) expect(fs.existsSync(file), `${path.basename(file)} 不该被删`).toBe(true)
    expect(fs.existsSync(path.join(dir, 'git-nest-manual-20260104-000000.db'))).toBe(true)
    expect(pruneBackups(null)).toBe(0)
    expect(pruneBackups(path.join(root, 'missing-backups-dir'))).toBe(0)
  })
})

/* ============================================================ 保留策略 */

describe('保留策略：按 reason 各自计数', () => {
  const stampNow = (base: number, i: number) => new Date(base + i * 1000)
  const BASE = new Date(2026, 11, 18, 9, 0, 0).getTime()

  function fill(
    db: DB,
    dir: string,
    reason: BackupReason,
    n: number,
    baseMs = BASE,
  ): BackupInfo[] {
    const out: BackupInfo[] = []
    for (let i = 0; i < n; i += 1) {
      const info = createBackup(db, { reason, dir, now: stampNow(baseMs, i) })
      expect(info).not.toBeNull()
      out.push(info!)
    }
    return out
  }

  it('manual 12 次 → 留最近 10 份；pre-migration 6 次 → 留 5 份；pre-import 6 → 5；pre-purge 5 → 3', () => {
    const mem = trackDb(openDatabase(':memory:'))

    const manualDir = tempDir('retention-manual')
    const manual = fill(mem, manualDir, 'manual', 12)
    const keptManual = listBackups(manualDir)
    expect(keptManual).toHaveLength(BACKUP_RETENTION.manual) // 10
    expect(keptManual.map((b) => b.name)).toEqual(manual.slice(-10).reverse().map((b) => b.name))
    expect(fs.readdirSync(manualDir).sort()).toEqual(keptManual.map((b) => b.name).sort())

    const migrationDir = tempDir('retention-migration')
    const migration = fill(mem, migrationDir, 'pre-migration', 6)
    const keptMigration = listBackups(migrationDir)
    expect(keptMigration).toHaveLength(BACKUP_RETENTION['pre-migration']) // 5
    expect(keptMigration.map((b) => b.name)).toEqual(migration.slice(-5).reverse().map((b) => b.name))

    const importDir = tempDir('retention-import')
    const imported = fill(mem, importDir, 'pre-import', 6)
    const keptImport = listBackups(importDir)
    expect(keptImport).toHaveLength(BACKUP_RETENTION['pre-import']) // 5
    expect(keptImport.map((b) => b.name)).toEqual(imported.slice(-5).reverse().map((b) => b.name))

    const purgeDir = tempDir('retention-purge')
    const purged = fill(mem, purgeDir, 'pre-purge', 5)
    const keptPurge = listBackups(purgeDir)
    expect(keptPurge).toHaveLength(BACKUP_RETENTION['pre-purge']) // 3
    expect(keptPurge.map((b) => b.name)).toEqual(purged.slice(-3).reverse().map((b) => b.name))
  })

  it('不跨原因挤占：3 份 pre-migration + 12 份 manual + 5 份 pre-import + 3 份 pre-purge 各自都在', () => {
    const mem = trackDb(openDatabase(':memory:'))
    const dir = tempDir('retention-mixed')
    const preMigration = fill(mem, dir, 'pre-migration', 3, BASE)
    const manual = fill(mem, dir, 'manual', 12, BASE + 10_000)
    const preImport = fill(mem, dir, 'pre-import', 5, BASE + 20_000)
    const prePurge = fill(mem, dir, 'pre-purge', 3, BASE + 30_000)

    const items = listBackups(dir)
    expect(items).toHaveLength(3 + 10 + 5 + 3) // 21
    expect(items.filter((b) => b.reason === 'pre-migration')).toHaveLength(3)
    expect(items.filter((b) => b.reason === 'manual')).toHaveLength(10)
    expect(items.filter((b) => b.reason === 'pre-import')).toHaveLength(5)
    expect(items.filter((b) => b.reason === 'pre-purge')).toHaveLength(3)

    // 早建的 pre-migration 三份一份都不能少（没有被后来的 manual 挤掉）。
    const names = new Set(items.map((b) => b.name))
    for (const info of preMigration) expect(names.has(info.name)).toBe(true)
    for (const info of preImport) expect(names.has(info.name)).toBe(true)
    for (const info of prePurge) expect(names.has(info.name)).toBe(true)
    // manual 被裁掉的是最早两份。
    const keptManual = new Set(items.filter((b) => b.reason === 'manual').map((b) => b.name))
    expect(keptManual.has(manual[0]!.name)).toBe(false)
    expect(keptManual.has(manual[1]!.name)).toBe(false)
    for (const info of manual.slice(2)) expect(keptManual.has(info.name)).toBe(true)
  })

  it('同一秒内 12 次 manual：留最新 10 份（-12…-3），后缀按数字而不是字典序比较', () => {
    const mem = trackDb(openDatabase(':memory:'))
    const dir = tempDir('retention-same-second')
    const now = new Date(2026, 11, 18, 10, 30, 0)
    const all: BackupInfo[] = []
    for (let i = 0; i < 12; i += 1) {
      all.push(createBackup(mem, { reason: 'manual', dir, now })!)
    }
    expect(all[0]!.name).toBe('git-nest-manual-20261218-103000.db')
    expect(all[11]!.name).toBe('git-nest-manual-20261218-103000-12.db')

    const kept = listBackups(dir)
    expect(kept).toHaveLength(10)
    // 最新的是 -12，最旧被留下的是 -3；无后缀与 -2 被裁掉。
    expect(kept[0]!.name).toBe('git-nest-manual-20261218-103000-12.db')
    expect(kept[9]!.name).toBe('git-nest-manual-20261218-103000-3.db')
    const keptNames = new Set(kept.map((b) => b.name))
    expect(keptNames.has('git-nest-manual-20261218-103000.db')).toBe(false)
    expect(keptNames.has('git-nest-manual-20261218-103000-2.db')).toBe(false)
  })
})

/* ============================================================ 迁移前自动备份 */

describe('迁移前自动备份（openDatabase / migrate）', () => {
  it('旧库（001–009、无指纹、旧 update_checks 还在）升级：先生成 pre-migration 备份，再补 010', () => {
    const work = tempDir('legacy-upgrade')
    const file = path.join(work, 'git-nest.db')
    const backupsDir = path.join(work, 'backups')
    buildLegacyDb(file, '老项目')

    const db = trackDb(openDatabase(file, { backupsDir }))

    // 当前库已经升到 010：旧表删掉、项目还在。
    expect(readMigrationIds(db)).toEqual(ALL_MIGRATION_IDS)
    expect(
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'update_checks'`).get(),
    ).toBeUndefined()
    expect(db.prepare('SELECT name, path FROM projects').all()).toEqual([
      { name: '老项目', path: 'C:/old/repo' },
    ])

    // 生成了一份 pre-migration 备份。
    const backups = listBackups(backupsDir)
    expect(backups).toHaveLength(1)
    const backup = backups[0]!
    expect(backup.reason).toBe('pre-migration')
    expect(backup.label).toBe('迁移前自动备份')
    expect(backup.name).toMatch(PRE_MIGRATION_NAME)
    expect(fs.existsSync(`${backup.path}-wal`)).toBe(false)
    expect(fs.existsSync(`${backup.path}-shm`)).toBe(false)

    // 备份里确实是「迁移前」的旧库：只有 001–009、旧流水表还在、项目还在、010 的新表还没建。
    withRawDb(backup.path, (bak) => {
      expect(readMigrationIds(bak)).toEqual(LEGACY_MIGRATIONS.map((m) => m.id))
      expect(readMigrationIds(bak)).not.toContain('010_data_safety')
      expect(bak.prepare('SELECT name, path FROM projects').all()).toEqual([
        { name: '老项目', path: 'C:/old/repo' },
      ])
      expect(
        bak.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'update_checks'`).get(),
      ).toBeTruthy()
      expect(
        bak.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_trash'`).get(),
      ).toBeUndefined()
      expect(count(bak, 'update_checks')).toBe(1)
      expect(bak.pragma('integrity_check', { simple: true })).toBe('ok')
    })

    // 再打开一次（没有待应用迁移）不重复备份。
    db.close()
    const reopened = trackDb(openDatabase(file, { backupsDir }))
    expect(listBackups(backupsDir)).toHaveLength(1)
    expect(count(reopened, 'projects')).toBe(1)
  })

  it('全新库首次初始化不备份；升级完成后再次打开也不备份', () => {
    const work = tempDir('fresh-no-backup')
    const file = path.join(work, 'git-nest.db')
    const backupsDir = path.join(work, 'backups')

    const first = trackDb(openDatabase(file, { backupsDir }))
    expect(listBackups(backupsDir)).toEqual([])
    expect(fs.existsSync(backupsDir), '全新库不触发备份，连目录都不该建').toBe(false)
    first.close()

    const second = trackDb(openDatabase(file, { backupsDir }))
    expect(listBackups(backupsDir)).toEqual([])
    expect(fs.existsSync(backupsDir)).toBe(false)
    expect(second.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({
      n: migrations.length,
    })
  })

  it('默认备份位置：旧库同目录 backups/（与 exports/ 同级），不传 backupsDir 也生效', () => {
    withBackupsEnv(undefined, () => {
      const work = tempDir('default-layout')
      const dataDir = path.join(work, 'git-nest-data')
      const file = path.join(dataDir, 'git-nest.db')
      const backupsDir = path.join(dataDir, 'backups')
      buildLegacyDb(file)

      const db = trackDb(openDatabase(file)) // 不传 options
      const backups = listBackups(backupsDir)
      expect(backups).toHaveLength(1)
      expect(backups[0]!.reason).toBe('pre-migration')
      expect(fs.existsSync(path.join(dataDir, 'backups', backups[0]!.name))).toBe(true)
      db.close()
    })
  })

  it('GIT_NEST_BACKUPS_DIR 覆盖默认位置（迁移前备份落到 env 指定目录）', () => {
    const work = tempDir('env-override')
    const file = path.join(work, 'data', 'git-nest.db')
    buildLegacyDb(file)
    const envDir = path.join(work, 'env-backups')

    withBackupsEnv(envDir, () => {
      const db = trackDb(openDatabase(file))
      expect(listBackups(envDir)).toHaveLength(1)
      expect(fs.existsSync(path.join(work, 'data', 'backups'))).toBe(false)
      db.close()
    })
  })

  it('backupsDir:null 显式禁用：迁移照跑，但一份备份都不写', () => {
    const work = tempDir('disabled')
    const file = path.join(work, 'git-nest.db')
    buildLegacyDb(file)

    const db = trackDb(openDatabase(file, { backupsDir: null }))
    expect(readMigrationIds(db)).toEqual(ALL_MIGRATION_IDS)
    expect(fs.existsSync(path.join(work, 'backups'))).toBe(false)
  })

  it('迁移前备份失败：抛 BackupError、一条迁移都不跑、DB 已关；修好后重启仍能升级', () => {
    const work = tempDir('legacy-backup-fail')
    const file = path.join(work, 'git-nest.db')
    buildLegacyDb(file)
    const notADir = path.join(work, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file, not a directory')

    let caught: unknown
    try {
      openDatabase(file, { backupsDir: notADir })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(BackupError)
    const message = (caught as Error).message
    expect(message).toContain('迁移前自动备份')
    expect(message).toContain(notADir)
    expect(message).toMatch(/EEXIST|ENOTDIR|EACCES|EPERM|file already exists/i)

    /*
      先验「连接已关」再看库内容：打开 WAL 库的只读连接本身就会在旁边创建
      `-wal`/`-shm`（SQLite 的只读 WAL 访问需要共享内存索引），所以必须在任何
      只读打开之前断言它们不存在。
    */
    expect(fs.existsSync(`${file}-wal`), '打开失败后连接应已关闭（WAL 已收尾）').toBe(false)
    expect(fs.existsSync(`${file}-shm`), '打开失败后连接应已关闭（SHM 已收尾）').toBe(false)

    // 010 一条都没跑：schema_migrations 还是 9 条，旧表、项目原样都在。
    withRawDb(file, (bak) => {
      expect(readMigrationIds(bak)).toEqual(LEGACY_MIGRATIONS.map((m) => m.id))
      expect(bak.prepare('SELECT name FROM projects').all()).toEqual([{ name: '老项目' }])
      expect(
        bak.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'update_checks'`).get(),
      ).toBeTruthy()
      expect(
        bak.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_trash'`).get(),
      ).toBeUndefined()
    })

    // 修好备份目录后重启：升级正常完成，这次备份成功。
    const backupsDir = path.join(work, 'backups')
    const db = trackDb(openDatabase(file, { backupsDir }))
    expect(readMigrationIds(db)).toEqual(ALL_MIGRATION_IDS)
    expect(count(db, 'projects')).toBe(1)
    expect(listBackups(backupsDir)).toHaveLength(1)
  })
})

/* ============================================================ 导入前自动备份 */

interface ImportResponse {
  projectsCreated: number
  projectsSkipped: number
  categoriesCreated: number
  tagsCreated: number
  skipped: { path: string; reason: string }[]
}

function importPayload(projects: { name: string; path: string }[]): { data: Record<string, unknown> } {
  return {
    data: {
      format: 'git-nest-export',
      version: 1,
      categories: [],
      tags: [],
      projects: projects.map((p) => ({ name: p.name, path: p.path, category: 'tools' })),
    },
  }
}

function ghostPath(name: string): string {
  return path.join(root, 'ghost', name)
}

async function createProject(ctx: AppCtx, name: string): Promise<number> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: json,
    payload: {
      name,
      path: makeProjectDir(name),
      // 显式给 remoteUrl：不让用例去跑 git 读 origin
      remoteUrl: 'https://example.com/x.git',
      category: 'tools',
      record: '',
      isOwn: false,
    },
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json().project.id as number
}

async function trashProject(ctx: AppCtx, projectId: number): Promise<number> {
  const res = await ctx.app.inject({ method: 'DELETE', url: `/api/projects/${projectId}` })
  expect(res.statusCode, res.body).toBe(200)
  expect(res.json().removed).toBe(projectId)
  return res.json().trashId as number
}

describe('导入前自动备份（POST /api/data/import）', () => {
  it('导入成功：先拍 pre-import 快照（只有导入前的项目），当前库导入后有 2 个', async () => {
    const backupsDir = tempDir('pre-import-ok')
    const ctx = memoryApp('pre-import-ok', { backupsDir })
    const existingId = await createProject(ctx, 'existing')

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/data/import',
      headers: json,
      payload: importPayload([{ name: 'imported', path: ghostPath('imported') }]),
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json() as ImportResponse).toMatchObject({ projectsCreated: 1, projectsSkipped: 0 })

    // 当前库：原有 1 个 + 导入 1 个 = 2 个。
    expect(count(ctx.db, 'projects')).toBe(2)
    expect((ctx.db.prepare('SELECT name FROM projects ORDER BY id').all() as { name: string }[]).map((r) => r.name)).toEqual([
      'existing',
      'imported',
    ])

    // 备份里是导入前的库：只有 existing。
    const backups = listBackups(backupsDir)
    expect(backups).toHaveLength(1)
    const backup = backups[0]!
    expect(backup.reason).toBe('pre-import')
    expect(backup.label).toBe('导入前自动备份')
    expect(backup.name).toMatch(PRE_IMPORT_NAME)
    expect(backup.size).toBeGreaterThan(0)
    expect(fs.existsSync(`${backup.path}-wal`)).toBe(false)
    expect(fs.existsSync(`${backup.path}-shm`)).toBe(false)
    withRawDb(backup.path, (bak) => {
      expect(bak.prepare('SELECT id, name FROM projects ORDER BY id').all()).toEqual([
        { id: existingId, name: 'existing' },
      ])
      expect(count(bak, 'projects')).toBe(1)
      expect(bak.pragma('integrity_check', { simple: true })).toBe('ok')
    })
  })

  it('导入前备份失败：500 backup_failed，消息含「已取消导入」与原因，项目数不变（一条都不导）', async () => {
    const work = tempDir('pre-import-fail')
    const notADir = path.join(work, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file, not a directory')
    const ctx = memoryApp('pre-import-fail', { backupsDir: notADir })
    await createProject(ctx, 'existing')

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/data/import',
      headers: json,
      payload: importPayload([{ name: 'should-not-land', path: ghostPath('should-not-land') }]),
    })
    expect(res.statusCode, res.body).toBe(500)
    const body = res.json() as { code: string; message: string }
    expect(body.code).toBe('backup_failed')
    expect(body.message).toContain('导入前自动备份失败，已取消导入')
    expect(body.message).toContain(notADir)
    expect(body.message).toMatch(/EEXIST|file already exists/i)

    // 导入一条都没执行：项目仍是原来那一个，也没有新建分类/标签。
    expect(count(ctx.db, 'projects')).toBe(1)
    expect(ctx.db.prepare('SELECT name FROM projects').all()).toEqual([{ name: 'existing' }])
    expect(count(ctx.db, 'tags')).toBe(0)
    expect(count(ctx.db, 'categories') - 4).toBe(0)
  })

  it('载荷不合法（422）时不触发备份（先校验，再备份，再导入）', async () => {
    const backupsDir = tempDir('pre-import-invalid')
    const ctx = memoryApp('pre-import-invalid', { backupsDir })

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/data/import',
      headers: json,
      payload: { data: { format: 'some-other-export', version: 1 } },
    })
    expect(res.statusCode, res.body).toBe(422)
    expect(res.json().code).toBe('validation_failed')
    expect(listBackups(backupsDir)).toEqual([])
  })
})

/* ============================================================ 清空回收站前自动备份 */

describe('清空回收站前自动备份（DELETE /api/trash/:id）', () => {
  it('彻底删除前生成 pre-purge 备份（含回收站行）；之后新入回收站的条目会再拍一份', async () => {
    const backupsDir = tempDir('pre-purge-seq')
    const ctx = memoryApp('pre-purge-seq', { backupsDir })

    const firstId = await createProject(ctx, 'first')
    const firstTrash = await trashProject(ctx, firstId)
    const purgeFirst = await ctx.app.inject({ method: 'DELETE', url: `/api/trash/${firstTrash}` })
    expect(purgeFirst.statusCode, purgeFirst.body).toBe(200)
    expect(purgeFirst.json()).toEqual({ removed: firstTrash })

    let backups = listBackups(backupsDir)
    expect(backups).toHaveLength(1)
    const firstBackup = backups[0]!
    expect(firstBackup.reason).toBe('pre-purge')
    expect(firstBackup.label).toBe('清空回收站前自动备份')
    expect(firstBackup.name).toMatch(PRE_PURGE_NAME)
    // 备份里有那条回收站行（快照是删除前拍的）。
    withRawDb(firstBackup.path, (bak) => {
      expect(bak.prepare('SELECT id, original_id, name FROM project_trash').all()).toEqual([
        { id: firstTrash, original_id: firstId, name: 'first' },
      ])
      expect(count(bak, 'projects')).toBe(0)
    })
    // 当前库：回收站行已删。
    expect(count(ctx.db, 'project_trash')).toBe(0)

    /*
      第二条在首份备份**之后**才入回收站（sleep 20ms 保证 deletedAt 严格晚于首份备份的
      mtime）：那份快照里没有它，必须另拍一份。
    */
    await sleep(20)
    const secondId = await createProject(ctx, 'second')
    const secondTrash = await trashProject(ctx, secondId)
    const purgeSecond = await ctx.app.inject({ method: 'DELETE', url: `/api/trash/${secondTrash}` })
    expect(purgeSecond.statusCode, purgeSecond.body).toBe(200)

    backups = listBackups(backupsDir)
    expect(backups).toHaveLength(2)
    const newest = backups[0]!
    expect(newest.reason).toBe('pre-purge')
    expect(newest.name).not.toBe(firstBackup.name)
    withRawDb(newest.path, (bak) => {
      expect(bak.prepare('SELECT id, original_id, name FROM project_trash').all()).toEqual([
        { id: secondTrash, original_id: secondId, name: 'second' },
      ])
    })
    expect(fs.existsSync(`${newest.path}-wal`)).toBe(false)
    expect(fs.existsSync(`${newest.path}-shm`)).toBe(false)
    expect(count(ctx.db, 'project_trash')).toBe(0)
  })

  it('同批合并：条目在首份 pre-purge 备份之前已入回收站 → 复用首份，不再拍新备份', async () => {
    const backupsDir = tempDir('pre-purge-merge')
    const ctx = memoryApp('pre-purge-merge', { backupsDir })

    const idA = await createProject(ctx, 'batch-a')
    const idB = await createProject(ctx, 'batch-b')
    const trashA = await trashProject(ctx, idA)
    const trashB = await trashProject(ctx, idB)
    expect(trashA).not.toBe(trashB)

    // 等 20ms：首份备份的 mtime 会严格晚于两条的 deletedAt（此时两条都已在回收站）。
    await sleep(20)
    const purgeA = await ctx.app.inject({ method: 'DELETE', url: `/api/trash/${trashA}` })
    expect(purgeA.statusCode, purgeA.body).toBe(200)

    let backups = listBackups(backupsDir)
    expect(backups).toHaveLength(1)
    const firstBackup = backups[0]!
    // 首份快照里两条回收站行都在（B 还没被彻底删除）。
    withRawDb(firstBackup.path, (bak) => {
      const names = (bak.prepare('SELECT name FROM project_trash ORDER BY id').all() as { name: string }[]).map(
        (r) => r.name,
      )
      expect(names).toEqual(['batch-a', 'batch-b'])
    })

    // 彻底删除 B：首份备份 mtime > B.deletedAt → 复用，不新增备份。
    const purgeB = await ctx.app.inject({ method: 'DELETE', url: `/api/trash/${trashB}` })
    expect(purgeB.statusCode, purgeB.body).toBe(200)
    backups = listBackups(backupsDir)
    expect(backups).toHaveLength(1)
    expect(backups[0]!.name).toBe(firstBackup.name)
    expect(count(ctx.db, 'project_trash')).toBe(0)
  })

  it('备份失败：500 backup_failed，回收站行仍在（不删）；不存在的 id 仍 404 且不做备份', async () => {
    const work = tempDir('pre-purge-fail')
    const notADir = path.join(work, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file, not a directory')
    const ctx = memoryApp('pre-purge-fail', { backupsDir: notADir })
    const projectId = await createProject(ctx, 'keep-in-trash')
    const trashId = await trashProject(ctx, projectId)

    const res = await ctx.app.inject({ method: 'DELETE', url: `/api/trash/${trashId}` })
    expect(res.statusCode, res.body).toBe(500)
    const body = res.json() as { code: string; message: string }
    expect(body.code).toBe('backup_failed')
    expect(body.message).toContain('清空回收站前自动备份失败，已取消彻底删除')
    expect(body.message).toContain(notADir)
    expect(body.message).toMatch(/EEXIST|file already exists/i)

    // 回收站行没被删，列表里还在；项目仍不在 projects 表。
    expect(count(ctx.db, 'project_trash')).toBe(1)
    const trashList = (await ctx.app.inject({ method: 'GET', url: '/api/trash' })).json().items as {
      id: number
    }[]
    expect(trashList.map((t) => t.id)).toContain(trashId)
    expect(count(ctx.db, 'projects')).toBe(0)

    // 404 先于备份：备份目录坏着也不会把 404 变成 500。
    const missing = await ctx.app.inject({ method: 'DELETE', url: '/api/trash/999999' })
    expect(missing.statusCode, missing.body).toBe(404)
    expect(missing.json().code).toBe('not_found')
  })
})

/* ============================================================ 备份 API */

interface BackupsListBody {
  dir: string | null
  items: BackupInfo[]
  retention: Record<BackupReason, number>
}

describe('备份 API：GET /api/data/backups · POST /api/data/backup', () => {
  it('内存库未注入 backupsDir：GET dir=null/items=[]/retention；POST 409 backup_unavailable', async () => {
    const ctx = memoryApp('api-null')
    expect(ctx.backupsDir).toBeNull()

    const get = await ctx.app.inject({ method: 'GET', url: '/api/data/backups' })
    expect(get.statusCode, get.body).toBe(200)
    const body = get.json() as BackupsListBody
    expect(Object.keys(body).sort()).toEqual(['dir', 'items', 'retention'])
    expect(body.dir).toBeNull()
    expect(body.items).toEqual([])
    expect(body.retention).toEqual(BACKUP_RETENTION)
    expect(body.retention).toEqual({
      manual: 10,
      'pre-migration': 5,
      'pre-import': 5,
      'pre-purge': 3,
    })

    const post = await ctx.app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(post.statusCode, post.body).toBe(409)
    expect(post.json()).toEqual({
      code: 'backup_unavailable',
      message: '当前数据库没有文件路径，无法做数据库备份',
    })
  })

  it('注入临时目录：POST 200 返回 backup；目录自动创建；不写业务表；GET 列表能看到同一份', async () => {
    const backupsDir = tempDir('api-manual')
    // 先删掉目录，验证 POST 会自动建。
    fs.rmSync(backupsDir, { recursive: true, force: true })
    const ctx = memoryApp('api-manual', { backupsDir })
    const projectsBefore = count(ctx.db, 'projects')

    const before = await ctx.app.inject({ method: 'GET', url: '/api/data/backups' })
    expect(before.statusCode, before.body).toBe(200)
    expect(before.json()).toEqual({
      dir: backupsDir,
      items: [],
      retention: BACKUP_RETENTION,
    })

    const post = await ctx.app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(post.statusCode, post.body).toBe(200)
    const postBody = post.json() as { backup: BackupInfo }
    expect(Object.keys(postBody)).toEqual(['backup'])
    const backup = postBody.backup
    expect(backup.reason).toBe('manual')
    expect(backup.label).toBe('手动备份')
    expect(backup.name).toMatch(MANUAL_NAME)
    expect(path.isAbsolute(backup.path)).toBe(true)
    expect(path.dirname(backup.path)).toBe(path.resolve(backupsDir))
    expect(fs.existsSync(backupsDir)).toBe(true)
    expect(fs.existsSync(backup.path)).toBe(true)
    expect(backup.size).toBe(fs.statSync(backup.path).size)
    expect(backup.size).toBeGreaterThan(0)
    expect(Number.isNaN(Date.parse(backup.createdAt))).toBe(false)

    // 备份不写业务表。
    expect(count(ctx.db, 'projects')).toBe(projectsBefore)

    const after = await ctx.app.inject({ method: 'GET', url: '/api/data/backups' })
    expect(after.statusCode, after.body).toBe(200)
    const listBody = after.json() as BackupsListBody
    expect(listBody.dir).toBe(backupsDir)
    expect(listBody.retention).toEqual(BACKUP_RETENTION)
    expect(listBody.items).toEqual([backup])
  })

  it('同秒两次手动备份 → 第二份是 -2；GET 列表新→旧', async () => {
    const backupsDir = tempDir('api-same-second')
    const ctx = memoryApp('api-same-second', { backupsDir })

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 18, 10, 30, 0))

    const firstRes = await ctx.app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(firstRes.statusCode, firstRes.body).toBe(200)
    const first = (firstRes.json() as { backup: BackupInfo }).backup
    const secondRes = await ctx.app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(secondRes.statusCode, secondRes.body).toBe(200)
    const second = (secondRes.json() as { backup: BackupInfo }).backup

    expect(first.name).toBe('git-nest-manual-20261218-103000.db')
    expect(second.name).toBe('git-nest-manual-20261218-103000-2.db')
    expect(second.path).not.toBe(first.path)

    const list = (await ctx.app.inject({ method: 'GET', url: '/api/data/backups' })).json() as BackupsListBody
    expect(list.items.map((b) => b.name)).toEqual([second.name, first.name])
  })

  it('默认备份目录：文件库不传 backupsDir 时写到库同目录 backups/；GET.dir 与实际位置一致', async () => {
    const previous = process.env[ENV_KEY]
    delete process.env[ENV_KEY]
    try {
      const work = tempDir('api-default-dir')
      const dataDir = path.join(work, 'git-nest-data')
      fs.mkdirSync(dataDir, { recursive: true })
      const file = path.join(dataDir, 'git-nest.db')
      const db = openDatabase(file) // 全新库：不触发迁移前备份
      const exportsDir = tempDir('api-default-dir-exports')
      const app = buildApp({ db, logger: false, exportsDir }).app
      trackApp(db, app)

      const expectedDir = path.join(dataDir, 'backups')
      const before = await app.inject({ method: 'GET', url: '/api/data/backups' })
      expect(before.statusCode, before.body).toBe(200)
      expect(before.json()).toEqual({ dir: expectedDir, items: [], retention: BACKUP_RETENTION })
      expect(fs.existsSync(expectedDir)).toBe(false)

      const post = await app.inject({ method: 'POST', url: '/api/data/backup' })
      expect(post.statusCode, post.body).toBe(200)
      const backup = (post.json() as { backup: BackupInfo }).backup
      expect(path.dirname(backup.path)).toBe(expectedDir)
      expect(fs.existsSync(backup.path)).toBe(true)
      // 与默认导出目录同级（git-nest-data/backups 与 git-nest-data/exports）。
      expect(path.dirname(expectedDir)).toBe(dataDir)
    } finally {
      if (previous === undefined) delete process.env[ENV_KEY]
      else process.env[ENV_KEY] = previous
    }
  })

  it('手动备份失败：500 backup_failed，消息含原因与目录路径', async () => {
    const work = tempDir('api-manual-fail')
    const notADir = path.join(work, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file, not a directory')
    const ctx = memoryApp('api-manual-fail', { backupsDir: notADir })

    const res = await ctx.app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(res.statusCode, res.body).toBe(500)
    const body = res.json() as { code: string; message: string }
    expect(body.code).toBe('backup_failed')
    expect(body.message).toContain('数据库备份失败')
    expect(body.message).toContain(notADir)
    expect(body.message).toMatch(/EEXIST|file already exists/i)
  })

  it('备份目录指向文件（ENOTDIR）：GET 仍 200、items=[]、dir 照常返回', async () => {
    const work = tempDir('api-enotdir')
    const notADir = path.join(work, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file, not a directory')
    const ctx = memoryApp('api-enotdir', { backupsDir: notADir })

    const res = await ctx.app.inject({ method: 'GET', url: '/api/data/backups' })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({ dir: notADir, items: [], retention: BACKUP_RETENTION })
  })

  it('POST /api/data/backup 受跨站写入闸保护（外站 Origin → 403，不产生备份）', async () => {
    const backupsDir = tempDir('api-guard')
    const ctx = memoryApp('api-guard', { backupsDir })

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/data/backup',
      headers: { origin: 'http://evil.example' },
    })
    expect(res.statusCode, res.body).toBe(403)
    expect(res.json().code).toBe('cross_origin_blocked')
    expect(listBackups(backupsDir)).toEqual([])
  })
})

/* ============================================================ 常量与工具 */

describe('保留策略 / 文案常量', () => {
  it('BACKUP_RETENTION 与 BACKUP_REASON_LABEL 是拍板口径', () => {
    expect(BACKUP_RETENTION).toEqual({
      manual: 10,
      'pre-migration': 5,
      'pre-import': 5,
      'pre-purge': 3,
    })
    expect(BACKUP_REASON_LABEL).toEqual({
      manual: '手动备份',
      'pre-migration': '迁移前自动备份',
      'pre-import': '导入前自动备份',
      'pre-purge': '清空回收站前自动备份',
    })
  })
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
