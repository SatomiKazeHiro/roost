import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import {
  ACTIVITY_IDLE_TIMEOUT_MS,
  cancelActivities,
  listActivities,
  registerActivity,
  resetActivitiesForTests,
  startActivity,
  waitForIdle,
  type ActivityKind,
} from '../src/lib/activity.ts'
import {
  cancelAutoFetch,
  isAutoFetchRunning,
  resetAutoFetchForTests,
  runAutoFetch,
  stopAutoFetch,
} from '../src/lib/auto-fetch.ts'
import { bindSettings } from '../src/lib/git.ts'
import { createLifecycle, SHUTDOWN_IDLE_TIMEOUT_MS, type ShutdownDeps } from '../src/lib/lifecycle.ts'
import {
  cancelAllTasks,
  createTask,
  finish,
  markDone,
  markFailed,
  markRunning,
  requestCancel,
  taskSnapshot,
} from '../src/lib/tasks.ts'
import { recordRewriteAlert } from '../src/repos/repo-state.ts'

/**
 * 第 2 批 2A 服务端：任务中心 / 取消 / 统一活动视图 / 优雅关停。
 *
 * 这些能力全是「用户关窗时会发生什么」的基础：
 * - 任务中心要能列出最近的任务并取消，取消不能把正在写工作区的 pull 半路掐死；
 * - 关窗确认要能一次问清「现在有几个动作在跑」（check/apply + auto-fetch + scan + confirm）；
 * - 关停要先取消、等正在跑的收尾（有上限）、再关 HTTP 与数据库。
 *
 * **不依赖真实外网**：所有「慢」都用本机一个「接受连接但永不回应」的 HTTP 服务制造，
 * git 的 fetch/pull 会连上它、卡到我们设置的 gitTimeoutMs 才被 runner 杀掉。
 * 这样「取消时正在进行的那一个」是确定的，测试不靠运气也不靠 GitHub。
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const GIT = [
  '-c',
  'user.email=dev@git-nest.test',
  '-c',
  'user.name=test',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'init.defaultBranch=main',
]
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' })

const json = { 'content-type': 'application/json' }
/** 慢速远端的连接会挂到这么久才被 runner 杀掉（设置下限是 1000，留一点余量） */
const SLOW_TIMEOUT_MS = 1_500
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface ApiTaskItem {
  projectId: number
  name: string
  state: string
  result?: { status?: string; outcome?: string; error?: { kind?: string } | null } | null
  error?: string
}

interface ApiTask {
  id: string
  kind: 'check' | 'apply'
  status: string
  total: number
  done: number
  cancelRequested: boolean
  items: ApiTaskItem[]
  summary?: Record<string, number>
  error?: string
  createdAt: number
  finishedAt?: number
}

interface ApiActivity {
  id: string
  kind: ActivityKind
  label: string
  startedAt: number
  total?: number
  done?: number
}

interface ActivityBody {
  active: ApiActivity[]
  count: number
}

let db: DB
let app: ReturnType<typeof buildApp>['app']
let root: string
let baseUrl: string
/** 接受连接但永不回应的本机服务：让 git fetch / pull 稳定地挂到超时 */
let slowServer: http.Server
const openSockets = new Set<import('node:net').Socket>()
/** 清单里的三个慢仓库（所有「会联网」的用例共用，避免每次都真建仓库） */
const slowIds: number[] = []
/** 给扫描用例用的一组 `git init` 空仓库（只被扫，不进清单） */
let scanArea: string
let scanRepoCount = 0

/** 主 app 注入的关停钩子：默认只记录参数；个别用例把它挂住验证「响应先回」 */
const shutdownCalls: { cancelTasks: boolean }[] = []
let shutdownGate: Promise<void> | null = null

function urlOf(instance: ReturnType<typeof buildApp>['app']): string {
  const address = instance.server.address()
  if (address === null || typeof address === 'string') throw new Error('拿不到端口')
  return `http://127.0.0.1:${address.port}`
}

function makeSlowRepo(name: string, remote: string): string {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  fs.writeFileSync(path.join(dir, 'f.txt'), `${name}\n`)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', '初始提交')
  git(dir, 'remote', 'add', 'origin', remote)
  // 配好上游：check 才会去 fetch；pull 才会真去连远程（否则会直接报「没有上游」）
  git(dir, 'config', 'branch.main.remote', 'origin')
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main')
  return dir
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-nest-taskcenter-')))

  slowServer = http.createServer((_req, res) => {
    // 故意不回应：连接一直挂着，直到 git 被我们自己的超时杀掉
    res.on('error', () => {})
  })
  slowServer.on('connection', (socket) => {
    openSockets.add(socket)
    socket.on('close', () => openSockets.delete(socket))
  })
  await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve))
  const address = slowServer.address()
  if (address === null || typeof address === 'string') throw new Error('拿不到慢速服务端口')
  const slowRemote = `http://127.0.0.1:${address.port}/never.git`

  // 扫描用例的「一堆仓库」：只 init 不提交，扫描时每个仓库仍要起 git 进程（remote / log）
  scanArea = path.join(root, 'scan-area')
  fs.mkdirSync(scanArea, { recursive: true })
  scanRepoCount = 16
  for (let i = 0; i < scanRepoCount; i++) {
    const dir = path.join(scanArea, `repo-${String(i).padStart(2, '0')}`)
    fs.mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-b', 'main')
  }

  db = openDatabase(':memory:')
  app = buildApp({
    db,
    logger: false,
    onShutdown: (opts) => {
      shutdownCalls.push(opts)
      return shutdownGate ?? undefined
    },
  }).app
  await app.listen({ port: 0, host: '127.0.0.1' })
  baseUrl = urlOf(app)

  // 全文件统一：并发 1、慢超时。个别用例会临时改并发，用完恢复。
  const settings = await app.inject({
    method: 'PATCH',
    url: '/api/settings',
    headers: json,
    payload: { concurrency: 1, gitTimeoutMs: SLOW_TIMEOUT_MS },
  })
  expect(settings.statusCode).toBe(200)

  for (let i = 0; i < 3; i++) {
    const dir = makeSlowRepo(`slow-${i}`, slowRemote)
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: json,
      payload: { name: `慢仓库-${i}`, path: dir, category: 'tools' },
    })
    expect(res.statusCode).toBe(201)
    slowIds.push(res.json().project.id as number)
  }
})

afterAll(async () => {
  stopAutoFetch()
  resetAutoFetchForTests()
  resetActivitiesForTests()
  await app.close()
  db.close()
  slowServer.closeAllConnections()
  await new Promise<void>((resolve) => slowServer.close(() => resolve()))
  for (const socket of openSockets) socket.destroy()
  // Windows 上文件句柄偶尔还开着，清理失败不该让整轮挂掉
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    // 忽略
  }
})

async function setSettings(patch: { concurrency?: number; gitTimeoutMs?: number }) {
  const res = await app.inject({ method: 'PATCH', url: '/api/settings', headers: json, payload: patch })
  expect(res.statusCode).toBe(200)
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(intervalMs)
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`)
}

async function getActivity(): Promise<ActivityBody> {
  const res = await app.inject({ method: 'GET', url: '/api/activity' })
  expect(res.statusCode).toBe(200)
  return res.json() as ActivityBody
}

async function getTaskViaApi(id: string): Promise<ApiTask> {
  const res = await app.inject({ method: 'GET', url: `/api/updates/${id}` })
  expect(res.statusCode).toBe(200)
  return res.json() as ApiTask
}

async function waitForTask(id: string, timeoutMs = 25_000): Promise<ApiTask> {
  let last: ApiTask | null = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    last = await getTaskViaApi(id)
    if (last.status !== 'running') return last
    await sleep(30)
  }
  throw new Error(`任务 ${id} 在 ${timeoutMs}ms 内没结束（最后状态：${last?.status}）`)
}

async function startCheck(ids: number[]): Promise<ApiTask> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/updates/check',
    headers: json,
    payload: { ids },
  })
  expect(res.statusCode).toBe(202)
  return res.json() as ApiTask
}

async function startApply(ids: number[]): Promise<ApiTask> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/updates/apply',
    headers: json,
    payload: { ids },
  })
  expect(res.statusCode).toBe(202)
  return res.json() as ApiTask
}

async function cancelViaApi(taskId: string): Promise<ApiTask> {
  const res = await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/cancel` })
  expect(res.statusCode).toBe(200)
  return (res.json() as { task: ApiTask }).task
}

function parseSse(body: string): { type: string; [key: string]: unknown }[] {
  return body
    .split('\n\n')
    .filter((chunk) => chunk.startsWith('data: '))
    .map((chunk) => JSON.parse(chunk.slice('data: '.length)) as { type: string })
}

describe('任务中心 API', () => {
  it('GET /api/tasks 新→旧、最多 20 条，包含运行中的任务', async () => {
    // 这个文件刚开始跑：还没有任务
    const empty = await app.inject({ method: 'GET', url: '/api/tasks' })
    expect(empty.statusCode).toBe(200)
    expect(empty.json()).toEqual({ tasks: [] })

    const finishedIds: string[] = []
    for (let i = 0; i < 20; i++) {
      const task = createTask('apply', [{ id: 1000 + i, name: `旧任务-${i}` }])
      markDone(task, 1000 + i, { outcome: 'updated' })
      finish(task, { updated: 1, upToDate: 0, skipped: 0, failed: 0, commits: 1 })
      finishedIds.push(task.id)
    }
    const running = createTask('check', [{ id: 2000, name: '运行中的' }])
    markRunning(running, 2000)

    const res = await app.inject({ method: 'GET', url: '/api/tasks' })
    expect(res.statusCode).toBe(200)
    const tasks = res.json().tasks as ApiTask[]
    expect(tasks).toHaveLength(20)
    // 新→旧：运行中那条最新，排第一；同一毫秒建的任务按登记顺序倒排兜底
    expect(tasks[0]!.id).toBe(running.id)
    expect(tasks[0]!).toMatchObject({
      kind: 'check',
      status: 'running',
      cancelRequested: false,
      total: 1,
      done: 0,
      items: [{ projectId: 2000, name: '运行中的', state: 'running' }],
    })
    // 最早的 finishedIds[0] 被挤出上限；最新完成的那条还在
    expect(tasks.some((t) => t.id === finishedIds[0])).toBe(false)
    expect(tasks.some((t) => t.id === finishedIds[19])).toBe(true)
    for (let i = 1; i < tasks.length; i++) {
      expect(tasks[i - 1]!.createdAt).toBeGreaterThanOrEqual(tasks[i]!.createdAt)
    }

    // 收尾这条运行中的任务，别把活动留给后面的用例
    markDone(running, 2000, { status: 'up_to_date' })
    finish(running, { behind: 0, upToDate: 1, ahead: 0, diverged: 0, skipped: 0, failed: 0 })
    expect((await getTaskViaApi(running.id)).status).toBe('done')
  })

  it('取消运行中的检查：排队项立即 cancelled，进行中的算完，任务以 cancelled 收尾（SSE 也带 cancelled）', async () => {
    await setSettings({ concurrency: 1, gitTimeoutMs: SLOW_TIMEOUT_MS })
    const started = await startCheck(slowIds)
    expect(started.cancelRequested).toBe(false)

    // 等第一个仓库真的开始跑（其余两个还排着）
    await waitUntil(async () => (await getTaskViaApi(started.id)).items[0]?.state === 'running')

    // 先挂上 SSE，再取消：要能看到 item(cancelled) 与 finished.cancelled
    const sseRes = await fetch(`${baseUrl}/api/updates/${started.id}/events`)
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const sseBodyPromise = sseRes.text()

    const cancelled = await cancelViaApi(started.id)
    expect(cancelled.cancelRequested).toBe(true)
    expect(cancelled.status).toBe('running')
    // 排队中的两个立刻作废并推进度；正在跑的那个保持 running
    expect(cancelled.items.map((i) => i.state)).toEqual(['running', 'cancelled', 'cancelled'])
    expect(cancelled.done).toBe(2)

    const final = await waitForTask(started.id)
    expect(final.status).toBe('cancelled')
    expect(final.cancelRequested).toBe(true)
    expect(final.done).toBe(3)
    expect(final.items.map((i) => i.state)).toEqual(['done', 'cancelled', 'cancelled'])
    // 已开始的仓库照常得出结果并落库（这里是连不上慢速远端 → 失败），取消不抹掉它
    expect(final.items[0]!.result?.status).toBe('error')
    expect(final.summary).toMatchObject({ cancelled: 2, failed: 1 })
    // 汇总各桶之和仍是任务项总数（取消项不被重复计入其它桶）
    const sum = Object.values(final.summary ?? {}).reduce((a, b) => a + b, 0)
    expect(sum).toBe(3)

    // SSE：取消项有 item 事件、finished 带 cancelled:true 且先于 closed
    const events = parseSse(await sseBodyPromise)
    expect(events.some((e) => e.type === 'item' && (e.item as { state?: string })?.state === 'cancelled')).toBe(true)
    const finishedEvent = events.find((e) => e.type === 'finished') as
      | { cancelled?: boolean; summary?: Record<string, number> }
      | undefined
    expect(finishedEvent?.cancelled).toBe(true)
    expect(finishedEvent?.summary?.cancelled).toBe(2)
    expect(events[events.length - 1]!.type).toBe('closed')

    // 任务中心列表里也是这个终态
    const list = (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks as ApiTask[]
    expect(list.find((t) => t.id === started.id)).toMatchObject({
      status: 'cancelled',
      cancelRequested: true,
      summary: { cancelled: 2 },
    })
  })

  it('取消更新：当前仓库跑完后停止，剩余项 cancelled', async () => {
    await setSettings({ concurrency: 1, gitTimeoutMs: SLOW_TIMEOUT_MS })
    const started = await startApply(slowIds)

    await waitUntil(async () => (await getTaskViaApi(started.id)).items[0]?.state === 'running')

    const cancelled = await cancelViaApi(started.id)
    expect(cancelled.cancelRequested).toBe(true)
    expect(cancelled.items.map((i) => i.state)).toEqual(['running', 'cancelled', 'cancelled'])
    expect(cancelled.done).toBe(2)

    const final = await waitForTask(started.id)
    expect(final.status).toBe('cancelled')
    expect(final.items.map((i) => i.state)).toEqual(['done', 'cancelled', 'cancelled'])
    // 当前仓库完整跑完（pull 已经动过工作区，不能半路丢下）：远端连不上 → failed
    expect(final.items[0]!.result?.outcome).toBe('failed')
    expect(final.summary).toMatchObject({
      updated: 0,
      upToDate: 0,
      skipped: 0,
      failed: 1,
      commits: 0,
      cancelled: 2,
    })
  })

  it('取消不存在的任务 → 404；取消已结束任务 → 200 且原样返回、不置 cancelRequested', async () => {
    const missing = await app.inject({ method: 'POST', url: '/api/tasks/no-such-task/cancel' })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toMatchObject({ code: 'not_found' })

    const task = createTask('apply', [{ id: 3000, name: '已经完成' }])
    markDone(task, 3000, { outcome: 'already_up_to_date' })
    finish(task, { updated: 0, upToDate: 1, skipped: 0, failed: 0, commits: 0 })

    const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/cancel` })
    expect(res.statusCode).toBe(200)
    expect(res.json().task).toMatchObject({
      id: task.id,
      status: 'done',
      cancelRequested: false,
    })
  })
})

describe('统一活动视图 GET /api/activity', () => {
  it('包含运行中的任务、自动检查与扫描；全部结束后清空', async () => {
    // 三个仓库都跑起来（并发 3），检查会持续到慢超时；扫描是独立读队列，能同时进行
    await setSettings({ concurrency: 3, gitTimeoutMs: SLOW_TIMEOUT_MS })
    await waitUntil(async () => (await getActivity()).count === 0)

    const check = await startCheck(slowIds)
    await waitUntil(async () => (await getTaskViaApi(check.id)).items.every((i) => i.state === 'running'))

    // 自动检查（整轮）与检查任务并行；慢远端保证它不会瞬间结束
    const autoPending = app.inject({ method: 'POST', url: '/api/auto-fetch' })
    await waitUntil(async () => (await getActivity()).active.some((a) => a.kind === 'auto-fetch'))

    // 扫描 16 个真仓库目录：期间活动里必须出现 scan
    const scanPending = app.inject({
      method: 'POST',
      url: '/api/scan',
      headers: json,
      payload: { dir: scanArea },
    })

    let snapshot: ActivityBody | null = null
    await waitUntil(async () => {
      snapshot = await getActivity()
      return ['check', 'auto-fetch', 'scan'].every((kind) =>
        snapshot!.active.some((a) => a.kind === kind),
      )
    })

    const during = snapshot!
    // 运行中的 check/apply：id 与任务一致，标签用契约里的名字，带 total/done
    const checkActivity = during.active.find((a) => a.kind === 'check')!
    expect(checkActivity.id).toBe(check.id)
    expect(checkActivity.label).toBe('检查更新')
    expect(checkActivity.total).toBe(3)
    expect(checkActivity.done).toBe(0)
    // auto-fetch：一条，带总数
    const autoActivity = during.active.find((a) => a.kind === 'auto-fetch')!
    expect(autoActivity.label).toBe('自动检查')
    expect(autoActivity.total).toBe(3)
    // scan：一条
    const scanActivity = during.active.find((a) => a.kind === 'scan')!
    expect(scanActivity.label).toBe('扫描目录')
    expect(typeof scanActivity.startedAt).toBe('number')
    // count 与 active 长度一致
    expect(during.count).toBe(during.active.length)

    const scanRes = await scanPending
    expect(scanRes.statusCode).toBe(200)
    expect(scanRes.json().found).toHaveLength(scanRepoCount)

    // 等检查与自动检查都自然结束（各 ~1.5s 的慢超时）
    const [finalCheck, autoRes] = await Promise.all([waitForTask(check.id), autoPending])
    expect(finalCheck.status).toBe('done')
    expect(autoRes.statusCode).toBe(200)

    // 全部结束后活动归零
    await waitUntil(async () => (await getActivity()).count === 0)
    expect(await getActivity()).toEqual({ active: [], count: 0 })

    // 恢复默认并发，避免影响后续用例
    await setSettings({ concurrency: 1 })
  })

  it('确认改写执行期间注册 confirm 活动，结束后注销', async () => {
    await setSettings({ concurrency: 1, gitTimeoutMs: SLOW_TIMEOUT_MS })
    await waitUntil(async () => (await getActivity()).count === 0)

    // 造一条待确认告警：confirm-rewrite 才会真的去联网重新检查（活动也才有内容）
    const projectId = slowIds[0]!
    recordRewriteAlert(db, projectId, {
      remote: 'origin',
      upstreamRef: 'refs/heads/main',
      baselineSha: '0'.repeat(40),
      observedSha: '1'.repeat(40),
      verdict: 'rewritten',
    })
    try {
      const pending = app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/confirm-rewrite`,
      })
      await waitUntil(async () => (await getActivity()).active.some((a) => a.kind === 'confirm'))
      const during = await getActivity()
      expect(during.active.find((a) => a.kind === 'confirm')!).toMatchObject({
        kind: 'confirm',
        label: '确认改写',
      })
      expect(during.count).toBe(during.active.length)

      const res = await pending
      expect(res.statusCode).toBe(200)
      // 慢远端连不上：告警保留，确认失败
      expect(res.json().acknowledged).toBe(false)

      // 结束后注销，不留在活动里
      await waitUntil(async () => !(await getActivity()).active.some((a) => a.kind === 'confirm'))
    } finally {
      // 清掉造出来的告警，别让后续 apply 被更新闸拦住
      db.prepare('DELETE FROM rewrite_alerts WHERE project_id = ?').run(projectId)
    }
  })
})

describe('自动检查取消', () => {
  it('cancelAutoFetch 只拦排队仓库，下一轮取消标记自动重置', async () => {
    await setSettings({ concurrency: 1, gitTimeoutMs: SLOW_TIMEOUT_MS })
    await waitUntil(async () => (await getActivity()).count === 0)

    // 没在跑时取消返回 false，也不会留下「下一轮一开始就被取消」的粘性标记
    expect(isAutoFetchRunning()).toBe(false)
    expect(cancelAutoFetch()).toBe(false)

    /*
      第一轮：起跑后立刻取消。并发 1，所以恰好只有「已经发出去的那一个」会跑完，
      排队中的两个不再启动。`projects` 仍是 3（这一轮的候选数），实际尝试 1 个。
    */
    const first = runAutoFetch(db)
    expect(isAutoFetchRunning()).toBe(true)
    expect(cancelAutoFetch()).toBe(true)
    // 活动里能看到 auto-fetch：取消不立即注销，等进行中的那个跑完才收尾
    expect((await getActivity()).active.some((a) => a.kind === 'auto-fetch')).toBe(true)

    const firstSummary = await first
    expect(firstSummary.projects).toBe(3)
    expect(firstSummary.checked + firstSummary.failed).toBe(1)
    expect(isAutoFetchRunning()).toBe(false)

    /*
      第二轮：不取消，把并发调到 3 → 三个仓库都真的尝试。
      如果上一轮的取消标记没有「每轮开始重置」，这里会立刻停手（尝试数 0）。
    */
    await setSettings({ concurrency: 3 })
    const secondSummary = await runAutoFetch(db)
    expect(secondSummary.projects).toBe(3)
    expect(secondSummary.checked + secondSummary.failed).toBe(3)
    expect(isAutoFetchRunning()).toBe(false)

    await waitUntil(async () => (await getActivity()).count === 0)
    await setSettings({ concurrency: 1 })
  })
})

describe('POST /api/shutdown', () => {
  beforeEach(() => {
    shutdownCalls.length = 0
    shutdownGate = null
  })

  it('默认 cancelTasks=true：立即 202 {ok:true} 并异步触发注入的 onShutdown', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/shutdown' })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ ok: true })
    await waitUntil(() => shutdownCalls.length === 1)
    expect(shutdownCalls).toEqual([{ cancelTasks: true }])
  })

  it('显式 cancelTasks=false 原样传给 onShutdown', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/shutdown',
      headers: json,
      payload: { cancelTasks: false },
    })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ ok: true })
    await waitUntil(() => shutdownCalls.length === 1)
    expect(shutdownCalls).toEqual([{ cancelTasks: false }])
  })

  it('响应先回：onShutdown 还没结束时请求已经返回 202', async () => {
    let release!: () => void
    shutdownGate = new Promise<void>((resolve) => {
      release = resolve
    })
    // 如果路由在处理器里 await onShutdown，这个 race 会超时失败
    const res = await Promise.race([
      app.inject({
        method: 'POST',
        url: '/api/shutdown',
        headers: json,
        payload: { cancelTasks: true },
      }),
      sleep(1_000).then(() => {
        throw new Error('shutdown 请求被 onShutdown 挂住了：不能在请求处理里 await 关停钩子')
      }),
    ])
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ ok: true })
    // 钩子已经异步启动，但还没结束（gate 未放行）
    await waitUntil(() => shutdownCalls.length === 1)
    expect(shutdownCalls).toEqual([{ cancelTasks: true }])
    release()
    await shutdownGate
  })

  it('不传 onShutdown 时只响应 202，不执行任何动作', async () => {
    const ownDb = openDatabase(':memory:')
    const own = buildApp({ db: ownDb, logger: false }).app
    try {
      const res = await own.inject({
        method: 'POST',
        url: '/api/shutdown',
        headers: json,
        payload: { cancelTasks: true },
      })
      expect(res.statusCode).toBe(202)
      expect(res.json()).toEqual({ ok: true })
      // 给 setImmediate 一个机会：没有钩子，什么都不该发生（库还开着、进程没退）
      await sleep(50)
      expect(ownDb.prepare('SELECT 1').get()).toBeTruthy()
    } finally {
      await own.close()
      ownDb.close()
      /*
        buildApp 会把 lib/git.ts 的全局设置绑定换到新库（见 sse.test.ts 同一处说明）；
        这里换回主库，否则后面走 git 的用例会去读已关闭的库 → 500。
      */
      bindSettings(db)
    }
  })

  it('跨站 Origin 的 shutdown 被写入闸拦住，不会触发 onShutdown', async () => {
    // 这个接口等于「把服务停掉」：和别的写接口一样，必须只允许本机白名单来源
    const res = await app.inject({
      method: 'POST',
      url: '/api/shutdown',
      headers: { ...json, origin: 'http://evil.example' },
      payload: { cancelTasks: true },
    })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('cross_origin_blocked')
    await sleep(50)
    expect(shutdownCalls).toEqual([])
  })
})

describe('lifecycle 关停编排', () => {
  interface Seen {
    events: string[]
    cancelKinds: (readonly ActivityKind[] | undefined)[]
    idleTimeouts: number[]
    exitCodes: number[]
    logs: string[]
  }

  function makeDeps(
    overrides: Partial<ShutdownDeps> | ((seen: Seen) => Partial<ShutdownDeps>) = {},
  ): { deps: ShutdownDeps; seen: Seen } {
    const seen: Seen = { events: [], cancelKinds: [], idleTimeouts: [], exitCodes: [], logs: [] }
    const base: ShutdownDeps = {
      stopAutoFetch: () => seen.events.push('stopAutoFetch'),
      cancelAllTasks: () => seen.events.push('cancelAllTasks'),
      cancelAutoFetch: () => {
        seen.events.push('cancelAutoFetch')
        return true
      },
      cancelActivities: (kinds) => {
        seen.events.push('cancelActivities')
        seen.cancelKinds.push(kinds)
        return 2
      },
      waitForIdle: async (timeoutMs) => {
        seen.events.push('waitForIdle')
        seen.idleTimeouts.push(timeoutMs)
        return true
      },
      closeApp: async () => {
        seen.events.push('closeApp')
      },
      closeDb: () => seen.events.push('closeDb'),
      exit: (code) => {
        seen.events.push('exit')
        seen.exitCodes.push(code)
      },
      log: (message) => seen.logs.push(message),
    }
    const patch = typeof overrides === 'function' ? overrides(seen) : overrides
    return { deps: { ...base, ...patch }, seen }
  }

  it('取消任务路径：按顺序停定时器 → 取消 → 等归零 → 关库 → 关 HTTP → 退出', async () => {
    const { deps, seen } = makeDeps()
    const lifecycle = createLifecycle(deps)
    expect(lifecycle.isShuttingDown()).toBe(false)

    await lifecycle.shutdown({ cancelTasks: true, reason: 'POST /api/shutdown' })

    /*
      **关库必须在关 HTTP 之前**：CloseGuard 看到 /api/health 失败后只垫 200ms 就关窗，
      Rust 随即强杀 sidecar；而 forceCloseConnections 让 app.close() 一开始就断开
      HTTP（health 立刻失败）。先关库才能保证 WAL 收尾一定发生在强杀之前。
    */
    expect(seen.events).toEqual([
      'stopAutoFetch',
      'cancelAllTasks',
      'cancelAutoFetch',
      'cancelActivities',
      'waitForIdle',
      'closeDb',
      'closeApp',
      'exit',
    ])
    expect(seen.cancelKinds).toEqual([['scan', 'confirm']])
    // 不传 idleTimeoutMs 时用模块默认上限
    expect(seen.idleTimeouts).toEqual([SHUTDOWN_IDLE_TIMEOUT_MS])
    expect(seen.exitCodes).toEqual([0])
    expect(lifecycle.isShuttingDown()).toBe(true)
  })

  it('cancelTasks=false：只停定时器并优雅停服，不碰正在跑的任务', async () => {
    const { deps, seen } = makeDeps()
    const lifecycle = createLifecycle(deps)
    await lifecycle.shutdown({ cancelTasks: false, reason: 'POST /api/shutdown' })
    expect(seen.events).toEqual(['stopAutoFetch', 'waitForIdle', 'closeDb', 'closeApp', 'exit'])
    expect(seen.cancelKinds).toEqual([])
    expect(seen.exitCodes).toEqual([0])
  })

  it('幂等：重复触发返回同一个 Promise，动作只执行一次', async () => {
    const { deps, seen } = makeDeps({ idleTimeoutMs: 4321 })
    const lifecycle = createLifecycle(deps)
    const first = lifecycle.shutdown({ cancelTasks: true, reason: 'POST /api/shutdown' })
    const second = lifecycle.shutdown({ cancelTasks: true, reason: 'SIGINT' })
    expect(second).toBe(first)
    await first
    await second
    expect(seen.events.filter((e) => e === 'stopAutoFetch')).toHaveLength(1)
    expect(seen.events.filter((e) => e === 'cancelAllTasks')).toHaveLength(1)
    expect(seen.events.filter((e) => e === 'cancelActivities')).toHaveLength(1)
    expect(seen.events.filter((e) => e === 'waitForIdle')).toHaveLength(1)
    expect(seen.events.filter((e) => e === 'closeApp')).toHaveLength(1)
    expect(seen.events.filter((e) => e === 'closeDb')).toHaveLength(1)
    expect(seen.events.filter((e) => e === 'exit')).toHaveLength(1)
    expect(seen.idleTimeouts).toEqual([4321])
  })

  it('等待归零超时也继续关，不把用户卡在关不掉的窗口里', async () => {
    const { deps, seen } = makeDeps((seen) => ({
      idleTimeoutMs: 100,
      waitForIdle: async (timeoutMs) => {
        seen.events.push('waitForIdle')
        seen.idleTimeouts.push(timeoutMs)
        return false
      },
    }))
    const lifecycle = createLifecycle(deps)
    await lifecycle.shutdown({ cancelTasks: true, reason: 'SIGTERM' })
    expect(seen.events).toEqual([
      'stopAutoFetch',
      'cancelAllTasks',
      'cancelAutoFetch',
      'cancelActivities',
      'waitForIdle',
      'closeDb',
      'closeApp',
      'exit',
    ])
    expect(seen.idleTimeouts).toEqual([100])
    expect(seen.logs.some((m) => m.includes('没有归零'))).toBe(true)
  })

  it('关闭 HTTP 出错仍继续退出（库已经先关好）', async () => {
    const { deps, seen } = makeDeps((seen) => ({
      closeApp: async () => {
        seen.events.push('closeApp')
        throw new Error('close 失败')
      },
    }))
    const lifecycle = createLifecycle(deps)
    await lifecycle.shutdown({ cancelTasks: true, reason: 'SIGTERM' })
    expect(seen.events).toContain('closeDb')
    expect(seen.events).toContain('exit')
    expect(seen.exitCodes).toEqual([0])
    expect(seen.logs.some((m) => m.includes('关闭 HTTP 服务出错'))).toBe(true)
  })

  it('关闭数据库出错也继续关 HTTP 并退出', async () => {
    const { deps, seen } = makeDeps((seen) => ({
      closeDb: () => {
        seen.events.push('closeDb')
        throw new Error('db close 失败')
      },
    }))
    const lifecycle = createLifecycle(deps)
    await lifecycle.shutdown({ cancelTasks: false, reason: 'SIGTERM' })
    expect(seen.events).toEqual(['stopAutoFetch', 'waitForIdle', 'closeDb', 'closeApp', 'exit'])
    expect(seen.exitCodes).toEqual([0])
    expect(seen.logs.some((m) => m.includes('关闭数据库出错'))).toBe(true)
  })

  it('关停流程意外抛错时兜底关库并以退出码 1 退出', async () => {
    const { deps, seen } = makeDeps((seen) => ({
      cancelAllTasks: () => {
        seen.events.push('cancelAllTasks')
        throw new Error('意外')
      },
    }))
    const lifecycle = createLifecycle(deps)
    await lifecycle.shutdown({ cancelTasks: true, reason: 'SIGINT' })
    expect(seen.events).toContain('stopAutoFetch')
    expect(seen.events).toContain('closeDb')
    expect(seen.exitCodes).toEqual([1])
    expect(seen.logs.some((m) => m.includes('关闭流程出错'))).toBe(true)
  })

  it('关停上限与活动等待上限是同一个 8 秒口径', () => {
    expect(SHUTDOWN_IDLE_TIMEOUT_MS).toBe(8_000)
    expect(ACTIVITY_IDLE_TIMEOUT_MS).toBe(SHUTDOWN_IDLE_TIMEOUT_MS)
  })
})

describe('活动注册表与任务取消的底层语义', () => {
  beforeEach(() => {
    resetActivitiesForTests()
  })

  afterEach(() => {
    resetActivitiesForTests()
  })

  it('startActivity 注册 / 更新 / 注销，listActivities 返回副本', () => {
    const handle = startActivity({ kind: 'scan', label: '扫描目录' })
    expect(listActivities()).toMatchObject([
      { id: handle.id, kind: 'scan', label: '扫描目录' },
    ])

    handle.update({ total: 5, done: 2 })
    expect(listActivities()[0]).toMatchObject({ total: 5, done: 2 })

    // 改副本不能改到内部状态
    const copy = listActivities()
    copy[0]!.label = '被改了'
    expect(listActivities()[0]!.label).toBe('扫描目录')

    handle.finish()
    expect(listActivities()).toEqual([])
    // 重复注销幂等
    handle.finish()
    expect(listActivities()).toEqual([])
  })

  it('cancelActivities 按类型过滤、幂等，回调只触发一次', () => {
    const cancelled: string[] = []
    registerActivity({ id: 's', kind: 'scan', label: '扫描', onCancel: () => cancelled.push('scan') })
    registerActivity({ id: 'c', kind: 'confirm', label: '确认', onCancel: () => cancelled.push('confirm') })
    registerActivity({ id: 'a', kind: 'auto-fetch', label: '自动检查', onCancel: () => cancelled.push('auto') })

    expect(cancelActivities(['scan', 'confirm'])).toBe(2)
    expect(cancelled).toEqual(['scan', 'confirm'])
    // 重复标记不再计数、不再回调
    expect(cancelActivities(['scan', 'confirm'])).toBe(0)
    expect(cancelled).toEqual(['scan', 'confirm'])
    // 不传 kinds = 剩下的全部
    expect(cancelActivities()).toBe(1)
    expect(cancelled).toEqual(['scan', 'confirm', 'auto'])
  })

  it('waitForIdle：无活动立即 true；有活动等到结束；超时返回 false', async () => {
    expect(await waitForIdle(50)).toBe(true)

    const handle = startActivity({ kind: 'scan', label: '扫描' })
    const finishing = setTimeout(() => handle.finish(), 80)
    expect(await waitForIdle(2_000)).toBe(true)
    clearTimeout(finishing)

    const stuck = startActivity({ kind: 'confirm', label: '确认' })
    expect(await waitForIdle(120)).toBe(false)
    stuck.finish()
    expect(await waitForIdle(50)).toBe(true)
  })

  it('运行中的任务自动成为一条活动：进度随 markDone / 取消推进，收尾时注销', () => {
    const task = createTask('check', [
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
      { id: 3, name: 'c' },
    ])
    expect(listActivities()).toMatchObject([
      { id: task.id, kind: 'check', label: '检查更新', total: 3, done: 0 },
    ])

    markRunning(task, 1)
    markRunning(task, 2)
    expect(listActivities()[0]!.done).toBe(0)

    markDone(task, 1, { status: 'behind' })
    expect(listActivities()[0]!.done).toBe(1)

    // 取消：排队的 3 号立即作废（done → 2），正在跑的 2 号留着，活动也还在
    requestCancel(task.id)
    expect(task.items.map((i) => i.state)).toEqual(['done', 'running', 'cancelled'])
    expect(listActivities()[0]!.done).toBe(2)

    markDone(task, 2, { status: 'up_to_date' })
    expect(listActivities()[0]!.done).toBe(3)

    finish(
      task,
      { behind: 1, upToDate: 1, ahead: 0, diverged: 0, skipped: 0, failed: 0 },
      { cancelled: true },
    )
    expect(listActivities()).toEqual([])
    expect(task.status).toBe('cancelled')
    expect(task.summary).toEqual({
      behind: 1,
      upToDate: 1,
      ahead: 0,
      diverged: 0,
      skipped: 0,
      failed: 0,
      cancelled: 1,
    })
    expect(taskSnapshot(task)).toMatchObject({ cancelRequested: true, status: 'cancelled' })
  })

  it('markRunning / markDone / markFailed 不会覆盖已取消的项', () => {
    const task = createTask('check', [
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ])
    requestCancel(task.id)
    expect(task.done).toBe(2)
    expect(task.items.map((i) => i.state)).toEqual(['cancelled', 'cancelled'])

    // 取消之后迟到的任何回调都必须是 no-op（不覆盖状态、不重复推进度）
    expect(markRunning(task, 1)).toBe(false)
    expect(markDone(task, 1, { status: 'behind' })).toBe(false)
    expect(markFailed(task, 2, 'boom')).toBe(false)
    expect(task.done).toBe(2)
    expect(task.items.map((i) => i.state)).toEqual(['cancelled', 'cancelled'])

    finish(task, { behind: 0, upToDate: 0, ahead: 0, diverged: 0, skipped: 0, failed: 0 }, { cancelled: true })
    expect(task.status).toBe('cancelled')
    expect(task.summary?.cancelled).toBe(2)
    expect(listActivities()).toEqual([])
  })

  it('取消时没有排队项（已全部开始）：任务仍以 cancelled 收尾，summary.cancelled 为 0', () => {
    const task = createTask('check', [{ id: 1, name: 'a' }])
    expect(markRunning(task, 1)).toBe(true)

    requestCancel(task.id)
    // 正在跑的项不被作废，也不算进 done
    expect(task.items[0]!.state).toBe('running')
    expect(task.done).toBe(0)

    markDone(task, 1, { status: 'up_to_date' })
    finish(
      task,
      { behind: 0, upToDate: 1, ahead: 0, diverged: 0, skipped: 0, failed: 0 },
      { cancelled: true },
    )
    expect(task.status).toBe('cancelled')
    expect(task.summary).toEqual({
      behind: 0,
      upToDate: 1,
      ahead: 0,
      diverged: 0,
      skipped: 0,
      failed: 0,
      cancelled: 0,
    })
    expect(listActivities()).toEqual([])
  })

  it('cancelAllTasks 取消所有运行中的任务，已结束的不受影响', () => {
    const runningCheck = createTask('check', [{ id: 1, name: 'a' }])
    const runningApply = createTask('apply', [{ id: 2, name: 'b' }])
    const doneTask = createTask('check', [{ id: 3, name: 'c' }])
    finish(doneTask, { behind: 0, upToDate: 0, ahead: 0, diverged: 0, skipped: 0, failed: 0 })

    expect(cancelAllTasks()).toBe(2)
    expect(runningCheck.cancelRequested).toBe(true)
    expect(runningApply.cancelRequested).toBe(true)
    expect(doneTask.cancelRequested).toBe(false)
    expect(runningCheck.items[0]!.state).toBe('cancelled')
    expect(runningApply.items[0]!.state).toBe('cancelled')
    // 已结束的那条是 done，不会被改写
    expect(doneTask.status).toBe('done')

    finish(runningCheck, { behind: 0, upToDate: 0, ahead: 0, diverged: 0, skipped: 0, failed: 0 }, { cancelled: true })
    finish(runningApply, { updated: 0, upToDate: 0, skipped: 0, failed: 0, commits: 0 }, { cancelled: true })
    expect(listActivities()).toEqual([])
  })

  it('requestCancel 对不存在的任务返回 null', () => {
    expect(requestCancel('no-such-task')).toBeNull()
  })
})
