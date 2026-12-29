import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '@roost/core'
import { clearCommandLog, recentCommands, runGit } from '@roost/core/git'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { migrations } from '../src/db/migrations.ts'
import { schemaFingerprint } from '../src/db/schema.ts'
import {
  configureAppLog,
  logEvent,
  recentLogEvents,
  resetAppLogForTests,
} from '../src/lib/app-log.ts'
import { resetActivitiesForTests } from '../src/lib/activity.ts'
import { resetAutoFetchForTests } from '../src/lib/auto-fetch.ts'
import {
  DIAGNOSTICS_KEEP,
  PACK_ACTIVITY_LIMIT,
  PACK_APP_TAIL_LINES,
  PACK_SHELL_TAIL_LINES,
  PACK_SOFT_LIMIT_BYTES,
  pruneDiagnostics,
  resolveDiagnosticsDir,
  writeDiagnosticsPack,
  type DiagnosticsPack,
} from '../src/lib/diagnostics-pack.ts'
import { readSettings } from '../src/lib/settings.ts'
import {
  createTask,
  finish,
  markDone,
  markRunning,
  resetTasksForTests,
} from '../src/lib/tasks.ts'

/**
 * 诊断包（`lib/diagnostics-pack.ts` + `POST /api/data/diagnostics`）测试。
 *
 * 覆盖：
 * - 目录解析（显式 / env / 内存库 → null / 数据库旁 diagnostics/）；
 * - 一个真实文件库场景下整包内容：app/paths/schema/settings/counts/activity/tasks/
 *   backups/commands/logs（app 300 行、shell 200 行、每份 128KB 上限）；
 * - 脱敏：note、手工追加的原始日志行、shell 日志、命令 args/cwd、客户端日志 detail、
 *   URL userinfo/token/Authorization 全部擦掉；记录正文 / README / 报告大块 / commit 列表
 *   不进包；
 * - 任务精简快照（去掉大块 report/incoming/outgoing）；备份不含完整路径；
 * - 保留最近 10 份（旧自动删、无关文件不动）、同秒不覆盖（-2）、写入失败 500、无目录 409；
 * - 软上限 1.5MB 裁剪（truncated）；activity / tail 上限；
 * - 内存库 + 注入诊断目录也可用（logDir 为 null 时 tail 为空）。
 *
 * 所有文件都在临时目录；不写仓库 `data/`。
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const json = { 'content-type': 'application/json' }
const ENV_KEYS = [
  'ROOST_LOG_DIR',
  'ROOST_LOG_LEVEL',
  'ROOST_LOG_MAX_BYTES',
  'ROOST_LOG_KEEP_FILES',
  'ROOST_DIAGNOSTICS_DIR',
  'ROOST_BACKUPS_DIR',
] as const

type FastifyApp = ReturnType<typeof buildApp>['app']

let root: string
let dirSeq = 0
const savedEnv: Record<string, string | undefined> = {}
const openApps: { app: FastifyApp; db: DB }[] = []

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'roost-diagnostics-')))
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(async () => {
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
    // Windows 偶尔还有句柄没放
  }
})

/* ====================================================================== 辅助 */

function tempDir(name: string): string {
  dirSeq += 1
  const dir = path.join(root, `${name}-${dirSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitUntil(check: () => boolean, timeoutMs = 15_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(intervalMs)
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`)
}

/** 文件库 + 默认派生目录（logDir / diagnosticsDir / backupsDir 都从数据库旁派生）+ 注入 exportsDir。 */
function makeFileApp(tag: string, options: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const base = tempDir(tag)
  const dbFile = path.join(base, 'data', 'roost.db')
  const db = openDatabase(dbFile)
  const exportsDir = path.join(base, 'exports')
  const built = buildApp({ db, logger: false, exportsDir, ...options })
  openApps.push({ app: built.app, db })
  return { db, app: built.app, paths: built.paths, base, dbFile, exportsDir }
}

/** 内存库 app（默认 logDir/diagnosticsDir/backupsDir 为 null；按需注入）。 */
function makeMemoryApp(tag: string, options: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const db = openDatabase(':memory:')
  const base = tempDir(tag)
  const built = buildApp({ db, logger: false, exportsDir: path.join(base, 'exports'), ...options })
  openApps.push({ app: built.app, db })
  return { db, app: built.app, paths: built.paths, base }
}

function readPack(file: string): DiagnosticsPack {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as DiagnosticsPack
}

/** 直接调库导出（测试固定时刻/同秒命名/裁剪用）。 */
function writeDirect(
  ctx: { db: DB; paths: ReturnType<typeof buildApp>['paths'] },
  now: Date,
  note?: string,
) {
  return writeDiagnosticsPack(ctx.db, {
    paths: {
      dbFile: ctx.paths.dbFile,
      logDir: ctx.paths.logDir,
      backupsDir: ctx.paths.backupsDir,
      exportsDir: ctx.paths.exportsDir,
      diagnosticsDir: ctx.paths.diagnosticsDir,
    },
    now,
    ...(note === undefined ? {} : { note }),
  })
}

/* ====================================================================== 目录解析 */

describe('resolveDiagnosticsDir', () => {
  it('显式 / env / 内存库 / 文件库的优先级（与日志、备份同一套）', () => {
    const dir = tempDir('diag-resolve')
    const explicit = path.join(dir, 'explicit-diag')
    const envDir = path.join(dir, 'env-diag')
    const dbFile = path.join(dir, 'data', 'roost.db')
    expect(resolveDiagnosticsDir(':memory:')).toBeNull()
    expect(resolveDiagnosticsDir('')).toBeNull()
    expect(resolveDiagnosticsDir(dbFile)).toBe(path.join(dir, 'data', 'diagnostics'))
    expect(resolveDiagnosticsDir(':memory:', explicit)).toBe(explicit)
    expect(resolveDiagnosticsDir(':memory:', null)).toBeNull()
    process.env['ROOST_DIAGNOSTICS_DIR'] = envDir
    try {
      expect(resolveDiagnosticsDir(':memory:')).toBe(envDir)
      expect(resolveDiagnosticsDir(':memory:', null)).toBeNull()
      expect(resolveDiagnosticsDir(':memory:', explicit)).toBe(explicit)
      expect(resolveDiagnosticsDir(':memory:', '')).toBe(envDir)
    } finally {
      delete process.env['ROOST_DIAGNOSTICS_DIR']
    }
  })
})

/* ====================================================================== 整包内容 */

describe('POST /api/data/diagnostics：整包内容与脱敏', () => {
  it('汇总 app/paths/schema/settings/counts/activity/tasks/backups/commands/logs；脱敏且不带记录正文/报告大块', async () => {
    const ctx = makeFileApp('diag-main')
    const { app, db, paths } = ctx

    // 默认路径一律从数据库文件旁派生（与 logs/、backups/、exports/ 同级）
    const dataDir = path.dirname(path.resolve(ctx.dbFile))
    expect(paths).toMatchObject({
      dbFile: path.resolve(ctx.dbFile),
      dataDir,
      logDir: path.join(dataDir, 'logs'),
      diagnosticsDir: path.join(dataDir, 'diagnostics'),
      backupsDir: path.join(dataDir, 'backups'),
      exportsDir: path.resolve(ctx.exportsDir),
    })
    const logDir = paths.logDir!
    const diagnosticsDir = paths.diagnosticsDir!

    /* ---- 数据准备 ---- */
    // p1：带记录正文 + README（都不该进诊断包）、标签、分类
    const repo1 = tempDir('diag-repo1')
    fs.writeFileSync(path.join(repo1, 'README.md'), '# README-SECRET-TEXT\n', 'utf8')
    const p1 = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: {
        name: '诊断项目一',
        path: repo1,
        record: 'RECORD-SECRET-TEXT：这是我的私人记录',
        remoteUrl: 'https://example.invalid/one.git',
        category: 'tools',
      },
    })
    expect(p1.statusCode).toBe(201)
    const p1Id = p1.json().project.id as number
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/projects/${p1Id}/tags`,
          headers: json,
          payload: { tagNames: ['重要'] },
        })
      ).statusCode,
    ).toBe(200)

    // p2：归档 + 暂停（计入 counts）
    const p2 = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '归档暂停项目', path: tempDir('diag-repo2'), remoteUrl: 'https://example.invalid/two.git' },
    })
    expect(p2.statusCode).toBe(201)
    const p2Id = p2.json().project.id as number
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/projects/batch',
          headers: json,
          payload: { ids: [p2Id], paused: true, archived: true },
        })
      ).statusCode,
    ).toBe(200)

    // p3：移进回收站（trash 计数）
    const p3 = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '回收站项目', path: tempDir('diag-repo3'), remoteUrl: 'https://example.invalid/three.git' },
    })
    expect(p3.statusCode).toBe(201)
    const p3Id = p3.json().project.id as number
    expect((await app.inject({ method: 'DELETE', url: `/api/projects/${p3Id}` })).statusCode).toBe(200)

    // 自定义分类（内置 4 个 + 1 = 5）
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/categories',
          headers: json,
          payload: { label: 'AI 项目' },
        })
      ).statusCode,
    ).toBe(201)

    // 设置（进 pack.settings）
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/settings',
          headers: json,
          payload: { concurrency: 2 },
        })
      ).statusCode,
    ).toBe(200)

    // 手动备份（counts.backups / backups 列表）
    const backupRes = await app.inject({ method: 'POST', url: '/api/data/backup' })
    expect(backupRes.statusCode).toBe(200)
    const backupName = backupRes.json().backup.name as string

    // p4：非 git 目录 → 跑一次真实 check 任务（not_a_repo 很快，不联网）
    const p4 = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '任务项目', path: tempDir('diag-repo4'), remoteUrl: 'https://example.invalid/four.git' },
    })
    expect(p4.statusCode).toBe(201)
    const p4Id = p4.json().project.id as number
    const checkStart = await app.inject({
      method: 'POST',
      url: '/api/updates/check',
      headers: json,
      payload: { ids: [p4Id] },
    })
    expect(checkStart.statusCode).toBe(202)
    const httpTaskId = checkStart.json().id as string
    await waitUntil(() =>
      recentLogEvents().some((e) => e.event === 'task.finished' && e.taskId === httpTaskId),
    )

    // 两个「大块结果」的直接任务：确认诊断包里的任务快照只留精简字段
    const slimCheck = createTask('check', [{ id: 91, name: 'slim-check' }])
    markRunning(slimCheck, 91)
    markDone(slimCheck, 91, {
      status: 'behind',
      ahead: 0,
      behind: 1,
      outgoing: [{ shortHash: 'aaaaaaa', subject: 'COMMIT-SUBJECT-SECRET-OUT', author: 'a', date: '2026-01-01' }],
      incoming: [{ shortHash: 'bbbbbbb', subject: 'COMMIT-SUBJECT-SECRET-IN', author: 'b', date: '2026-01-02' }],
      tags: ['v1'],
      recommendation: {
        verdict: 'rewritten',
        ahead: 0,
        behind: 1,
        canPull: false,
        reason: 'REPORT-SECRET-REASON',
      },
      upstreamSha: 'deadbeef',
      error: null,
    })
    finish(slimCheck, { failed: 1, skipped: 0 })

    const slimApply = createTask('apply', [{ id: 92, name: 'slim-apply' }])
    markRunning(slimApply, 92)
    markDone(slimApply, 92, {
      outcome: 'failed',
      newCommits: 0,
      status: 'error',
      reason: null,
      error: { kind: 'network', message: '连不上远程' },
      summary: 'REPORT-SECRET-SUMMARY',
    })
    finish(slimApply, { failed: 1 })

    // 导出（data.exported 事件；导出文件里的记录正文不该进诊断包）
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/data/export',
          headers: json,
          payload: { format: 'json' },
        })
      ).statusCode,
    ).toBe(200)

    /*
      一条带凭据的本地 git 命令（不联网、必然成功）：`remote add` 的 args 里带
      `http://user:pass@...`，命令日志（commands）与 git.command 事件都必须脱敏。
    */
    const cmdRepo = tempDir('diag-cmd-repo')
    execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-b', 'main'], {
      cwd: cmdRepo,
      encoding: 'utf8',
    })
    const cmdResult = await runGit(['remote', 'add', 'diag', 'http://user:pass@example.invalid/x.git'], {
      cwd: cmdRepo,
      timeoutMs: 8_000,
      label: 'diag-cred',
    })
    expect(cmdResult.code, cmdResult.stderr).toBe(0)

    // 客户端上报（detail/url 里的凭据也要脱敏）
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/client-log',
          headers: json,
          payload: {
            level: 'error',
            event: 'web.error',
            message: '界面出错',
            detail: { url: 'https://user:pass@example.com/x?token=abc', stack: 'Error: boom' },
            url: 'http://localhost:36378/projects?token=abc',
          },
        })
      ).statusCode,
    ).toBe(200)

    // 壳日志（roost.log）：250 行，尾部带凭据；诊断包只取最后 200 行并脱敏
    const shellLines = Array.from({ length: 250 }, (_, i) => {
      if (i === 249) return 'shell 249 Authorization: Bearer supersecret-shell-token'
      if (i === 248) return 'shell 248 https://user:pass@github.com/a/b.git?token=abc'
      return `shell line ${i}`
    })
    fs.writeFileSync(path.join(logDir, 'roost.log'), `${shellLines.join('\n')}\n`, 'utf8')

    // 手工追加一条「旧/原始」JSONL 行（模拟未经 app-log 脱敏的日志）：尾部也要擦干净
    fs.appendFileSync(
      path.join(logDir, 'app.log'),
      `${JSON.stringify({
        ts: '2026-12-19T00:00:00.000Z',
        level: 'warn',
        event: 'manual.raw',
        url: 'https://user:pass@example.com/y?token=abc',
        note: 'Authorization: Bearer rawsecret',
      })}\n`,
      'utf8',
    )

    /* ---- 导出诊断包 ---- */
    const note =
      '更新失败，界面卡住：https://user:pass@example.com/x?token=abc Authorization: Bearer notesecret'
    const res = await app.inject({
      method: 'POST',
      url: '/api/data/diagnostics',
      headers: json,
      payload: { note },
    })
    expect(res.statusCode, res.body).toBe(200)
    const result = res.json() as { path: string; dir: string; bytes: number; generatedAt: string }
    expect(Object.keys(result).sort()).toEqual(['bytes', 'dir', 'generatedAt', 'path'])
    expect(result.dir).toBe(path.resolve(diagnosticsDir))
    expect(result.path).toMatch(/roost-diag-\d{8}-\d{6}(?:-\d+)?\.json$/)
    expect(path.dirname(result.path)).toBe(path.resolve(diagnosticsDir))
    expect(fs.existsSync(result.path)).toBe(true)
    expect(result.bytes).toBe(fs.statSync(result.path).size)
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(new Date(result.generatedAt).toString()).not.toBe('Invalid Date')

    const rawText = fs.readFileSync(result.path, 'utf8')
    const pack = readPack(result.path)

    /* ---- 顶层与元信息 ---- */
    expect(pack.format).toBe('roost-diagnostics')
    expect(pack.version).toBe(1)
    expect(pack.generatedAt).toBe(result.generatedAt)
    expect(pack.truncated).toBeUndefined()
    expect(pack.note).toContain('更新失败，界面卡住')
    expect(pack.note).toContain('https://***@example.com/x?token=***')
    expect(pack.note).toContain('Authorization: ***')
    expect(pack.note).not.toContain('user:pass')
    expect(pack.note).not.toContain('notesecret')

    expect(pack.app).toMatchObject({
      name: 'roost',
      version: APP_VERSION,
      pid: process.pid,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    })
    expect(pack.app.uptimeSec).toBeGreaterThanOrEqual(0)

    expect(pack.paths).toEqual({
      dbFile: path.resolve(ctx.dbFile),
      dataDir,
      logDir: path.resolve(logDir),
      backupsDir: path.resolve(paths.backupsDir!),
      exportsDir: path.resolve(paths.exportsDir),
      diagnosticsDir: path.resolve(diagnosticsDir),
    })

    const fingerprint = schemaFingerprint()
    expect(pack.schema).toEqual({
      ok: true,
      fingerprint,
      appliedCount: migrations.length,
      migrationsCount: migrations.length,
      storedFingerprint: fingerprint,
    })

    // Agent 的 API Key 按字段名统一打码（即使为空也显示 ***，不暴露任何值）
    expect(pack.settings).toEqual({ ...readSettings(db), agentApiKey: '***' })
    expect(pack.settings.concurrency).toBe(2)

    // 项目 3（p1/p2/p4；p3 已在回收站）、归档 1、暂停 1、标签 1、分类 4+1、回收站 1、备份 1
    expect(pack.counts).toEqual({
      projects: 3,
      archived: 1,
      paused: 1,
      tags: 1,
      categories: 5,
      trash: 1,
      backups: 1,
    })

    /* ---- 任务精简快照 ---- */
    const taskKeys = [
      'id',
      'kind',
      'status',
      'total',
      'done',
      'cancelRequested',
      'summary',
      'error',
      'createdAt',
      'finishedAt',
      'items',
    ].sort()
    const itemKeys = [
      'projectId',
      'name',
      'state',
      'error',
      'outcome',
      'status',
      'reason',
      'verdict',
    ].sort()
    expect(pack.tasks.length).toBe(3)
    for (const task of pack.tasks) {
      expect(Object.keys(task).sort()).toEqual(taskKeys)
      for (const item of task.items) expect(Object.keys(item).sort()).toEqual(itemKeys)
    }
    const httpTask = pack.tasks.find((t) => t.id === httpTaskId)!
    expect(httpTask).toMatchObject({ kind: 'check', status: 'done', total: 1, done: 1, cancelRequested: false })
    expect(httpTask.items[0]).toMatchObject({
      projectId: p4Id,
      name: '任务项目',
      state: 'done',
      outcome: null,
      status: 'not_a_repo',
      error: null,
      reason: null,
      verdict: null,
    })
    const packSlimCheck = pack.tasks.find((t) => t.id === slimCheck.id)!
    expect(packSlimCheck.items[0]).toMatchObject({
      projectId: 91,
      name: 'slim-check',
      state: 'done',
      outcome: null,
      status: 'behind',
      verdict: 'rewritten',
      error: null,
      reason: null,
    })
    const packSlimApply = pack.tasks.find((t) => t.id === slimApply.id)!
    expect(packSlimApply.items[0]).toMatchObject({
      projectId: 92,
      name: 'slim-apply',
      state: 'done',
      outcome: 'failed',
      status: 'error',
      error: '连不上远程',
      reason: null,
      verdict: null,
    })
    expect(packSlimCheck.finishedAt).toBeTypeOf('number')
    // 大块报告/commit 列表/摘要文案不进包
    expect(rawText).not.toContain('COMMIT-SUBJECT-SECRET-IN')
    expect(rawText).not.toContain('COMMIT-SUBJECT-SECRET-OUT')
    expect(rawText).not.toContain('REPORT-SECRET-REASON')
    expect(rawText).not.toContain('REPORT-SECRET-SUMMARY')
    expect(rawText).not.toContain('"incoming"')
    expect(rawText).not.toContain('"outgoing"')
    expect(rawText).not.toContain('"result"')

    /* ---- 备份：只留元信息，不含完整路径 ---- */
    expect(pack.backups).toHaveLength(1)
    expect(Object.keys(pack.backups[0]!).sort()).toEqual(['createdAt', 'label', 'name', 'reason', 'size'])
    expect(pack.backups[0]).toMatchObject({
      name: backupName,
      reason: 'manual',
      label: '手动备份',
    })
    expect(pack.backups[0]!.size).toBeGreaterThan(0)
    /* ---- 命令日志：args/cwd 脱敏 ---- */
    expect(pack.commands.length).toBeGreaterThan(0)
    const diagCmd = pack.commands.find((c) => (c as { label?: string }).label === 'diag-cred') as
      | { args: string[]; cwd: string; code: number; timedOut: boolean; label: string }
      | undefined
    expect(diagCmd).toBeDefined()
    expect(diagCmd!.args).toContain('http://***@example.invalid/x.git')
    expect(JSON.stringify(diagCmd!.args)).not.toContain('user:pass')
    expect(diagCmd!.code).toBe(0)
    expect(JSON.stringify(pack.commands)).not.toContain('user:pass')

    /* ---- 日志 tail ---- */
    expect(pack.logs.appFile).toBe(path.join(path.resolve(logDir), 'app.log'))
    expect(pack.logs.shellFile).toBe(path.join(path.resolve(logDir), 'roost.log'))
    expect(pack.logs.shellTail).toHaveLength(PACK_SHELL_TAIL_LINES)
    expect(pack.logs.shellTail[0]).toBe('shell line 50') // 250 行里只取最后 200 行
    expect(pack.logs.shellTail[198]).toBe('shell 248 https://***@github.com/a/b.git?token=***')
    expect(pack.logs.shellTail[199]).toBe('shell 249 Authorization: ***')
    const rawTail = pack.logs.appTail.find((line) => line.includes('manual.raw'))
    expect(rawTail).toBeDefined()
    expect(rawTail).toContain('url')
    expect(rawTail).toContain('https://***@example.com/y?token=***')
    expect(rawTail).toContain('Authorization: ***')
    expect(pack.logs.appTail.length).toBeLessThanOrEqual(PACK_APP_TAIL_LINES)

    /* ---- activity：最近事件，已脱敏，含 debug 命令与客户端日志 ---- */
    expect(pack.activity.length).toBeGreaterThan(0)
    expect(pack.activity.length).toBeLessThanOrEqual(PACK_ACTIVITY_LIMIT)
    const eventNames = new Set(pack.activity.map((e) => e.event))
    for (const name of [
      'project.created',
      'project.tags_updated',
      'project.batch_updated',
      'project.moved_to_trash',
      'trash.moved',
      'category.created',
      'settings.updated',
      'backup.created',
      'data.exported',
      'task.created',
      'task.finished',
      'task.item_issue',
      'sync.done',
      'client.log',
      'git.command',
    ]) {
      expect(eventNames.has(name), name).toBe(true)
    }
    const gitCmdEvent = pack.activity.find((e) => e.event === 'git.command' && e.label === 'diag-cred')!
    expect(gitCmdEvent.level).toBe('debug')
    expect(JSON.stringify(gitCmdEvent.args)).toContain('http://***@example.invalid/x.git')
    expect(JSON.stringify(gitCmdEvent.args)).not.toContain('user:pass')
    const clientEvent = pack.activity.find((e) => e.event === 'client.log')!
    expect(clientEvent).toMatchObject({ clientLevel: 'error', clientEvent: 'web.error', message: '界面出错' })
    expect(JSON.stringify(clientEvent.detail)).toContain('https://***@example.com/x?token=***')
    expect(String(clientEvent.url)).toBe('http://localhost:36378/projects?token=***')
    // 整包不应出现任何原始凭据/隐私正文
    for (const secret of [
      'user:pass',
      'notesecret',
      'rawsecret',
      'supersecret-shell-token',
      'token=abc',
      'RECORD-SECRET-TEXT',
      'README-SECRET-TEXT',
    ]) {
      expect(rawText, secret).not.toContain(secret)
    }
    // 记录正文/README 不该进任何字段
    expect(JSON.stringify(pack)).not.toContain('这是我的私人记录')

    /* ---- 导出成功后的日志事件 ---- */
    const exportedEvent = recentLogEvents().filter((e) => e.event === 'diagnostics.exported').at(-1)!
    expect(exportedEvent).toMatchObject({
      level: 'info',
      file: path.basename(result.path),
      dir: path.resolve(diagnosticsDir),
      bytes: result.bytes,
      generatedAt: result.generatedAt,
    })
    expect(exportedEvent.noteChars).toBe(note.length)
    expect(JSON.stringify(exportedEvent)).not.toContain('notesecret')
    expect(fs.readFileSync(path.join(logDir, 'app.log'), 'utf8')).toContain('"event":"diagnostics.exported"')
  })
})

/* ====================================================================== 上限与裁剪 */

describe('诊断包的有界性：tail 行数、activity 条数、1.5MB 软上限', () => {
  it('appTail 最多最近 300 行、activity 最多最近 300 条；默认包不标 truncated', async () => {
    const { app, paths } = makeFileApp('diag-caps')
    resetAppLogForTests()
    // 注：buildApp 已 configure 过 app-log；这里重启配置到同一目录会清空环形缓冲，
    // 然后精确灌 320 条事件（> 300），验证 tail 与 activity 都从第 20 条开始。
    configureAppLog({ dir: paths.logDir })
    for (let i = 0; i < 320; i += 1) {
      logEvent('info', 'cap.event', { i })
    }

    const res = await app.inject({ method: 'POST', url: '/api/data/diagnostics', headers: json, payload: {} })
    expect(res.statusCode).toBe(200)
    const pack = readPack(res.json().path)
    expect(pack.note).toBe('')
    expect(pack.truncated).toBeUndefined()
    expect(pack.logs.appTail).toHaveLength(PACK_APP_TAIL_LINES)
    const firstTail = JSON.parse(pack.logs.appTail[0]!) as { i: number; event: string }
    const lastTail = JSON.parse(pack.logs.appTail.at(-1)!) as { i: number; event: string }
    expect(firstTail).toMatchObject({ event: 'cap.event', i: 20 })
    expect(lastTail).toMatchObject({ event: 'cap.event', i: 319 })
    expect(pack.activity).toHaveLength(PACK_ACTIVITY_LIMIT)
    expect(pack.activity[0]).toMatchObject({ event: 'cap.event', i: 20 })
    expect(pack.activity.at(-1)).toMatchObject({ event: 'cap.event', i: 319 })
    // 没有 shell 日志 → shellTail 为空数组（不是报错）
    expect(pack.logs.shellTail).toEqual([])
  })

  it('包超过 1.5MB 时从最旧的 commands/activity/tail 开始裁，标 truncated 且保持可解析', async () => {
    const { app } = makeFileApp('diag-big')
    clearCommandLog()
    // 直接往命令日志里灌 1000 条大命令（~2.5MB）：诊断包必须裁到软上限以内
    const log = recentCommands() as unknown as Record<string, unknown>[]
    for (let i = 0; i < 1000; i += 1) {
      log.push({
        at: new Date().toISOString(),
        label: `fill-${i}`,
        args: ['x'.repeat(2500), `fill-${i}`],
        cwd: 'C:/repo',
        code: 0,
        ms: 1,
        timedOut: false,
      })
    }

    const res = await app.inject({ method: 'POST', url: '/api/data/diagnostics', headers: json, payload: {} })
    expect(res.statusCode, res.body).toBe(200)
    const result = res.json() as { path: string; bytes: number }
    expect(result.bytes).toBeLessThanOrEqual(PACK_SOFT_LIMIT_BYTES)
    expect(result.bytes).toBe(fs.statSync(result.path).size)
    const pack = readPack(result.path)
    expect(pack.truncated).toBe(true)
    expect(pack.commands.length).toBeGreaterThan(0)
    expect(pack.commands.length).toBeLessThan(1000)
    const labels = pack.commands.map((c) => (c as { label: string }).label)
    expect(labels.at(-1)).toBe('fill-999') // 保留的是更新的那批
    expect(labels).not.toContain('fill-0') // 最旧的先被裁
    // 结构完整、JSON 可解析
    expect(pack.format).toBe('roost-diagnostics')
    expect(pack.counts.projects).toBe(0)
    expect(pack.logs.appTail).toEqual([])
  })
})

/* ====================================================================== 目录不可用 / 写入失败 / 参数校验 */

describe('错误与参数校验', () => {
  it('内存库默认没有诊断目录 → 409 diagnostics_unavailable；注入临时目录后可用（logDir=null 时 tail 为空）', async () => {
    const noDir = makeMemoryApp('diag-409')
    const res = await noDir.app.inject({ method: 'POST', url: '/api/data/diagnostics', headers: json, payload: {} })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({
      code: 'diagnostics_unavailable',
      message: '当前没有可用的诊断目录',
    })

    // 注入诊断目录 + exportsDir（内存库本身仍没有 logDir/backupsDir）
    const diagDir = tempDir('diag-memory')
    const mem = makeMemoryApp('diag-memory-app', { diagnosticsDir: diagDir })
    const created = await mem.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: '内存库项目', path: tempDir('diag-memory-repo'), remoteUrl: 'https://example.invalid/x.git' },
    })
    expect(created.statusCode).toBe(201)

    const ok = await mem.app.inject({
      method: 'POST',
      url: '/api/data/diagnostics',
      headers: json,
      payload: { note: '内存库也能导' },
    })
    expect(ok.statusCode, ok.body).toBe(200)
    const pack = readPack(ok.json().path)
    expect(pack.paths).toMatchObject({
      dbFile: ':memory:',
      dataDir: null,
      logDir: null,
      backupsDir: null,
      diagnosticsDir: path.resolve(diagDir),
      exportsDir: mem.paths.exportsDir,
    })
    expect(pack.note).toBe('内存库也能导')
    expect(pack.logs).toEqual({ appFile: null, shellFile: null, appTail: [], shellTail: [] })
    expect(pack.counts.projects).toBe(1)
    // 内存环形缓冲照常供 activity（logDir 为 null 也能看到事件）
    expect(pack.activity.some((e) => e.event === 'project.created')).toBe(true)
  })

  it('note 校验：>1000 字 / 非字符串 → 422；缺省/空 body → note 为空串', async () => {
    const { app } = makeFileApp('diag-note')
    const tooLong = await app.inject({
      method: 'POST',
      url: '/api/data/diagnostics',
      headers: json,
      payload: { note: 'x'.repeat(1001) },
    })
    expect(tooLong.statusCode).toBe(422)
    expect(tooLong.json().code).toBe('validation_failed')

    const wrongType = await app.inject({
      method: 'POST',
      url: '/api/data/diagnostics',
      headers: json,
      payload: { note: 123 },
    })
    expect(wrongType.statusCode).toBe(422)

    const emptyBody = await app.inject({ method: 'POST', url: '/api/data/diagnostics' })
    expect(emptyBody.statusCode).toBe(200)
    expect(readPack(emptyBody.json().path).note).toBe('')

    const maxNote = 'n'.repeat(1000)
    const maxRes = await app.inject({
      method: 'POST',
      url: '/api/data/diagnostics',
      headers: json,
      payload: { note: maxNote },
    })
    expect(maxRes.statusCode).toBe(200)
    expect(readPack(maxRes.json().path).note).toBe(maxNote)
  })

  it('诊断目录不可写（指向一个文件）→ 500 diagnostics_failed，消息明确，且 http.error 可查', async () => {
    const base = tempDir('diag-fail')
    const notADir = path.join(base, 'not-a-dir')
    fs.writeFileSync(notADir, 'i am a file', 'utf8')
    const { app, paths } = makeFileApp('diag-fail-app', { diagnosticsDir: notADir })

    const res = await app.inject({
      method: 'POST',
      url: '/api/data/diagnostics',
      headers: json,
      payload: { note: '写不进去' },
    })
    expect(res.statusCode).toBe(500)
    const body = res.json()
    expect(body.code).toBe('diagnostics_failed')
    expect(String(body.message)).toContain('导出诊断包失败')
    expect(String(body.message)).toContain('无法创建诊断目录')

    // 500 一定能在日志里查到（带 code 与真实原因）
    const event = recentLogEvents()
      .filter((e) => e.event === 'http.error' && e.url === '/api/data/diagnostics')
      .at(-1)!
    expect(event).toMatchObject({
      level: 'error',
      status: 500,
      code: 'diagnostics_failed',
    })
    expect(String(event.message)).toContain('无法创建诊断目录')
    expect(fs.readFileSync(path.join(paths.logDir!, 'app.log'), 'utf8')).toContain('diagnostics_failed')
  })
})

/* ====================================================================== 保留与命名 */

describe('保留最近 10 份、同秒不覆盖、无关文件不动', () => {
  it('已有 11 份旧包时再导一份：只留最近 10 份，最旧两份被删，无关文件保留', async () => {
    const { app, paths } = makeFileApp('diag-retention')
    const dir = paths.diagnosticsDir!
    fs.mkdirSync(dir, { recursive: true })
    const oldFiles: string[] = []
    const t0 = Date.now() - 500_000
    for (let i = 1; i <= 11; i += 1) {
      const name = `roost-diag-20260101-${String(i).padStart(6, '0')}.json`
      const file = path.join(dir, name)
      fs.writeFileSync(file, JSON.stringify({ old: i }), 'utf8')
      fs.utimesSync(file, new Date(t0 + i * 1000), new Date(t0 + i * 1000))
      oldFiles.push(name)
    }
    const unrelated = path.join(dir, 'keep-me.json')
    fs.writeFileSync(unrelated, 'do not touch', 'utf8')
    fs.writeFileSync(path.join(dir, 'roost-diag-not-a-date.json'), 'ignored', 'utf8')

    const res = await app.inject({ method: 'POST', url: '/api/data/diagnostics', headers: json, payload: {} })
    expect(res.statusCode).toBe(200)
    const newName = path.basename(res.json().path as string)

    const diagFiles = fs
      .readdirSync(dir)
      .filter((n) => /^roost-diag-\d{8}-\d{6}(?:-\d+)?\.json$/.test(n))
    expect(diagFiles).toHaveLength(DIAGNOSTICS_KEEP)
    expect(diagFiles).toContain(newName)
    // 最旧两份（i=1、i=2）被裁掉；i=3..11 还在
    expect(fs.existsSync(path.join(dir, oldFiles[0]!))).toBe(false)
    expect(fs.existsSync(path.join(dir, oldFiles[1]!))).toBe(false)
    for (const name of oldFiles.slice(2)) expect(fs.existsSync(path.join(dir, name))).toBe(true)
    // 无关文件一个不动
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('do not touch')
    expect(fs.existsSync(path.join(dir, 'roost-diag-not-a-date.json'))).toBe(true)
  })

  it('同一秒内连导两份不覆盖：依次得到 base 与 -2（库层固定 now 验证）', async () => {
    const ctx = makeFileApp('diag-same-second')
    const now = new Date('2026-12-19T08:09:10')
    const first = writeDirect(ctx, now, 'first')
    const second = writeDirect(ctx, now, 'second')
    const expectedBase = `roost-diag-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}.json`
    expect(path.basename(first.path)).toBe(expectedBase)
    expect(path.basename(second.path)).toBe(expectedBase.replace(/\.json$/, '-2.json'))
    expect(first.generatedAt).toBe(now.toISOString())
    expect(readPack(first.path).note).toBe('first')
    expect(readPack(second.path).note).toBe('second')

    // pruneDiagnostics 单独可用：keep=1 只留最新（mtime 新的 second）
    const removed = pruneDiagnostics(path.dirname(first.path), 1)
    expect(removed).toBe(1)
    expect(fs.existsSync(second.path)).toBe(true)
    expect(fs.existsSync(first.path)).toBe(false)
  })

  it('writeDiagnosticsPack 无目录时抛 DiagnosticsError（路由层的兜底）', () => {
    const db = openDatabase(':memory:')
    try {
      expect(() =>
        writeDiagnosticsPack(db, {
          paths: {
            dbFile: ':memory:',
            logDir: null,
            backupsDir: null,
            exportsDir: null,
            diagnosticsDir: null,
          },
        }),
      ).toThrowError(/当前没有可用的诊断目录/)
    } finally {
      db.close()
    }
  })
})
