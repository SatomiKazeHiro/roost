import { createHash } from 'node:crypto'
import { migrations } from './migrations.ts'
import type { DB } from './index.ts'

/**
 * schema 指纹与兼容性校验（第 3 批）。
 *
 * ## 为什么需要它
 *
 * 数据库里只记着「哪些迁移做过」，却不知道「当时那些迁移长什么样」。两种真实风险：
 *
 * 1. **迁移 SQL 被改过**（本仓库早期就是「改 001 + 删库重建」的约定，注释/表结构
 *    都可能被改）：旧库会按新代码的表结构去读写，直到某次查询报 `no such column`
 *    才炸——而那时候可能已经写坏了数据。
 * 2. **用旧程序打开新库**：库里多出当前程序不认识的迁移（新版本加的），旧程序
 *    不知道多出来的列/表，会按旧结构读写。
 *
 * 所以启动时先比对「指纹」：每条迁移的 `sha256(id + '\n' + sql)` 记进 `schema_meta`，
 * 再按 id 顺序算一个总指纹。对不上就抛 {@link SchemaCompatibilityError}，**不静默继续**。
 *
 * ## 旧库首次升级（没有指纹记录）
 *
 * 在引入指纹之前建的库，`schema_meta` 里没有 `migration_checksums`。这时**不判漂移**，
 * 直接以当前代码为基线（否则所有老用户第一次升级都会被自己的旧 001 拦在门外）；
 * 把当前指纹写下之后，下次启动起才开始严格比对。
 *
 * 注意：注释也算指纹的一部分。改迁移里的注释同样会让指纹变——这是有意的：
 * 「改了已发布迁移」本身就说明它不该再改；要改结构请追加新迁移。
 */

/** 迁移的最小形状（纯函数校验用，测试可以传假迁移）。 */
export interface MigrationLike {
  id: string
  sql: string
}

const MIGRATION_CHECKSUMS_KEY = 'migration_checksums'
const SCHEMA_FINGERPRINT_KEY = 'schema_fingerprint'

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/** 单条迁移的内容指纹：`sha256(id + '\n' + sql)`。 */
export function migrationChecksum(m: MigrationLike): string {
  return sha256Hex(`${m.id}\n${m.sql}`)
}

/**
 * 当前代码期望的 schema 指纹：`sha256(JSON.stringify([{id, checksum}]))`。
 * 只由迁移内容决定，同一份代码永远同一个值（导出 JSON 里带的也是它）。
 */
export function schemaFingerprint(): string {
  return fingerprintOf(migrations)
}

function fingerprintOf(list: readonly MigrationLike[]): string {
  return sha256Hex(
    JSON.stringify(list.map((m) => ({ id: m.id, checksum: migrationChecksum(m) }))),
  )
}

/**
 * 启动被 schema 兼容性检查拦下。消息面向用户（可直接显示），说明为什么停下、怎么办。
 *
 * 这类错误**不能降级成警告**：按错的结构继续读写，坏的是用户唯一的一份记录。
 */
export class SchemaCompatibilityError extends Error {
  constructor(
    message: string,
    readonly details: { unknownApplied: string[]; checksumMismatch: string[] },
  ) {
    super(message)
    this.name = 'SchemaCompatibilityError'
  }
}

export interface AppliedMigration {
  id: string
  appliedAt: string
}

/** 一条库里的实际状态（纯输入）→ 与当前迁移的比对结果。 */
export interface SchemaEvaluation {
  /** 无未知迁移、无指纹漂移、且当前迁移都已在库里 */
  ok: boolean
  /** 当前代码的迁移 id（按顺序） */
  expected: string[]
  appliedIds: string[]
  /** 当前代码有、库里还没应用的迁移（正常启动会立刻补上） */
  missing: string[]
  /** 库里有、当前代码不认识的迁移 id（多半由更新版本创建） */
  unknownApplied: string[]
  /** 已应用、但存的 checksum 与当前 SQL 不一致的迁移 id */
  checksumMismatch: string[]
  /** 当前代码每条迁移的 checksum */
  checksums: Record<string, string>
  fingerprint: string
}

/**
 * 纯函数：比对「库里已应用的迁移 + 存下的 checksums」与当前代码。
 *
 * - 旧库没有 checksums（`null`）→ 不判漂移，以当前代码为基线；
 * - 对已应用且存过 checksum 的迁移才比对——这是「增量升级」能走下去的关键：
 *   新迁移没有存过 checksum，自然不算漂移。
 */
export function evaluateSchema(input: {
  appliedIds: readonly string[]
  storedChecksums: Record<string, string> | null
  migrations?: readonly MigrationLike[]
}): SchemaEvaluation {
  const list = input.migrations ?? migrations
  const checksums: Record<string, string> = {}
  for (const m of list) checksums[m.id] = migrationChecksum(m)

  const expected = list.map((m) => m.id)
  const known = new Set(expected)
  const appliedIds = [...new Set(input.appliedIds)]
  const appliedSet = new Set(appliedIds)

  const unknownApplied = appliedIds.filter((id) => !known.has(id))
  const missing = expected.filter((id) => !appliedSet.has(id))

  const checksumMismatch: string[] = []
  if (input.storedChecksums) {
    for (const id of appliedIds) {
      if (!known.has(id)) continue
      const stored = input.storedChecksums[id]
      // 存过才比：旧库首次升级时一条都没存过，直接走基线。
      if (stored === undefined) continue
      if (stored !== checksums[id]) checksumMismatch.push(id)
    }
  }

  return {
    ok: unknownApplied.length === 0 && checksumMismatch.length === 0 && missing.length === 0,
    expected,
    appliedIds,
    missing,
    unknownApplied,
    checksumMismatch,
    checksums,
    fingerprint: fingerprintOf(list),
  }
}

/**
 * 不兼容就抛错。**只拦未知迁移与指纹漂移**；`missing` 是待应用的正常迁移，
 * 由 `migrate` 接着补上，不在这里拒绝。
 */
export function assertSchemaCompatible(evaluation: SchemaEvaluation): void {
  if (evaluation.unknownApplied.length > 0) {
    throw new SchemaCompatibilityError(
      `数据库里有当前程序不认识的迁移：${evaluation.unknownApplied.join('、')}。` +
        '这个数据库多半由更新版本的程序创建；请改用对应版本打开，或先导出/备份数据后重建数据库。' +
        '（为避免按错误的表结构读写，已中止启动。）',
      {
        unknownApplied: evaluation.unknownApplied,
        checksumMismatch: evaluation.checksumMismatch,
      },
    )
  }
  if (evaluation.checksumMismatch.length > 0) {
    throw new SchemaCompatibilityError(
      `数据库结构指纹与当前程序不一致：已应用迁移的内容被改过（${evaluation.checksumMismatch.join('、')}）。` +
        '为避免按错误的表结构读写，已中止启动；请用创建这个数据库的程序版本打开，或导出数据后重建。',
      {
        unknownApplied: evaluation.unknownApplied,
        checksumMismatch: evaluation.checksumMismatch,
      },
    )
  }
}

/** 读库里已应用的迁移（按 id 排，即应用顺序）。 */
export function readAppliedMigrations(db: DB): AppliedMigration[] {
  const rows = db
    .prepare('SELECT id, applied_at FROM schema_migrations ORDER BY id')
    .all() as { id: string; applied_at: string }[]
  return rows.map((r) => ({ id: r.id, appliedAt: r.applied_at }))
}

function readMeta(db: DB, key: string): string | null {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

/**
 * 读迁移指纹记录。没有记录（旧库）返回 `null`，走基线。
 *
 * 读不懂时也返回 `null`：那只是一段元数据，不能因为元数据坏了就把用户挡在门外；
 * 新一轮启动会把当前指纹重新写上（自愈）。表结构是否真的一致由后续查询暴露。
 */
function readStoredChecksums(db: DB): Record<string, string> | null {
  const raw = readMeta(db, MIGRATION_CHECKSUMS_KEY)
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const out: Record<string, string> = {}
    for (const [id, checksum] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof checksum === 'string') out[id] = checksum
    }
    return out
  } catch {
    return null
  }
}

/** 读库、比对、不兼容就抛。migrate 在应用任何迁移之前调用它。 */
export function verifySchema(db: DB): SchemaEvaluation {
  const evaluation = evaluateSchema({
    appliedIds: readAppliedMigrations(db).map((m) => m.id),
    storedChecksums: readStoredChecksums(db),
  })
  assertSchemaCompatible(evaluation)
  return evaluation
}

/** 把当前代码的迁移指纹与总指纹写成「基线」。迁移全部应用完之后调用。 */
export function writeSchemaMeta(db: DB): void {
  const checksums: Record<string, string> = {}
  for (const m of migrations) checksums[m.id] = migrationChecksum(m)
  const upsert = db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
  const write = db.transaction(() => {
    upsert.run(MIGRATION_CHECKSUMS_KEY, JSON.stringify(checksums))
    upsert.run(SCHEMA_FINGERPRINT_KEY, schemaFingerprint())
  })
  write()
}

/** `GET /api/schema` 与排查用的完整状态；不抛错，把问题列在字段里。 */
export interface SchemaStatus {
  ok: boolean
  fingerprint: string
  expected: string[]
  applied: AppliedMigration[]
  storedFingerprint: string | null
  checksumMismatch: string[]
  unknownApplied: string[]
}

export function schemaStatus(db: DB): SchemaStatus {
  const applied = readAppliedMigrations(db)
  const evaluation = evaluateSchema({
    appliedIds: applied.map((m) => m.id),
    storedChecksums: readStoredChecksums(db),
  })
  const storedFingerprint = readMeta(db, SCHEMA_FINGERPRINT_KEY)
  /*
    `ok` 除了迁移比对，也看库里记的总指纹：只比 checksums 的话，一段被改过的
    `schema_fingerprint` 在状态里看不出来；`/api/schema` 与设置页读的是同一个 ok。
    （null = 还没记过？正常启动 `writeSchemaMeta` 一定已写过；旧库升级后也已补上。）
  */
  return {
    ok:
      evaluation.ok &&
      (storedFingerprint === null || storedFingerprint === evaluation.fingerprint),
    fingerprint: evaluation.fingerprint,
    expected: evaluation.expected,
    applied,
    storedFingerprint,
    checksumMismatch: evaluation.checksumMismatch,
    unknownApplied: evaluation.unknownApplied,
  }
}
