import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '@git-nest/core'
import { clearCommandLog, runGit } from '@git-nest/core/git'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { migrations } from '../src/db/migrations.ts'
import { resetActivitiesForTests } from '../src/lib/activity.ts'
import {
  CLIENT_LOG_DEDUPE_MS,
  CLIENT_LOG_DETAIL_MAX_CHARS,
  CLIENT_LOG_RATE_LIMIT,
  CLIENT_LOG_RATE_WINDOW_MS,
  KEEP_FILES,
  MAX_BYTES,
  RING_LIMIT,
  configureAppLog,
  describeError,
  getLogInfo,
  listLogFiles,
  logEvent,
  readLogTail,
  recentLogEvents,
  recordClientLog,
  resetAppLogForTests,
  resolveLogDir,
  sanitizeString,
  sanitizeValue,
  type LogEvent,
} from '../src/lib/app-log.ts'
import { cancelAutoFetch, resetAutoFetchForTests } from '../src/lib/auto-fetch.ts'
import {
  createTask,
  failTask,
  finish,
  markDone,
  markFailed,
  markRunning,
  requestCancel,
  resetTasksForTests,
} from '../src/lib/tasks.ts'

/**
 * 排障日志（`lib/app-log.ts` + 服务端埋点）测试。
 *
 * 覆盖：
 * - app-log：目录解析、JSONL 形状、级别过滤、内存环形缓冲（不受级别/文件影响）、
 *   轮转与保留份数、启动时已超限先轮转、env/参数注入上限、写失败不影响业务且只报一次、
 *   脱敏（URL userinfo / token 参数 / Authorization / 敏感字段名）、tail 读取；
 * - 客户端日志：`POST /api/client-log` 的 422、去重（5s）、限流（100/分钟）、detail 截断、
 *   写日志失败仍回 `{ok:true}`；
 * - HTTP 埋点：4xx/5xx（含 500 stack）与慢请求，成功快请求不记，错误只记一条（去重）；
 * - `GET /api/data/logs` 形状与文件列表；
 * - 命令观察者：成功 debug、超时 warn、不写坏 git 结果；
 * - 关键动作事件：项目/设置/扫描/分类标签/导出导入/备份/回收站/告警确认/任务；
 * - 入口进程：`app.started` 与关停事件（真起一次 sidecar 入口，用临时 DB 与随机端口）。
 *
 * 所有文件都落在临时目录；内存库默认 `logDir=null`，绝不往仓库 `data/` 写日志。
 */

type FastifyApp = ReturnType<typeof buildApp>['app']

const json = { 'content-type': 'application/json' }
// 本文件会真起子进程 / 真跑 git（慢仓库超时、入口进程），给足预算（比全局默认 5s 宽）
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })
const ENV_KEYS = [
  'GIT_NEST_LOG_DIR',
  'GIT_NEST_LOG_LEVEL',
  'GIT_NEST_LOG_MAX_BYTES',
  'GIT_NEST_LOG_KEEP_FILES',
  'GIT_NEST_DIAGNOSTICS_DIR',
  'GIT_NEST_BACKUPS_DIR',
] as const

let root: string
let dirSeq = 0
const savedEnv: Record<string, string | undefined> = {}
const openApps: { app: FastifyApp; db: DB }[] = []

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-logging-')))
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (openApps.length > 0) {
    const { app, db } = openApps.pop()!
    try {
      await app.close()
    } catch {
      // 用例里可能已经关过
    }
    try {
      db.close()
    } catch {
      // 同上
    }
  }
  resetAppLogForTests()
  resetTasksForTests()
  resetActivitiesForTests()
  resetAutoFetchForTests()
  clearCommandLog()
})

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    // Windows 上偶尔还有句柄没放，清理失败不影响结果
  }
})

/* ====================================================================== 测试辅助 */

function tempDir(name: string): string {
  dirSeq += 1
  const dir = path.join(root, `${name}-${dirSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 内存库 + 全套临时目录（日志/诊断/导出/备份）的 app。 */
function makeApp(tag: string, options: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const base = tempDir(tag)
  const db = openDatabase(':memory:')
  const built = buildApp({
    db,
    logger: false,
    logDir: path.join(base, 'logs'),
    diagnosticsDir: path.join(base, 'diagnostics'),
    exportsDir: path.join(base, 'exports'),
    backupsDir: path.join(base, 'backups'),
    ...options,
  })
  openApps.push({ app: built.app, db })
  return { db, app: built.app, paths: built.paths, base }
}

/** 在当前调用期间临时设置/清除环境变量（同步用），结束后还原。 */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const previous: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function readEvents(file: string): LogEvent[] {
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as LogEvent)
}

const ring = (event?: string): LogEvent[] =>
  event === undefined ? recentLogEvents() : recentLogEvents().filter((e) => e.event === event)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitUntil(check: () => boolean, timeoutMs = 15_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(intervalMs)
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`)
}

/** 本地 git 命令（测试里真建仓库，不 mock）。 */
const GIT_IDENTITY = [
  '-c',
  'user.email=dev@git-nest.test',
  '-c',
  'user.name=git-nest test',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'init.defaultBranch=main',
  '-c',
  'core.autocrlf=false',
]

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_IDENTITY, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  })
}

/** 建一个带 1 个提交、remote 指向 `remote` 的仓库。 */
function makeRepoWithRemote(name: string, remote: string): string {
  const dir = tempDir(name)
  git(dir, 'init', '-b', 'main')
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', '初始提交')
  git(dir, 'remote', 'add', 'origin', remote)
  git(dir, 'config', 'branch.main.remote', 'origin')
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main')
  return dir
}

/**
 * 手工构造「上一版」库（001–009 已应用、没有指纹记录），用于触发迁移前自动备份。
 * 与 `backups.test.ts` 的旧库夹具同一思路：不依赖旧代码，只回放旧迁移。
 */
function writeLegacyDb(dbFile: string): void {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true })
  const raw = new Database(dbFile)
  raw.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)')
  raw.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  for (const m of migrations.filter((x) => x.id < '010_data_safety')) {
    raw.exec(m.sql)
    raw
      .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
      .run(m.id, new Date().toISOString())
  }
  raw.close()
}

/** 一个只接受 TCP、永不回应的本地服务：让 git fetch 卡到超时（不连外网）。 */
async function startHangingServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('拿不到本地服务端口')
  return {
    url: `http://127.0.0.1:${address.port}/never.git`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** 给入口进程准备一份干净的环境（清掉所有 GIT_NEST_LOG_* / BACKUPS / DIAGNOSTICS 覆盖）。 */
function entryEnv(dbFile: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_NEST_DB: dbFile,
    GIT_NEST_PORT: '0',
    GIT_NEST_HOST: '127.0.0.1',
    ...extra,
  }
  for (const key of ENV_KEYS) delete env[key]
  return env
}

/** 起一次入口进程并等它退出（预期启动失败用）；返回退出码与输出便于失败时排查。 */
async function runEntryExpectExit(
  env: NodeJS.ProcessEnv,
  timeoutMs = 20_000,
): Promise<{ code: number | null; output: string }> {
  const serverDir = fileURLToPath(new URL('..', import.meta.url))
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  const result = await Promise.race([exited, sleep(timeoutMs).then(() => 'timeout' as const)])
  if (result === 'timeout') {
    child.kill()
    throw new Error(`入口进程没在 ${timeoutMs}ms 内退出；output=${output.slice(-800)}`)
  }
  return { code: result, output }
}

/* ====================================================================== app-log 单元 */

describe('resolveLogDir', () => {
  it('内存库 / 空路径默认 null；文件库默认同目录 logs/', () => {
    expect(resolveLogDir(':memory:')).toBeNull()
    expect(resolveLogDir('')).toBeNull()
    expect(resolveLogDir('   ')).toBeNull()
    const dbFile = path.join(root, 'db-root', 'git-nest.db')
    expect(resolveLogDir(dbFile)).toBe(path.join(root, 'db-root', 'logs'))
  })

  it('显式目录优先于 env；显式 null 最高优先；空串按没配处理', () => {
    const explicit = path.join(root, 'explicit-logs')
    const envDir = path.join(root, 'env-logs')
    withEnv({ GIT_NEST_LOG_DIR: envDir }, () => {
      expect(resolveLogDir(':memory:', explicit)).toBe(explicit)
      expect(resolveLogDir(':memory:', null)).toBeNull()
      expect(resolveLogDir(':memory:')).toBe(envDir)
      expect(resolveLogDir(':memory:', '')).toBe(envDir)
      expect(resolveLogDir('')).toBe(envDir)
    })
    withEnv({ GIT_NEST_LOG_DIR: '   ' }, () => {
      expect(resolveLogDir(':memory:')).toBeNull()
    })
  })
})

describe('app.log 的 JSONL 与级别', () => {
  it('每行 {ts, level, event, ...fields}；写入的是脱敏后的字段', () => {
    const dir = tempDir('jsonl')
    resetAppLogForTests()
    configureAppLog({ dir, level: 'debug' })

    logEvent('info', 'demo.event', { foo: 'bar', n: 1, flag: true })
    logEvent('debug', 'demo.debug', { step: 2 })

    const file = path.join(dir, 'app.log')
    const lines = readEvents(file)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ level: 'info', event: 'demo.event', foo: 'bar', n: 1, flag: true })
    expect(lines[0]!.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(lines[1]).toMatchObject({ level: 'debug', event: 'demo.debug', step: 2 })
    // 顶层键顺序：ts / level / event 在最前（人读/按行 grep 都方便）
    expect(Object.keys(lines[0]!).slice(0, 3)).toEqual(['ts', 'level', 'event'])
  })

  it('GIT_NEST_LOG_LEVEL 过滤落盘，但内存环形缓冲仍收全（默认 info 时 debug 不落盘）', () => {
    const dir = tempDir('levels')
    resetAppLogForTests()
    configureAppLog({ dir, level: 'warn' })

    logEvent('debug', 'lv.debug', { v: 1 })
    logEvent('info', 'lv.info', { v: 2 })
    logEvent('warn', 'lv.warn', { v: 3 })
    logEvent('error', 'lv.error', { v: 4 })

    const fileEvents = readEvents(path.join(dir, 'app.log'))
    expect(fileEvents.map((e) => e.event)).toEqual(['lv.warn', 'lv.error'])
    // 环形缓冲不受级别/文件开关影响（诊断包 activity 要完整时间线）
    const buffered = recentLogEvents()
    expect(buffered.map((e) => e.event)).toEqual(['lv.debug', 'lv.info', 'lv.warn', 'lv.error'])
  })

  it('env 可调级别与上限；未配置目录时只进内存、不写盘', () => {
    const dir = tempDir('env-level')
    resetAppLogForTests()
    withEnv({ GIT_NEST_LOG_LEVEL: 'error', GIT_NEST_LOG_MAX_BYTES: '12345', GIT_NEST_LOG_KEEP_FILES: '2' }, () => {
      configureAppLog({ dir })
    })
    logEvent('info', 'env.info')
    logEvent('warn', 'env.warn')
    logEvent('error', 'env.error')
    expect(readEvents(path.join(dir, 'app.log')).map((e) => e.event)).toEqual(['env.error'])
    expect(getLogInfo().limits).toEqual({ maxBytes: 12345, keepFiles: 2 })

    resetAppLogForTests()
    configureAppLog({ dir: null })
    logEvent('error', 'no-file.event')
    expect(getLogInfo()).toMatchObject({ dir: null, appLog: null, shellLog: null, files: [] })
    expect(ring('no-file.event')).toHaveLength(1)
  })

  it('默认常量：单文件 2MB、保留 5 份、环形 300 条', () => {
    expect(MAX_BYTES).toBe(2_000_000)
    expect(KEEP_FILES).toBe(5)
    expect(RING_LIMIT).toBe(300)
  })

  it('配置前产生的事件（如迁移前备份）在首次配置时补写进文件，且留在环形缓冲', () => {
    const dir = tempDir('pending')
    resetAppLogForTests()
    logEvent('info', 'pre.config', { where: 'before buildApp' })
    expect(fs.existsSync(path.join(dir, 'app.log'))).toBe(false)

    configureAppLog({ dir, level: 'info' })
    const lines = readEvents(path.join(dir, 'app.log'))
    expect(lines.map((e) => e.event)).toEqual(['pre.config'])
    expect(recentLogEvents().map((e) => e.event)).toContain('pre.config')
  })
})

describe('轮转与有界', () => {
  it('超过单文件上限先轮转：保留当前 + 归档，最旧被删，所有行仍是完整 JSONL', () => {
    const dir = tempDir('rotate')
    resetAppLogForTests()
    const maxBytes = 700
    const keepFiles = 3
    configureAppLog({ dir, level: 'info', maxBytes, keepFiles })

    for (let i = 0; i < 24; i += 1) {
      logEvent('info', 'rotate.event', { seq: i, pad: 'x'.repeat(140) })
    }

    const files = fs.readdirSync(dir).filter((f) => /^app.*\.log$/.test(f)).sort()
    expect(files).toEqual(['app.1.log', 'app.2.log', 'app.log'])
    expect(fs.existsSync(path.join(dir, 'app.3.log'))).toBe(false)

    // 每个文件都不超过上限（行本身小于上限，所以轮转前保证不越界），且每行都是完整 JSON
    const allEvents: LogEvent[] = []
    for (const name of files) {
      const file = path.join(dir, name)
      expect(fs.statSync(file).size).toBeLessThanOrEqual(maxBytes)
      allEvents.push(...readEvents(file))
    }
    const seqs = allEvents.map((e) => e.seq as number)
    expect(seqs.at(-1)).toBe(23) // 最新一条在当前文件末尾
    expect(seqs).not.toContain(0) // 最旧的已被轮转裁剪掉
    expect(new Set(seqs).size).toBe(seqs.length) // 没有重复/串写
    // 当前文件一定是最新的三条左右，归档里是稍旧的
    const current = readEvents(path.join(dir, 'app.log'))
    expect(current.at(-1)!.seq).toBe(23)
    expect(Math.min(...current.map((e) => e.seq as number))).toBeGreaterThan(
      Math.max(...readEvents(path.join(dir, 'app.2.log')).map((e) => e.seq as number)),
    )
  })

  it('启动/配置时若已有 app.log 已超限，先轮转再写', () => {
    const dir = tempDir('rotate-startup')
    resetAppLogForTests()
    fs.writeFileSync(path.join(dir, 'app.log'), `${'o'.repeat(900)}\n`, 'utf8')

    configureAppLog({ dir, level: 'info', maxBytes: 500, keepFiles: 2 })
    expect(fs.existsSync(path.join(dir, 'app.1.log'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'app.log'))).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'app.1.log'), 'utf8')).toContain('o'.repeat(900))

    logEvent('info', 'fresh.event')
    expect(readEvents(path.join(dir, 'app.log')).map((e) => e.event)).toEqual(['fresh.event'])
    expect(fs.existsSync(path.join(dir, 'app.2.log'))).toBe(false)
  })

  it('keepFiles=1 时只留当前文件（旧内容直接删）', () => {
    const dir = tempDir('rotate-one')
    resetAppLogForTests()
    configureAppLog({ dir, level: 'info', maxBytes: 300, keepFiles: 1 })
    for (let i = 0; i < 10; i += 1) logEvent('info', 'one.event', { seq: i, pad: 'y'.repeat(120) })
    const files = fs.readdirSync(dir).filter((f) => f.startsWith('app'))
    expect(files).toEqual(['app.log'])
    expect(fs.statSync(path.join(dir, 'app.log')).size).toBeLessThanOrEqual(300)
    expect(readEvents(path.join(dir, 'app.log')).at(-1)!.seq).toBe(9)
  })

  it('环形缓冲有上限（最近 300 条，旧→新），recentLogEvents(limit) 取最后 N 条', () => {
    resetAppLogForTests()
    configureAppLog({ dir: null })
    for (let i = 0; i < RING_LIMIT + 12; i += 1) logEvent('info', 'ring.event', { i })
    expect(recentLogEvents()).toHaveLength(RING_LIMIT)
    expect(recentLogEvents()[0]!.i).toBe(12)
    expect(recentLogEvents().at(-1)!.i).toBe(RING_LIMIT + 11)
    expect(recentLogEvents(5).map((e) => e.i)).toEqual([RING_LIMIT + 7, RING_LIMIT + 8, RING_LIMIT + 9, RING_LIMIT + 10, RING_LIMIT + 11])
    expect(recentLogEvents(0)).toEqual([])
    expect(recentLogEvents(10_000)).toHaveLength(RING_LIMIT)
  })

  it('写盘失败不影响业务：不抛、最多 console.error 一次，目录恢复后还能继续写', () => {
    const base = tempDir('write-fail')
    const notADir = path.join(base, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file', 'utf8')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    resetAppLogForTests()
    expect(() => configureAppLog({ dir: notADir })).not.toThrow()
    expect(() => logEvent('info', 'fail.one')).not.toThrow()
    expect(() => logEvent('error', 'fail.two', { a: 1 })).not.toThrow()
    expect(() => logEvent('info', 'fail.three')).not.toThrow()
    expect(errorSpy.mock.calls.length).toBeLessThanOrEqual(1)
    expect(ring('fail.two')).toHaveLength(1) // 内存缓冲照常拿到
    expect(getLogInfo().files).toEqual([]) // 目录根本读不了

    const good = path.join(base, 'logs')
    expect(() => configureAppLog({ dir: good })).not.toThrow()
    logEvent('info', 'recovered.event')
    expect(readEvents(path.join(good, 'app.log')).map((e) => e.event)).toEqual(['recovered.event'])
  })
})

describe('脱敏', () => {
  it('sanitizeValue：URL userinfo / token 参数 / Authorization / 敏感字段名，且不改原对象', () => {
    const raw = {
      password: 'p@ss',
      token: 'tok',
      secret: 'sec',
      authorization: 'Bearer abcdefgh',
      url: 'https://user:pass@github.com/org/repo.git?token=abc&access_token=def',
      note: 'Authorization: Bearer abcdefghijklmnop',
      nested: { password: 'x', ok: 'fine' },
      list: ['token=abc', 'ok'],
    }
    const clean = sanitizeValue(raw) as Record<string, unknown>
    expect(raw.password).toBe('p@ss') // 不改调用方对象
    expect(clean).toMatchObject({
      password: '***',
      token: '***',
      secret: '***',
      authorization: '***',
      url: 'https://***@github.com/org/repo.git?token=***&access_token=***',
      nested: { password: '***', ok: 'fine' },
      list: ['token=***', 'ok'],
    })
    expect(clean.note).toContain('Authorization: ***')
    expect(JSON.stringify(clean)).not.toContain('user:pass')
    expect(JSON.stringify(clean)).not.toContain('abcdefghijklmnop')
  })

  it('sanitizeString 覆盖常见凭据形态', () => {
    expect(sanitizeString('ssh://git@github.com/x.git')).toBe('ssh://***@github.com/x.git')
    expect(sanitizeString('https://u:p@h/x')).toBe('https://***@h/x')
    expect(sanitizeString('access_token=abc and token=def')).toBe('access_token=*** and token=***')
    expect(sanitizeString('x=1&refresh_token=RRR&foo=bar')).toBe('x=1&refresh_token=***&foo=bar')
    expect(sanitizeString('https://x.test/p?key=abc&sig=def')).toBe('https://x.test/p?key=***&sig=***')
    expect(sanitizeString('Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe(
      'Authorization: ***',
    )
    expect(sanitizeString('"password":"hunter2"')).toBe('"password":"***"')
    expect(sanitizeString('ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe('***')
    // 普通项目名/本地路径/普通 URL 不动（排障需要）
    expect(sanitizeString('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git')
    expect(sanitizeString('D:/repos/my-project')).toBe('D:/repos/my-project')
    expect(sanitizeString('https://github.com/org/repo')).toBe('https://github.com/org/repo')
  })

  it('logEvent 写盘前脱敏：敏感字段名、args 里的凭据、URL token 都擦掉', () => {
    const dir = tempDir('redact')
    resetAppLogForTests()
    configureAppLog({ dir, level: 'debug' })
    logEvent('info', 'redact.event', {
      remoteUrl: 'https://user:pass@example.com/org/repo.git?token=abc',
      args: ['-c', 'http.extraHeader=Authorization: Bearer sekret-token', 'https://u:p@example.com/r.git'],
      password: 'hunter2',
      nested: { access_token: 'tok-123', keep: 'visible' },
      note: '换 remote 到 https://user:pass@github.com/a/b.git?access_token=zzz',
    })
    const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf8')
    for (const secret of ['user:pass', 'hunter2', 'tok-123', 'sekret-token', 'token=abc', 'access_token=zzz']) {
      expect(text).not.toContain(secret)
    }
    const event = readEvents(path.join(dir, 'app.log'))[0]!
    expect(event.remoteUrl).toBe('https://***@example.com/org/repo.git?token=***')
    expect(event.password).toBe('***')
    expect(event.nested).toEqual({ access_token: '***', keep: 'visible' })
    expect(event.note).toContain('https://***@github.com/a/b.git?access_token=***')
    expect(JSON.stringify(event.args)).not.toContain('sekret-token')
  })

  it('Error / 循环引用 / BigInt / 保留字段都不会让 logEvent 抛错', () => {
    const dir = tempDir('robust')
    resetAppLogForTests()
    configureAppLog({ dir, level: 'debug' })
    const circular: Record<string, unknown> = { a: 1 }
    circular['self'] = circular
    expect(() =>
      logEvent('error', 'robust.event', {
        error: new Error('boom'),
        big: 10n,
        circular,
        event: 'fake',
        level: 'debug',
        ts: 'not-a-time',
        kept: 'yes',
      }),
    ).not.toThrow()
    const event = readEvents(path.join(dir, 'app.log'))[0]!
    expect(event.event).toBe('robust.event')
    expect(event.level).toBe('error')
    expect(event.ts).not.toBe('not-a-time')
    expect(event.kept).toBe('yes')
    expect(event.big).toBe('10')
    expect(event.circular).toMatchObject({ a: 1, self: '[circular]' })
    expect(event.error).toMatchObject({ name: 'Error', message: 'boom' })
    expect(describeError('plain message')).toEqual({ name: 'Error', message: 'plain message' })
  })
})

describe('日志尾部与文件列表', () => {
  it('readLogTail：取末尾 N 行；从中间截断时丢掉半行；不存在返回 []', () => {
    const dir = tempDir('tail')
    const file = path.join(dir, 'x.log')
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i}`)
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
    expect(readLogTail(file, { maxLines: 3 })).toEqual(['line-7', 'line-8', 'line-9'])
    expect(readLogTail(file, { maxLines: 100 })).toHaveLength(10)
    expect(readLogTail(path.join(dir, 'missing.log'), { maxLines: 10 })).toEqual([])
    expect(readLogTail(null)).toEqual([])
    expect(readLogTail(file, { maxLines: 0 })).toEqual([])

    // 每行 27 字符 + 换行；maxBytes=90 从中间开始读时，第一行（半行）必须被丢掉
    const bigLines = Array.from({ length: 5 }, (_, i) => `line-${i}-${'x'.repeat(20)}`)
    const big = path.join(dir, 'big.log')
    fs.writeFileSync(big, `${bigLines.join('\n')}\n`, 'utf8')
    const tail = readLogTail(big, { maxLines: 100, maxBytes: 90 })
    expect(tail.length).toBeGreaterThan(0)
    for (const line of tail) expect(bigLines).toContain(line)
    expect(tail.at(-1)).toBe(bigLines.at(-1))
  })

  it('getLogInfo：files 只列 app*.log* 与 git-nest.log*，按 mtime 新→旧；目录不存在 → []', () => {
    const dir = tempDir('loginfo')
    resetAppLogForTests()
    configureAppLog({ dir, level: 'info', maxBytes: 1234, keepFiles: 2 })
    logEvent('info', 'info.event')

    const names = ['app.1.log', 'git-nest.log', 'git-nest.log.1', 'other.txt', 'app.log.bak']
    for (const name of names) fs.writeFileSync(path.join(dir, name), `${name}\n`, 'utf8')
    fs.mkdirSync(path.join(dir, 'subdir.log'))
    // 明确 mtime 顺序：git-nest.log 最新、app.1.log 次之、app.log 最旧……
    const base = Date.now() - 100_000
    const mtimes: Record<string, number> = {
      'git-nest.log': base + 60_000,
      'app.1.log': base + 50_000,
      'git-nest.log.1': base + 40_000,
      'app.log.bak': base + 30_000,
      'app.log': base + 10_000,
    }
    for (const [name, ms] of Object.entries(mtimes)) {
      fs.utimesSync(path.join(dir, name), new Date(ms), new Date(ms))
    }
    // app.log 是刚写的，重新压一下 mtime 让它成为最旧（验证排序按 mtime 而不是名字）
    fs.utimesSync(path.join(dir, 'app.log'), new Date(base + 10_000), new Date(base + 10_000))
    for (const name of ['other.txt']) fs.utimesSync(path.join(dir, name), new Date(base + 90_000), new Date(base + 90_000))

    const info = getLogInfo()
    expect(info.dir).toBe(path.resolve(dir))
    expect(info.appLog).toBe(path.join(path.resolve(dir), 'app.log'))
    expect(info.shellLog).toBe(path.join(path.resolve(dir), 'git-nest.log'))
    expect(info.limits).toEqual({ maxBytes: 1234, keepFiles: 2 })
    expect(info.files.map((f) => f.name)).toEqual([
      'git-nest.log',
      'app.1.log',
      'git-nest.log.1',
      'app.log.bak',
      'app.log',
    ])
    expect(info.files[0]!.updatedAt).toBe(new Date(base + 60_000).toISOString())
    expect(info.files.every((f) => f.size > 0)).toBe(true)
    expect(listLogFiles(path.join(dir, 'does-not-exist'))).toEqual([])
    expect(listLogFiles(null)).toEqual([])
  })
})

/* ====================================================================== 客户端日志 */

describe('recordClientLog 单元：去重 / 限流 / detail 截断', () => {
  it('同 event+message 5 秒内去重；超过 5 秒可再记', () => {
    resetAppLogForTests()
    configureAppLog({ dir: null })
    expect(recordClientLog({ event: 'dedupe.e', message: 'same' }, 1_000)).toBe('logged')
    expect(recordClientLog({ event: 'dedupe.e', message: 'same' }, 1_000 + CLIENT_LOG_DEDUPE_MS - 1)).toBe(
      'duplicate',
    )
    expect(recordClientLog({ event: 'dedupe.e', message: 'other' }, 1_500)).toBe('logged')
    expect(recordClientLog({ event: 'dedupe.e', message: 'same' }, 1_000 + CLIENT_LOG_DEDUPE_MS)).toBe(
      'logged',
    )
    expect(ring('client.log').filter((e) => e.clientEvent === 'dedupe.e')).toHaveLength(3)
  })

  it('每分钟最多 100 条（滑动窗口）；被限流的静默丢弃、不占额度', () => {
    resetAppLogForTests()
    configureAppLog({ dir: null })
    const t0 = 10_000
    for (let i = 0; i < CLIENT_LOG_RATE_LIMIT; i += 1) {
      expect(recordClientLog({ event: 'rate.e', message: `m-${i}` }, t0 + i)).toBe('logged')
    }
    expect(recordClientLog({ event: 'rate.e', message: 'm-over' }, t0 + 200)).toBe('rate_limited')
    // 同一时刻再来一条仍被限流（超限的不占额度）
    expect(recordClientLog({ event: 'rate.e', message: 'm-over-2' }, t0 + 201)).toBe('rate_limited')
    expect(ring('client.log').filter((e) => e.clientEvent === 'rate.e')).toHaveLength(CLIENT_LOG_RATE_LIMIT)

    // 窗口滑过 60s：最旧的时间戳被清掉，可以再记
    expect(
      recordClientLog({ event: 'rate.e', message: 'm-after-window' }, t0 + CLIENT_LOG_RATE_WINDOW_MS + 1),
    ).toBe('logged')
  })

  it('detail 序列化后 > 4000 字符截断成字符串并标 detailTruncated；小对象原样保留', () => {
    resetAppLogForTests()
    configureAppLog({ dir: null })
    recordClientLog(
      { event: 'detail.big', message: 'big', detail: { blob: 'x'.repeat(5_000) } },
      1_000,
    )
    recordClientLog({ event: 'detail.small', message: 'small', detail: { step: 1, ok: true } }, 2_000)

    const big = ring('client.log').find((e) => e.clientEvent === 'detail.big')!
    expect(typeof big.detail).toBe('string')
    expect((big.detail as string).length).toBe(CLIENT_LOG_DETAIL_MAX_CHARS)
    expect(big.detailTruncated).toBe(true)
    const small = ring('client.log').find((e) => e.clientEvent === 'detail.small')!
    expect(small.detail).toEqual({ step: 1, ok: true })
    expect(small.detailTruncated).toBeUndefined()
  })
})

describe('POST /api/client-log', () => {
  it('合法上报 → {ok:true}；事件 client.log 带客户端字段与真实级别', async () => {
    const { app } = makeApp('client-ok')
    const res = await app.inject({
      method: 'POST',
      url: '/api/client-log',
      headers: json,
      payload: {
        level: 'warn',
        event: 'render.error',
        message: '界面炸了',
        detail: { stack: 'Error: x', route: '/projects' },
        at: '2026-12-19T00:00:00.000Z',
        url: 'http://localhost:36378/projects',
      },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    const event = ring('client.log').at(-1)!
    expect(event).toMatchObject({
      level: 'warn',
      event: 'client.log',
      clientLevel: 'warn',
      clientEvent: 'render.error',
      message: '界面炸了',
      detail: { stack: 'Error: x', route: '/projects' },
      at: '2026-12-19T00:00:00.000Z',
      url: 'http://localhost:36378/projects',
    })
  })

  it('缺省 level 按 info 记；写盘失败/目录不可用也回 {ok:true}', async () => {
    const base = tempDir('client-write-fail')
    const notADir = path.join(base, 'not-a-dir')
    fs.writeFileSync(notADir, 'file', 'utf8')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app } = makeApp('client-fail', { logDir: notADir })
    const res = await app.inject({
      method: 'POST',
      url: '/api/client-log',
      headers: json,
      payload: { event: 'api.network', message: '网络断了' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    expect(errorSpy.mock.calls.length).toBeLessThanOrEqual(1)
    expect(ring('client.log').at(-1)).toMatchObject({ clientLevel: 'info', clientEvent: 'api.network' })
  })

  it('非法 body 一律 422，且不写入 client.log', async () => {
    const { app } = makeApp('client-422')
    const cases: unknown[] = [
      undefined,
      [],
      { event: 'only-event' },
      { event: '', message: 'm' },
      { event: 'x'.repeat(81), message: 'm' },
      { event: 'e', message: 'm'.repeat(2001) },
      { event: 'e', message: 'm', level: 'trace' },
      { event: 'e', message: 'm', at: 123 },
      { event: 'e', message: 'm', url: { href: 'x' } },
    ]
    for (const payload of cases) {
      const res = await app.inject(
        payload === undefined
          ? { method: 'POST', url: '/api/client-log' }
          : { method: 'POST', url: '/api/client-log', headers: json, payload: JSON.stringify(payload) },
      )
      expect(res.statusCode, JSON.stringify(payload)).toBe(422)
      expect(res.json().code).toBe('validation_failed')
    }
    expect(ring('client.log')).toHaveLength(0)
    // 422 由错误处理器落成 http.error（4xx 是 warn 级）
    const errors = ring('http.error')
    expect(errors).toHaveLength(cases.length)
    expect(errors.every((e) => e.status === 422 && e.level === 'warn')).toBe(true)
  })

  it('同 event+message 5 秒内去重；不同 message 各记一条', async () => {
    const { app } = makeApp('client-dedupe')
    const post = (message: string) =>
      app.inject({
        method: 'POST',
        url: '/api/client-log',
        headers: json,
        payload: { event: 'web.dedupe', message },
      })
    expect((await post('boom')).statusCode).toBe(200)
    expect((await post('boom')).statusCode).toBe(200)
    expect((await post('boom-2')).statusCode).toBe(200)
    expect(ring('client.log').filter((e) => e.clientEvent === 'web.dedupe')).toHaveLength(2)
  })

  it('每分钟最多 100 条：第 101 条起静默丢弃，仍回 200 {ok:true}', async () => {
    const { app } = makeApp('client-rate')
    for (let i = 0; i < CLIENT_LOG_RATE_LIMIT + 3; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/client-log',
        headers: json,
        payload: { event: 'web.rate', message: `m-${i}` },
      })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ ok: true })
    }
    expect(ring('client.log').filter((e) => e.clientEvent === 'web.rate')).toHaveLength(
      CLIENT_LOG_RATE_LIMIT,
    )
  })

  it('detail 超大时经 HTTP 截断（不把整段 5000 字符写进日志）', async () => {
    const { app, paths } = makeApp('client-detail')
    const res = await app.inject({
      method: 'POST',
      url: '/api/client-log',
      headers: json,
      payload: { event: 'web.big', message: 'big', detail: { blob: 'z'.repeat(5_000) } },
    })
    expect(res.statusCode).toBe(200)
    const event = ring('client.log').at(-1)!
    expect(event.detailTruncated).toBe(true)
    expect((event.detail as string).length).toBe(CLIENT_LOG_DETAIL_MAX_CHARS)
    const text = fs.readFileSync(path.join(paths.logDir!, 'app.log'), 'utf8')
    expect(text).not.toContain('z'.repeat(CLIENT_LOG_DETAIL_MAX_CHARS + 10))
  })

  it('写接口的跨站闸同样覆盖新 POST 接口（client-log / diagnostics）', async () => {
    const { app, paths } = makeApp('client-write-guard')
    const evil = { origin: 'http://evil.example', ...json }
    const clientRes = await app.inject({
      method: 'POST',
      url: '/api/client-log',
      headers: evil,
      payload: { event: 'web.evil', message: '跨站写入不该生效' },
    })
    expect(clientRes.statusCode).toBe(403)
    expect(clientRes.json().code).toBe('cross_origin_blocked')
    expect(ring('client.log')).toHaveLength(0)

    const diagRes = await app.inject({
      method: 'POST',
      url: '/api/data/diagnostics',
      headers: evil,
      payload: {},
    })
    expect(diagRes.statusCode).toBe(403)
    expect(fs.existsSync(paths.diagnosticsDir!)).toBe(false)
  })
})

/* ====================================================================== HTTP 埋点 */

describe('HTTP 4xx/5xx 与慢请求事件', () => {
  it('4xx/5xx 各记一条 http.error（500 带 stack）、慢请求记 http.slow、成功快请求不记', async () => {
    const { app, paths } = makeApp('http-events', { slowRequestMs: 20 })
    // 测试专用路由：必须在第一次 inject（app ready）之前注册
    app.get('/api/__test-boom', async () => {
      throw new Error('boom-test-error')
    })
    app.get('/api/__test-slow', async () => {
      await sleep(70)
      return { ok: true }
    })

    // 1) 成功且快：不记任何 http.* 事件
    const health = await app.inject({ method: 'GET', url: '/api/health' })
    expect(health.statusCode).toBe(200)
    expect(ring().filter((e) => e.event.startsWith('http.'))).toHaveLength(0)

    // 2) 兜底 404（不经过错误处理器，由 onResponse 补记）；URL 里的 token 参数要脱敏
    const nope = await app.inject({ method: 'GET', url: '/api/__test-nope?token=SECRET_QUERY_TOKEN' })
    expect(nope.statusCode).toBe(404)
    expect(nope.json().code).toBe('not_found')
    let events = ring('http.error').filter((e) => String(e.url).startsWith('/api/__test-nope'))
    expect(events).toHaveLength(1) // 去重：只有一条
    expect(events[0]).toMatchObject({
      method: 'GET',
      url: '/api/__test-nope?token=***',
      status: 404,
      code: 'not_found',
      level: 'warn',
    })
    expect(String(events[0]!.message)).toContain('没有这个接口')
    expect(JSON.stringify(events[0])).not.toContain('SECRET_QUERY_TOKEN')
    expect(JSON.stringify(recentLogEvents())).not.toContain('SECRET_QUERY_TOKEN')

    // 3) 路由里抛出的 404（错误处理器记录，onResponse 不重复记）
    const ghost = await app.inject({ method: 'GET', url: '/api/projects/999999' })
    expect(ghost.statusCode).toBe(404)
    events = ring('http.error').filter((e) => e.url === '/api/projects/999999')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ status: 404, code: 'not_found', message: '项目不存在' })

    // 4) 跨站写闸 403（onRequest 直接回，不抛错）
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auto-fetch',
      headers: { origin: 'http://evil.example' },
    })
    expect(blocked.statusCode).toBe(403)
    events = ring('http.error').filter((e) => e.url === '/api/auto-fetch')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ method: 'POST', status: 403, code: 'cross_origin_blocked', level: 'warn' })
    expect(String(events[0]!.message)).toContain('拒绝跨站写入')
    expect(String(events[0]!.message)).toContain('http://evil.example')

    // 5) 422：路由内 parse() 抛 HttpError（HttpError 分支）
    const bad = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '  ' },
    })
    expect(bad.statusCode).toBe(422)
    events = ring('http.error').filter((e) => e.url === '/api/projects')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ status: 422, code: 'validation_failed', level: 'warn' })
    expect(Array.isArray(events[0]!.issues)).toBe(true)

    // 6) 422：路由直接 schema.parse 抛 ZodError（ZodError 分支）
    const badSettings = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: {},
    })
    expect(badSettings.statusCode).toBe(422)
    events = ring('http.error').filter((e) => e.url === '/api/settings')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ status: 422, code: 'validation_failed', message: '参数有误' })
    expect(Array.isArray(events[0]!.issues)).toBe(true)

    // 7) 500：带真实 message 与 stack；响应仍只给通用一句
    const boom = await app.inject({ method: 'GET', url: '/api/__test-boom' })
    expect(boom.statusCode).toBe(500)
    expect(boom.json()).toMatchObject({ code: 'internal_error', message: '服务器出错了，看日志' })
    events = ring('http.error').filter((e) => e.url === '/api/__test-boom')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ status: 500, code: 'internal_error', level: 'error' })
    expect(String(events[0]!.message)).toContain('boom-test-error')
    expect(String(events[0]!.stack)).toContain('boom-test-error')
    expect(String(events[0]!.stack)).toContain('at ')

    // 8) 慢请求：<400 且 >= 阈值 → http.slow；不是 error
    const slow = await app.inject({ method: 'GET', url: '/api/__test-slow' })
    expect(slow.statusCode).toBe(200)
    const slowEvents = ring('http.slow').filter((e) => e.url === '/api/__test-slow')
    expect(slowEvents).toHaveLength(1)
    expect(slowEvents[0]).toMatchObject({ method: 'GET', status: 200, level: 'warn' })
    expect(slowEvents[0]!.ms as number).toBeGreaterThanOrEqual(20)
    expect(ring('http.error').filter((e) => e.url === '/api/__test-slow')).toHaveLength(0)

    // 落盘（默认 info 级）：4xx/5xx/慢请求都写进了 app.log；健康检查与快请求没有
    const fileEvents = readEvents(path.join(paths.logDir!, 'app.log'))
    const fileHttp = fileEvents.filter((e) => e.event === 'http.error' || e.event === 'http.slow')
    expect(fileHttp.map((e) => `${e.event}:${String(e.url)}:${String(e.status)}`)).toEqual(
      expect.arrayContaining([
        'http.error:/api/__test-nope?token=***:404',
        'http.error:/api/projects/999999:404',
        'http.error:/api/auto-fetch:403',
        'http.error:/api/projects:422',
        'http.error:/api/settings:422',
        'http.error:/api/__test-boom:500',
        'http.slow:/api/__test-slow:200',
      ]),
    )
    const boomLine = fileEvents.find((e) => e.event === 'http.error' && e.url === '/api/__test-boom')
    expect(String(boomLine?.stack)).toContain('boom-test-error')
    expect(fileEvents.some((e) => e.url === '/api/health')).toBe(false)
  })

  it('SSE 长连接不算慢请求（即使耗时超过阈值）', async () => {
    const { app } = makeApp('http-sse', { slowRequestMs: 10 })
    const { createTask, finish } = await import('../src/lib/tasks.ts')
    const task = createTask('check', [{ id: 1, name: 'x' }], { skipped: 0 })
    finish(task, { skipped: 1 })
    // 任务已结束：SSE 立刻收尾（closed），但整个请求从建立到结束也 > 10ms
    const res = await app.inject({ method: 'GET', url: `/api/updates/${task.id}/events` })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('"type":"closed"')
    await sleep(20)
    expect(ring('http.slow').filter((e) => String(e.url).includes('/events'))).toHaveLength(0)
  })
})

/* ====================================================================== /api/data/logs */

describe('GET /api/data/logs', () => {
  it('返回目录、app/shell/诊断路径、文件列表（mtime 新→旧）与上限', async () => {
    const { app, paths, base } = makeApp('logs-api', { logMaxBytes: 123_456, logKeepFiles: 3 })
    await app.inject({ method: 'GET', url: '/api/health' })
    // 写一条事件生成 app.log（GET health 本身不记日志）
    logEvent('info', 'logs.api.event')
    fs.writeFileSync(path.join(paths.logDir!, 'git-nest.log'), 'shell line\n', 'utf8')
    fs.writeFileSync(path.join(paths.logDir!, 'app.1.log'), '{"old":1}\n', 'utf8')
    fs.writeFileSync(path.join(base, 'not-in-logs.txt'), 'x', 'utf8')
    const t = Date.now() - 50_000
    fs.utimesSync(path.join(paths.logDir!, 'git-nest.log'), new Date(t + 30_000), new Date(t + 30_000))
    fs.utimesSync(path.join(paths.logDir!, 'app.1.log'), new Date(t + 20_000), new Date(t + 20_000))
    fs.utimesSync(path.join(paths.logDir!, 'app.log'), new Date(t + 10_000), new Date(t + 10_000))

    const res = await app.inject({ method: 'GET', url: '/api/data/logs' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(Object.keys(body).sort()).toEqual(
      ['appLog', 'diagnosticsDir', 'dir', 'files', 'limits', 'shellLog'].sort(),
    )
    expect(body.dir).toBe(paths.logDir)
    expect(body.appLog).toBe(path.join(paths.logDir!, 'app.log'))
    expect(body.shellLog).toBe(path.join(paths.logDir!, 'git-nest.log'))
    expect(body.diagnosticsDir).toBe(paths.diagnosticsDir)
    expect(body.limits).toEqual({ maxBytes: 123_456, keepFiles: 3 })
    expect(body.files.map((f: { name: string }) => f.name)).toEqual([
      'git-nest.log',
      'app.1.log',
      'app.log',
    ])
    expect(body.files[0]).toMatchObject({
      name: 'git-nest.log',
      size: 'shell line\n'.length,
      updatedAt: new Date(t + 30_000).toISOString(),
    })
    // 不属于日志的文件不出现在列表里
    expect(JSON.stringify(body.files)).not.toContain('not-in-logs')
  })

  it('内存库且未注入目录：dir/appLog/shellLog/diagnosticsDir 全为 null，files=[]', async () => {
    const db = openDatabase(':memory:')
    const built = buildApp({ db, logger: false })
    openApps.push({ app: built.app, db })
    const res = await built.app.inject({ method: 'GET', url: '/api/data/logs' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      dir: null,
      appLog: null,
      shellLog: null,
      diagnosticsDir: null,
      files: [],
      limits: { maxBytes: MAX_BYTES, keepFiles: KEEP_FILES },
    })
  })
})

/* ====================================================================== 命令观察者 */

describe('命令观察者（git.command）', () => {
  it('成功命令记 debug（默认 info 不落盘、进环形缓冲）；带 label/args/cwd/code/ms/timedOut', async () => {
    const { app, paths } = makeApp('cmd-observer')
    const repo = tempDir('cmd-repo')
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: 'cmd-proj', path: repo },
    })
    expect(res.statusCode).toBe(201)

    const cmds = ring('git.command')
    expect(cmds.length).toBeGreaterThan(0)
    const entry = cmds.at(-1)!
    expect(entry).toMatchObject({ level: 'debug', event: 'git.command' })
    expect(Array.isArray(entry.args)).toBe(true)
    expect((entry.args as string[]).length).toBeGreaterThan(0)
    expect(typeof entry.cwd).toBe('string')
    expect(typeof entry.code).toBe('number')
    expect(typeof entry.ms).toBe('number')
    expect(entry.timedOut).toBe(false)
    // 命令确实是在项目目录里跑的
    expect(String(entry.cwd).replace(/\\/g, '/').toLowerCase()).toContain(
      repo.replace(/\\/g, '/').toLowerCase(),
    )
    // 默认 info 级别：debug 的 git.command 不落盘
    const file = fs.readFileSync(path.join(paths.logDir!, 'app.log'), 'utf8')
    expect(file).not.toContain('"event":"git.command"')
  })

  it('logLevel=debug 时 git.command 落盘；超时命令记 warn（服务端观察者映射）', async () => {
    const { paths } = makeApp('cmd-timeout', { logLevel: 'debug' })
    const cwd = tempDir('cmd-timeout-cwd')
    // hash-object --stdin 会一直等 stdin（execFile 不关 stdin）→ 稳定触发超时
    const result = await runGit(['hash-object', '--stdin'], { cwd, timeoutMs: 200, label: 'test-timeout' })
    expect(result.timedOut).toBe(true)
    expect(result.code).toBe(124)

    const timeoutEvent = ring('git.command').find((e) => e.label === 'test-timeout')
    expect(timeoutEvent).toBeDefined()
    expect(timeoutEvent).toMatchObject({
      level: 'warn',
      timedOut: true,
      code: 124,
      label: 'test-timeout',
    })
    const fileEvents = readEvents(path.join(paths.logDir!, 'app.log'))
    expect(fileEvents.some((e) => e.event === 'git.command' && e.label === 'test-timeout')).toBe(true)
  })
})

/* ====================================================================== 关键动作事件 */

describe('项目 / 设置 / 扫描 / 分类标签 / 告警确认事件', () => {
  it('创建、更新、批量设置、标签、分类、设置、扫描、确认告警都有事件；记录正文不进日志', async () => {
    const { app, paths } = makeApp('actions-project')
    const repo = tempDir('actions-repo')
    const recordText = 'MOJIBAKE-SECRET-RECORD-BODY-只应进数据库'

    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '动作项目', path: repo, category: 'tools', record: recordText, remoteUrl: 'https://example.invalid/x.git' },
    })
    expect(created.statusCode).toBe(201)
    const projectId = created.json().project.id as number
    const projectCreated = ring('project.created').at(-1)!
    expect(projectCreated).toMatchObject({
      projectId,
      name: '动作项目',
      path: repo.replace(/\\/g, '/'),
      category: 'tools',
      hasRemote: true,
      remoteHost: 'example.invalid',
      hasRecord: true,
    })
    // 完整远程 URL（可能含凭据/私有路径）不进日志，只留 host
    expect(JSON.stringify(projectCreated)).not.toContain('https://example.invalid/x.git')
    expect(JSON.stringify(projectCreated)).not.toContain('/x.git')
    expect(JSON.stringify(projectCreated)).not.toContain(recordText)

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: json,
      payload: { name: '动作项目-改' },
    })
    expect(patched.statusCode).toBe(200)
    expect(ring('project.updated').at(-1)).toMatchObject({
      projectId,
      fields: ['name'],
      repointed: false,
    })

    const batched = await app.inject({
      method: 'POST',
      url: '/api/projects/batch',
      headers: json,
      payload: { ids: [projectId], paused: true },
    })
    expect(batched.statusCode).toBe(200)
    expect(ring('project.batch_updated').at(-1)).toMatchObject({
      ids: [projectId],
      updated: 1,
      missing: 0,
    })

    const tagged = await app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/tags`,
      headers: json,
      payload: { tagNames: ['重要'] },
    })
    expect(tagged.statusCode).toBe(200)
    expect(ring('project.tags_updated').at(-1)).toMatchObject({ projectId, tagNames: ['重要'] })

    const tagRes = await app.inject({
      method: 'POST',
      url: '/api/tags',
      headers: json,
      payload: { name: '临时标签', color: '#123456' },
    })
    expect(tagRes.statusCode).toBe(201)
    const tagId = tagRes.json().tag.id as number
    expect(ring('tag.created').at(-1)).toMatchObject({ tagId, name: '临时标签' })
    expect((await app.inject({ method: 'DELETE', url: `/api/tags/${tagId}` })).statusCode).toBe(200)
    expect(ring('tag.deleted').at(-1)).toMatchObject({ tagId })

    const catRes = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: json,
      payload: { label: 'AI 项目' },
    })
    expect(catRes.statusCode).toBe(201)
    const catKey = catRes.json().category.key as string
    expect(ring('category.created').at(-1)).toMatchObject({ key: catKey, label: 'AI 项目' })
    const catPatch = await app.inject({
      method: 'PATCH',
      url: `/api/categories/${catKey}`,
      headers: json,
      payload: { icon: 'book-open' },
    })
    expect(catPatch.statusCode).toBe(200)
    expect(ring('category.updated').at(-1)).toMatchObject({ key: catKey, fields: ['icon'] })
    const catDel = await app.inject({ method: 'DELETE', url: `/api/categories/${catKey}` })
    expect(catDel.statusCode).toBe(200)
    expect(ring('category.deleted').at(-1)).toMatchObject({ key: catKey })

    const settingsRes = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { concurrency: 2, gitTimeoutMs: 60_000, readmeImages: true },
    })
    expect(settingsRes.statusCode).toBe(200)
    const settingsEvent = ring('settings.updated').at(-1)!
    // keys 是 zod 解析后的键顺序（schema 字段顺序），不是请求 JSON 的书写顺序
    expect(settingsEvent.keys).toEqual(['gitTimeoutMs', 'concurrency', 'readmeImages'])
    expect(settingsEvent).toMatchObject({ concurrency: 2, gitTimeoutMs: 60_000, readmeImages: true })

    const scanDir = tempDir('scan-empty')
    const scanRes = await app.inject({
      method: 'POST',
      url: '/api/scan',
      headers: json,
      payload: { dir: scanDir, depth: 1, remember: true },
    })
    expect(scanRes.statusCode).toBe(200)
    expect(ring('scan.started').at(-1)).toMatchObject({ dir: scanDir.replace(/\\/g, '/'), depth: 1, remember: true })
    expect(ring('scan.finished').at(-1)).toMatchObject({
      dir: scanDir.replace(/\\/g, '/'),
      candidates: 0,
      found: 0,
      truncated: false,
    })
    expect(typeof ring('scan.finished').at(-1)!.ms).toBe('number')
    // 记扫描目录也是一次设置写：单列 via=scan
    expect(
      ring('settings.updated').some((e) => e.via === 'scan' && Array.isArray(e.keys) && e.keys.includes('scanDirs')),
    ).toBe(true)

    const confirm = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/confirm-rewrite` })
    expect(confirm.statusCode).toBe(200)
    expect(confirm.json()).toMatchObject({ acknowledged: true, alreadyConfirmed: true })
    expect(ring('rewrite.confirmed').at(-1)).toMatchObject({
      projectId,
      acknowledged: true,
      alreadyConfirmed: true,
    })

    // 所有事件（内存缓冲与落盘文件）都不含记录正文
    expect(JSON.stringify(recentLogEvents())).not.toContain(recordText)
    const fileText = fs.readFileSync(path.join(paths.logDir!, 'app.log'), 'utf8')
    expect(fileText).not.toContain(recordText)
    expect(fileText).toContain('"event":"project.created"')
    expect(fileText).toContain('"event":"settings.updated"')
  })
})

describe('导出 / 导入 / 备份 / 回收站事件', () => {
  it('export、import、backup、trash.moved/restored/purged 都能按时间线查到', async () => {
    const { app, paths, base } = makeApp('actions-data')
    const repo = tempDir('actions-data-repo')
    const recordText = 'DATA-RECORD-BODY-不应出现在日志里'
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '数据项目', path: repo, record: recordText, remoteUrl: 'https://example.invalid/x.git' },
    })
    expect(created.statusCode).toBe(201)
    const projectId = created.json().project.id as number

    // 导出
    const exportRes = await app.inject({
      method: 'POST',
      url: '/api/data/export',
      headers: json,
      payload: { format: 'json' },
    })
    expect(exportRes.statusCode).toBe(200)
    const exported = exportRes.json()
    expect(exported.path.startsWith(paths.exportsDir)).toBe(true)
    const exportedData = JSON.parse(fs.readFileSync(exported.path, 'utf8'))
    const exportEvent = ring('data.exported').at(-1)!
    expect(exportEvent).toMatchObject({
      format: 'json',
      file: path.basename(exported.path),
      dir: path.resolve(paths.exportsDir),
      bytes: exported.bytes,
      counts: { projects: 1, categories: 0, tags: 0 },
    })

    // 导入同一份：全部跳过；且导入前自动备份
    const importRes = await app.inject({
      method: 'POST',
      url: '/api/data/import',
      headers: json,
      payload: { data: exportedData },
    })
    expect(importRes.statusCode).toBe(200)
    expect(importRes.json()).toMatchObject({ projectsCreated: 0, projectsSkipped: 1 })
    expect(ring('data.imported').at(-1)).toMatchObject({
      format: 'git-nest-export',
      version: 1,
      created: 0,
      skipped: 1,
      categoriesCreated: 0,
      tagsCreated: 0,
      total: 1,
    })
    expect(ring('backup.created').some((e) => e.reason === 'pre-import')).toBe(true)

    // 手动备份
    const backupRes = await app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(backupRes.statusCode).toBe(200)
    const backupName = backupRes.json().backup.name as string
    const backupEvent = ring('backup.created').find((e) => e.reason === 'manual')!
    expect(backupEvent).toMatchObject({ reason: 'manual', name: backupName })
    expect(typeof backupEvent.size).toBe('number')
    expect(typeof backupEvent.durationMs).toBe('number')
    expect(fs.existsSync(path.join(base, 'backups', backupName))).toBe(true)

    // 移进回收站 → 恢复 → 再移进 → 彻底删除（触发 pre-purge 备份）
    const del1 = await app.inject({ method: 'DELETE', url: `/api/projects/${projectId}` })
    expect(del1.statusCode).toBe(200)
    const trashId1 = del1.json().trashId as number
    expect(ring('project.moved_to_trash').at(-1)).toMatchObject({ projectId, trashId: trashId1, name: '数据项目' })
    expect(ring('trash.moved').at(-1)).toMatchObject({ trashId: trashId1, projectId, name: '数据项目' })

    const restore = await app.inject({ method: 'POST', url: `/api/trash/${trashId1}/restore` })
    expect(restore.statusCode).toBe(200)
    expect(ring('trash.restored').at(-1)).toMatchObject({ trashId: trashId1, name: '数据项目' })

    const del2 = await app.inject({ method: 'DELETE', url: `/api/projects/${projectId}` })
    const trashId2 = del2.json().trashId as number
    const purge = await app.inject({ method: 'DELETE', url: `/api/trash/${trashId2}` })
    expect(purge.statusCode).toBe(200)
    expect(ring('trash.purged').at(-1)).toMatchObject({ trashId: trashId2, name: '数据项目' })
    expect(ring('backup.created').some((e) => e.reason === 'pre-purge')).toBe(true)

    // 记录正文不进日志（导出文件本身当然有记录——那是用户数据备份，不是日志）
    expect(JSON.stringify(recentLogEvents())).not.toContain(recordText)
    const fileText = fs.readFileSync(path.join(paths.logDir!, 'app.log'), 'utf8')
    expect(fileText).not.toContain(recordText)
    for (const eventName of [
      'data.exported',
      'data.imported',
      'backup.created',
      'trash.moved',
      'trash.restored',
      'trash.purged',
    ]) {
      expect(fileText).toContain(`"event":"${eventName}"`)
    }
    expect(ring('trash.purged').at(-1)!.level).toBe('info')
  })

  it('备份失败：backup.failed（error）带原因与目录，手动备份接口回 500 backup_failed', async () => {
    const base = tempDir('backup-fail-log')
    const notADir = path.join(base, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file', 'utf8')
    const { app } = makeApp('backup-fail-app', { backupsDir: notADir })

    const res = await app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(res.statusCode).toBe(500)
    expect(res.json().code).toBe('backup_failed')

    const failed = ring('backup.failed').at(-1)!
    expect(failed).toMatchObject({
      level: 'error',
      reason: 'manual',
      label: '手动备份',
      dir: path.resolve(notADir),
    })
    expect(String((failed.error as { message?: string }).message)).toContain('无法创建备份目录')
    expect(ring('backup.created')).toHaveLength(0)
    expect(
      ring('http.error').filter((e) => e.url === '/api/data/backup' && e.status === 500),
    ).toHaveLength(1)
  })
})

describe('迁移前自动备份事件（日志配置前的 pending 补写）', () => {
  it('旧库升级：openDatabase 里产生的 pre-migration backup.created 在 buildApp 后补写进 app.log', () => {
    const base = tempDir('pre-migration-log')
    const dbFile = path.join(base, 'data', 'git-nest.db')
    writeLegacyDb(dbFile)

    // 此时 app-log 还没配置：openDatabase 里的迁移前备份把 backup.created 放进 pending
    const db = openDatabase(dbFile)
    let pushed = false
    try {
      const built = buildApp({ db, logger: false, exportsDir: path.join(base, 'exports') })
      openApps.push({ app: built.app, db })
      pushed = true

      // 默认目录从数据库旁派生；首次 configure 把 pending 补写进了 app.log
      const logFile = path.join(base, 'data', 'logs', 'app.log')
      expect(fs.existsSync(logFile)).toBe(true)
      const events = readEvents(logFile)
      const created = events.find((e) => e.event === 'backup.created')
      expect(created).toBeDefined()
      expect(created).toMatchObject({
        level: 'info',
        reason: 'pre-migration',
        label: '迁移前自动备份',
      })
      expect(String(created!.name)).toMatch(/^git-nest-pre-migration-\d{8}-\d{6}(?:-\d+)?\.db$/)
      expect(fs.existsSync(path.join(base, 'data', 'backups', String(created!.name)))).toBe(true)
      // 环形缓冲也保留（诊断包 activity 能看到启动前发生的这次备份）
      expect(
        recentLogEvents().some((e) => e.event === 'backup.created' && e.reason === 'pre-migration'),
      ).toBe(true)
    } finally {
      if (!pushed) db.close()
    }
  })
})

/* ====================================================================== 任务事件 */

describe('任务事件（lib/tasks.ts 集中埋点）', () => {
  it('检查项：skipped / status_error / rewritten / 成功 debug / item_failed；取消；整体失败', async () => {
    const { paths } = makeApp('task-events')

    // 1) 检查任务：五种项结果 + 取消 + 收尾
    const t1 = createTask(
      'check',
      [
        { id: 1, name: 'rw' },
        { id: 2, name: 'err' },
        { id: 3, name: 'ok' },
        { id: 4, name: 'norepo' },
        { id: 5, name: 'throw' },
      ],
      { skipped: 2 },
    )
    expect(ring('task.created').at(-1)).toMatchObject({
      taskId: t1.id,
      kind: 'check',
      total: 5,
      projectIds: [1, 2, 3, 4, 5],
      skipped: 2,
    })
    markRunning(t1, 1)
    markDone(t1, 1, { status: 'behind', recommendation: { verdict: 'rewritten' }, error: null })
    markDone(t1, 2, { status: 'error', error: { kind: 'timeout', message: '超时了' }, recommendation: null })
    markDone(t1, 3, { status: 'up_to_date', recommendation: { verdict: 'safe' }, error: null })
    markDone(t1, 4, { status: 'not_a_repo', recommendation: null, error: null })
    markFailed(t1, 5, '炸了')
    finish(t1, { failed: 1, skipped: 2 })

    const mine1 = recentLogEvents().filter((e) => e.taskId === t1.id)
    expect(mine1.map((e) => e.event)).toEqual([
      'task.created',
      'task.item_issue', // rewritten
      'task.item_issue', // status_error
      'task.item_done', // 成功项只在 debug
      'task.item_issue', // not_a_repo → skipped
      'task.item_issue', // markFailed → failed
      'task.item_failed', // markFailed → error
      'task.finished',
    ])
    const issues = mine1.filter((e) => e.event === 'task.item_issue')
    expect(issues.map((e) => e.issue)).toEqual(['rewritten', 'status_error', 'skipped', 'failed'])
    expect(issues.every((e) => e.level === 'warn')).toBe(true)
    expect(issues[1]).toMatchObject({ projectId: 2, status: 'error', error: { kind: 'timeout', message: '超时了' } })
    expect(issues[2]).toMatchObject({ projectId: 4, status: 'not_a_repo' })
    expect(issues[3]).toMatchObject({ projectId: 5, error: { message: '炸了' } })
    const failedItem = mine1.find((e) => e.event === 'task.item_failed')!
    expect(failedItem).toMatchObject({ level: 'error', projectId: 5, error: { message: '炸了' } })
    const doneItem = mine1.find((e) => e.event === 'task.item_done')!
    expect(doneItem).toMatchObject({ level: 'debug', projectId: 3, status: 'up_to_date', verdict: 'safe' })
    const finished1 = mine1.find((e) => e.event === 'task.finished')!
    expect(finished1).toMatchObject({
      level: 'info',
      kind: 'check',
      status: 'done',
      cancelled: false,
      summary: { failed: 1, skipped: 2 },
    })
    expect(finished1.durationMs as number).toBeGreaterThanOrEqual(0)

    // 2) 更新任务：updated / skipped / failed 三种 outcome
    const t2 = createTask('apply', [
      { id: 11, name: 'up' },
      { id: 12, name: 'skip' },
      { id: 13, name: 'fail' },
    ])
    markDone(t2, 11, {
      outcome: 'updated',
      status: 'up_to_date',
      reason: null,
      error: null,
      newCommits: 2,
      summary: '已更新',
    })
    markDone(t2, 12, {
      outcome: 'skipped',
      status: 'diverged',
      reason: '有待确认的改写告警',
      error: null,
      newCommits: 0,
      summary: '跳过',
    })
    markDone(t2, 13, {
      outcome: 'failed',
      status: 'error',
      reason: null,
      error: { kind: 'network', message: '连不上远程' },
      newCommits: 0,
      summary: '失败',
    })
    finish(t2, { updated: 1, skipped: 1, failed: 1 })

    const mine2 = recentLogEvents().filter((e) => e.taskId === t2.id)
    expect(mine2.map((e) => e.event)).toEqual([
      'task.created',
      'task.item_done',
      'task.item_issue',
      'task.item_issue',
      'task.item_failed',
      'task.finished',
    ])
    expect(mine2.find((e) => e.event === 'task.item_done')).toMatchObject({
      level: 'debug',
      outcome: 'updated',
      newCommits: 2,
      projectId: 11,
    })
    const skipIssue = mine2.filter((e) => e.event === 'task.item_issue')[0]!
    expect(skipIssue).toMatchObject({ issue: 'skipped', outcome: 'skipped', reason: '有待确认的改写告警' })
    const failIssue = mine2.filter((e) => e.event === 'task.item_issue')[1]!
    expect(failIssue).toMatchObject({
      issue: 'failed',
      outcome: 'failed',
      error: { kind: 'network', message: '连不上远程' },
    })
    const failItem = mine2.find((e) => e.event === 'task.item_failed')!
    expect(failItem).toMatchObject({ level: 'error', projectId: 13, error: { kind: 'network', message: '连不上远程' } })
    expect(mine2.find((e) => e.event === 'task.finished')).toMatchObject({
      summary: { updated: 1, skipped: 1, failed: 1 },
      status: 'done',
    })

    // 3) 取消：排队项立即作废，结算为 cancelled
    const t3 = createTask('check', [{ id: 21, name: 'a' }, { id: 22, name: 'b' }])
    requestCancel(t3.id)
    finish(t3, { skipped: 0 }, { cancelled: true })
    const mine3 = recentLogEvents().filter((e) => e.taskId === t3.id)
    expect(mine3.map((e) => e.event)).toEqual([
      'task.created',
      'task.cancel_requested',
      'task.finished',
    ])
    expect(mine3[1]).toMatchObject({ cancelledPending: 2, done: 2, total: 2 })
    expect(mine3[2]).toMatchObject({
      status: 'cancelled',
      cancelled: true,
      summary: { skipped: 0, cancelled: 2 },
    })

    // 4) 任务级 failTask（runCheck/runApply 的后台 catch 走它）
    const t4 = createTask('apply', [{ id: 31, name: 'x' }])
    failTask(t4, '整体失败')
    const mine4 = recentLogEvents().filter((e) => e.taskId === t4.id)
    expect(mine4.map((e) => e.event)).toEqual(['task.created', 'task.failed'])
    expect(mine4[1]).toMatchObject({
      level: 'error',
      kind: 'apply',
      error: { message: '整体失败' },
    })

    // 默认 info 落盘：任务创建/失败/跳过/收尾都在 app.log；item_done 是 debug 不落盘
    const fileEvents = readEvents(path.join(paths.logDir!, 'app.log'))
    const fileTaskNames = fileEvents.filter((e) => String(e.event).startsWith('task.')).map((e) => e.event)
    expect(fileTaskNames).toContain('task.created')
    expect(fileTaskNames).toContain('task.item_issue')
    expect(fileTaskNames).toContain('task.item_failed')
    expect(fileTaskNames).toContain('task.cancel_requested')
    expect(fileTaskNames).toContain('task.failed')
    expect(fileTaskNames).toContain('task.finished')
    expect(fileTaskNames).not.toContain('task.item_done')
    expect(ring('task.item_done').length).toBeGreaterThan(0)
  })
})

describe('检查任务集成：sync.error / task.item_issue / task.finished', () => {
  it('远程不可达（本地拒绝连接）：失败归因落到 sync.error 与任务事件，任务正常收尾', async () => {
    const { app, paths } = makeApp('check-fail')
    await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { gitTimeoutMs: 2_000, concurrency: 1 },
    })
    // 127.0.0.1:1 必然拒绝连接；比 .invalid 域名快得多，也不依赖外网
    const repo = makeRepoWithRemote('bad-remote-repo', 'http://127.0.0.1:1/x.git')
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '坏远程', path: repo, remoteUrl: 'http://127.0.0.1:1/x.git' },
    })
    expect(created.statusCode).toBe(201)
    const projectId = created.json().project.id as number

    const start = await app.inject({
      method: 'POST',
      url: '/api/updates/check',
      headers: json,
      payload: { ids: [projectId] },
    })
    expect(start.statusCode).toBe(202)
    const taskId = start.json().id as string
    await waitUntil(() => {
      const task = ring().find((e) => e.event === 'task.finished' && e.taskId === taskId)
      return task !== undefined
    }, 20_000)

    const finished = ring('task.finished').find((e) => e.taskId === taskId)!
    expect(finished).toMatchObject({ kind: 'check', status: 'done' })
    const summary = finished.summary as Record<string, number>
    expect(summary.failed).toBe(1)
    expect(summary.skipped).toBe(0)

    const syncError = ring('sync.error').find((e) => e.projectId === projectId)!
    expect(syncError).toBeDefined()
    expect(syncError).toMatchObject({
      level: 'warn',
      projectId,
      name: '坏远程',
      label: 'check',
      status: 'error',
    })
    expect(typeof (syncError.error as { kind?: unknown }).kind).toBe('string')
    expect(String((syncError.error as { message?: unknown }).message).length).toBeGreaterThan(0)
    expect(typeof syncError.durationMs).toBe('number')

    const issue = ring('task.item_issue').find((e) => e.taskId === taskId)!
    expect(issue).toMatchObject({ level: 'warn', issue: 'status_error', projectId, name: '坏远程' })
    expect((issue.error as { message?: string }).message?.length).toBeGreaterThan(0)

    // 失败链路的每一条都落盘（默认 info）
    const fileEvents = readEvents(path.join(paths.logDir!, 'app.log'))
    expect(fileEvents.some((e) => e.event === 'sync.error' && e.projectId === projectId)).toBe(true)
    expect(fileEvents.some((e) => e.event === 'task.item_issue' && e.taskId === taskId)).toBe(true)
    expect(fileEvents.some((e) => e.event === 'task.finished' && e.taskId === taskId)).toBe(true)
  })
})

describe('auto-fetch 轮次事件', () => {
  it('空清单也能看到 round_started / round_finished（含 summary 与耗时）', async () => {
    const { app, paths } = makeApp('auto-fetch-empty')
    const res = await app.inject({ method: 'POST', url: '/api/auto-fetch' })
    expect(res.statusCode).toBe(200)
    expect(res.json().summary).toMatchObject({ projects: 0, checked: 0, skipped: 0, failed: 0 })

    const started = ring('auto-fetch.round_started').at(-1)!
    expect(started).toMatchObject({ level: 'info', projects: 0 })
    const finished = ring('auto-fetch.round_finished').at(-1)!
    expect(finished).toMatchObject({ level: 'info', cancelled: false })
    expect(finished.summary).toMatchObject({ projects: 0, checked: 0, skipped: 0, failed: 0 })
    expect(finished.durationMs as number).toBeGreaterThanOrEqual(0)
    expect(ring('auto-fetch.cancelled')).toHaveLength(0)
    const file = fs.readFileSync(path.join(paths.logDir!, 'app.log'), 'utf8')
    expect(file).toContain('"event":"auto-fetch.round_started"')
    expect(file).toContain('"event":"auto-fetch.round_finished"')
  })

  it('轮次被取消：排队仓库不再启动；记 auto-fetch.cancelled 与 cancelled=true 的收尾', async () => {
    const { app } = makeApp('auto-fetch-cancel')
    const hanging = await startHangingServer()
    try {
      await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: json,
        // 设置下限是 1000ms（测试也不能绕过 schema）；1.5s 足够让「第一仓在跑、第二仓排队」
        payload: { concurrency: 1, gitTimeoutMs: 1_500 },
      })
      for (const i of [1, 2]) {
        const repo = makeRepoWithRemote(`auto-cancel-repo-${i}`, hanging.url)
        const res = await app.inject({
          method: 'POST',
          url: '/api/projects',
          headers: json,
          payload: { name: `挂起仓库-${i}`, path: repo, remoteUrl: hanging.url },
        })
        expect(res.statusCode).toBe(201)
      }

      const pending = app.inject({ method: 'POST', url: '/api/auto-fetch' })
      // 第一个仓库的 fetch 已经发出（doAutoFetch 同步前缀就启动了 worker）；此时取消
      await waitUntil(() => ring('auto-fetch.round_started').length > 0, 5_000)
      await sleep(100)
      const cancelled = cancelAutoFetch()
      expect(cancelled).toBe(true)
      const res = await pending
      expect(res.statusCode).toBe(200)
      const summary = res.json().summary
      expect(summary).toMatchObject({ projects: 2, failed: 1, checked: 0, skipped: 0 })

      const cancelEvent = ring('auto-fetch.cancelled').at(-1)!
      expect(cancelEvent).toMatchObject({ level: 'info', projects: 2, processed: 1 })
      expect(typeof cancelEvent.durationMs).toBe('number')
      const finished = ring('auto-fetch.round_finished').at(-1)!
      expect(finished).toMatchObject({ cancelled: true })
      expect(finished.summary).toMatchObject({ projects: 2, failed: 1 })
      expect(ring().some((e) => e.event === 'auto-fetch.round_failed')).toBe(false)
    } finally {
      await hanging.close()
    }
  })
})

/* ====================================================================== 入口进程 */

describe('入口进程（index.ts）：app.started 与关停事件', () => {
  it('真起一次入口：app.started 带版本/环境/路径/设置摘要；关停记 requested/step/done', async () => {
    const serverDir = fileURLToPath(new URL('..', import.meta.url))
    const base = tempDir('entrypoint')
    const dbFile = path.join(base, 'data', 'git-nest.db')
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer()
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const address = srv.address()
        if (address === null || typeof address === 'string') {
          srv.close()
          reject(new Error('拿不到空闲端口'))
          return
        }
        const p = address.port
        srv.close(() => resolve(p))
      })
    })

    const env: NodeJS.ProcessEnv = { ...process.env, GIT_NEST_DB: dbFile, GIT_NEST_PORT: String(port), GIT_NEST_HOST: '127.0.0.1' }
    for (const key of ENV_KEYS) delete env[key]

    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: serverDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
    const deadline = Date.now() + 25_000
    let healthy = false
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`)
        if (res.ok) {
          healthy = true
          break
        }
      } catch {
        // 还没起来
      }
      await sleep(100)
    }
    try {
      expect(healthy, `sidecar 没起来；stderr=${stderr.slice(-800)}`).toBe(true)
      const logsRes = await fetch(`http://127.0.0.1:${port}/api/data/logs`)
      expect(logsRes.status).toBe(200)
      const logs = (await logsRes.json()) as { dir: string | null; appLog: string | null; diagnosticsDir: string | null }
      expect(logs.dir).toBe(path.join(base, 'data', 'logs'))
      expect(logs.appLog).toBe(path.join(base, 'data', 'logs', 'app.log'))
      expect(logs.diagnosticsDir).toBe(path.join(base, 'data', 'diagnostics'))

      const shutdown = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ cancelTasks: false }),
      })
      expect(shutdown.status).toBe(202)
      const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout' as const)])
      expect(code, `进程没在 15s 内退出；stderr=${stderr.slice(-800)}`).toBe(0)

      const file = path.join(base, 'data', 'logs', 'app.log')
      expect(fs.existsSync(file)).toBe(true)
      const events = readEvents(file)
      const names = events.map((e) => e.event)
      expect(names).toEqual(['app.started', 'shutdown.requested', 'app.shutdown_step', 'app.shutdown_done'])

      const started = events[0]!
      expect(started).toMatchObject({
        level: 'info',
        version: APP_VERSION,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        port,
        host: '127.0.0.1',
        dbFile: path.resolve(dbFile),
        logDir: path.join(base, 'data', 'logs'),
        backupsDir: path.join(base, 'data', 'backups'),
        exportsDir: path.join(base, 'data', 'exports'),
        diagnosticsDir: path.join(base, 'data', 'diagnostics'),
        schemaOk: true,
      })
      expect(typeof started.pid).toBe('number')
      expect(String(started.schemaFingerprint)).toMatch(/^[0-9a-f]{64}$/)
      expect(started.settings).toEqual({
        concurrency: 4,
        gitTimeoutMs: 120_000,
        confirmThreshold: 20,
        readmeImages: false,
        scanDirsCount: 0,
        imageHostsCount: 0,
      })

      expect(events[1]).toMatchObject({ reason: 'POST /api/shutdown', cancelTasks: false })
      expect(String(events[2]!.message)).toContain('开始关闭')
      expect(events[3]).toMatchObject({ code: 0 })
    } finally {
      if (child.exitCode === null) child.kill()
      await Promise.race([exited, sleep(3_000)])
    }
  }, 60_000)

  it('启动失败（库结构不兼容）：退出码 1，app.start_failed 写进数据库旁 logs/app.log', async () => {
    const base = tempDir('entry-schema-fail')
    const dbFile = path.join(base, 'data', 'git-nest.db')
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    const raw = new Database(dbFile)
    raw.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)')
    raw
      .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
      .run('999_from_future', new Date().toISOString())
    raw.close()

    const { code, output } = await runEntryExpectExit(entryEnv(dbFile))
    expect(code, output).toBe(1)
    const file = path.join(base, 'data', 'logs', 'app.log')
    expect(fs.existsSync(file)).toBe(true)
    const events = readEvents(file)
    expect(events.map((e) => e.event)).toEqual(['app.start_failed'])
    expect(events[0]).toMatchObject({ level: 'error', reason: 'SchemaCompatibilityError' })
    expect(String(events[0]!.message)).toContain('当前程序不认识的迁移')
    expect(String(events[0]!.message)).toContain('999_from_future')
  }, 60_000)

  it('启动失败（迁移前自动备份失败）：backup.failed 由 pending 补写 + app.start_failed，退出码 1', async () => {
    const base = tempDir('entry-backup-fail')
    const dbFile = path.join(base, 'data', 'git-nest.db')
    writeLegacyDb(dbFile)
    // 备份目录被一个普通文件占住 → 迁移前备份失败（BackupError）→ 启动中止
    fs.writeFileSync(path.join(base, 'data', 'backups'), 'not a dir', 'utf8')

    const { code, output } = await runEntryExpectExit(entryEnv(dbFile))
    expect(code, output).toBe(1)
    const events = readEvents(path.join(base, 'data', 'logs', 'app.log'))
    expect(events.map((e) => e.event)).toEqual(['backup.failed', 'app.start_failed'])
    expect(events[0]).toMatchObject({
      level: 'error',
      reason: 'pre-migration',
      label: '迁移前自动备份',
    })
    expect(String((events[0]!.error as { message?: string }).message)).toContain('无法创建备份目录')
    expect(events[1]).toMatchObject({ level: 'error', reason: 'BackupError' })
    expect(String(events[1]!.message)).toContain('无法创建备份目录')
  }, 60_000)
})
