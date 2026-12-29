import { randomUUID } from 'node:crypto'
import type { AgentRunEvent, AgentRunStatus } from '@roost/core'
import type { DB } from '../../db/index.ts'
import type { Settings } from '../settings.ts'
import { runAgentTurn, type RunAgentTurnOptions } from './loop.ts'

/**
 * Agent 运行注册表（内存）。
 *
 * 每个会话同一时刻只允许一轮在跑；不同会话可并行。事件按序缓冲供 SSE 断线回放；
 * 结束后的缓冲保留一段时间（TTL）让迟到的订阅者仍能看到完整过程。
 * 服务重启后内存清空——库里的 streaming 消息由启动钩子标成 interrupted。
 */

export type AgentRunState = 'running' | AgentRunStatus

export interface AgentRun {
  id: string
  sessionId: number
  state: AgentRunState
  events: string[]
  controller: AbortController
  createdAt: number
  finishedAt?: number
  error?: string
}

const TTL_MS = 30 * 60_000
const MAX_RUNS = 100

const runs = new Map<string, AgentRun>()
const activeBySession = new Map<number, string>()

function sweep(): void {
  const now = Date.now()
  for (const [id, run] of runs) {
    if (run.state !== 'running' && run.finishedAt !== undefined && now - run.finishedAt > TTL_MS) {
      runs.delete(id)
      if (activeBySession.get(run.sessionId) === id) activeBySession.delete(run.sessionId)
    }
  }
  if (runs.size > MAX_RUNS) {
    const finished = Array.from(runs.values())
      .filter((run) => run.state !== 'running')
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
    while (runs.size > MAX_RUNS && finished.length > 0) {
      const oldest = finished.shift()!
      runs.delete(oldest.id)
      if (activeBySession.get(oldest.sessionId) === oldest.id) activeBySession.delete(oldest.sessionId)
    }
  }
}

export function createRun(sessionId: number): AgentRun {
  sweep()
  const run: AgentRun = {
    id: randomUUID(),
    sessionId,
    state: 'running',
    events: [],
    controller: new AbortController(),
    createdAt: Date.now(),
  }
  runs.set(run.id, run)
  activeBySession.set(sessionId, run.id)
  return run
}

export function getRun(id: string): AgentRun | null {
  sweep()
  return runs.get(id) ?? null
}

export function getActiveRunForSession(sessionId: number): AgentRun | null {
  const id = activeBySession.get(sessionId)
  if (id === undefined) return null
  const run = runs.get(id)
  if (!run || run.state !== 'running') {
    activeBySession.delete(sessionId)
    return null
  }
  return run
}

export function isSessionRunning(sessionId: number): boolean {
  return getActiveRunForSession(sessionId) !== null
}

export function emitRunEvent(run: AgentRun, event: AgentRunEvent): void {
  run.events.push(JSON.stringify(event))
}

export function finishRun(run: AgentRun, status: AgentRunStatus, error: string | null): void {
  if (run.state !== 'running') return
  run.state = status
  run.error = error ?? undefined
  run.finishedAt = Date.now()
  if (activeBySession.get(run.sessionId) === run.id) activeBySession.delete(run.sessionId)
}

export function stopAgentRun(runId: string): { run: AgentRun; stopped: boolean } | null {
  const run = getRun(runId)
  if (!run) return null
  if (run.state !== 'running') return { run, stopped: false }
  run.controller.abort()
  return { run, stopped: true }
}

export function eventsSince(run: AgentRun, cursor: number): { events: string[]; cursor: number } {
  const start = Number.isFinite(cursor)
    ? Math.max(0, Math.min(run.events.length, Math.floor(cursor)))
    : 0
  return { events: run.events.slice(start), cursor: run.events.length }
}

export function runSnapshot(run: AgentRun) {
  return {
    id: run.id,
    sessionId: run.sessionId,
    state: run.state,
    createdAt: run.createdAt,
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    ...(run.error === undefined ? {} : { error: run.error }),
  }
}

/** 启动一轮（后台跑）。调用方负责先校验配置与会话空闲；这里只负责注册与收尾。 */
export function startAgentRun(
  db: DB,
  settings: Settings,
  sessionId: number,
  userContent: string,
  options: Pick<RunAgentTurnOptions, 'fetchImpl' | 'timeoutMs' | 'maxModelCalls' | 'callModelImpl'> = {},
): AgentRun {
  const run = createRun(sessionId)
  void (async () => {
    try {
      const result = await runAgentTurn({
        db,
        settings,
        sessionId,
        userContent,
        signal: run.controller.signal,
        onEvent: (event) => emitRunEvent(run, event),
        ...options,
      })
      finishRun(run, result.status, result.error)
    } catch (err) {
      const message = err instanceof Error ? err.message : '运行失败'
      // loop 在落用户消息前就抛错（例如未配置）时也要给 SSE 一个收尾
      if (!run.events.some((raw) => raw.includes('"turn_end"'))) {
        emitRunEvent(run, { type: 'turn_end', status: 'error', error: message })
      }
      finishRun(run, 'error', message)
    }
  })()
  return run
}

/** 关停时中止所有进行中的模型请求（不等待，由各 run 自己收尾）。 */
export function abortAllAgentRuns(): number {
  let count = 0
  for (const run of runs.values()) {
    if (run.state === 'running') {
      run.controller.abort()
      count += 1
    }
  }
  return count
}

export function resetAgentRunsForTests(): void {
  for (const run of runs.values()) run.controller.abort()
  runs.clear()
  activeBySession.clear()
}
