import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import {
  createAgentSessionSchema,
  idParamSchema,
  renameAgentSessionSchema,
  sendAgentMessageSchema,
  testAgentConnectionSchema,
  type AgentProposalItem,
  type AgentProposalMeta,
  type AgentProposalResult,
  type AgentProposalSkipped,
} from '@roost/core'
import type { DB } from '../db/index.ts'
import { logEvent } from '../lib/app-log.ts'
import { badRequest, conflict, notFound } from '../lib/errors.ts'
import { corsHeadersFor } from '../lib/origins.ts'
import { readSettings } from '../lib/settings.ts'
import { taskSnapshot, type Task } from '../lib/tasks.ts'
import { isAgentConfigured, resolveAgentModelConfig, testModelConnection } from '../lib/agent/model.ts'
import {
  eventsSince,
  getActiveRunForSession,
  getRun,
  isSessionRunning,
  runSnapshot,
  startAgentRun,
  stopAgentRun,
  type AgentRun,
} from '../lib/agent/runs.ts'
import { checkUpdateCandidate } from '../lib/update-eligibility.ts'
import {
  createSession,
  deleteSession,
  getMessage,
  getSession,
  listMessages,
  listSessions,
  renameSession,
  updateMessage,
} from '../repos/agent.ts'
import { parse } from './index.ts'
import { startApplyTask } from './updates.ts'

/**
 * Agent 对话接口（docs/AGENT.md §3 / §4.3 / §5）。
 *
 * - 会话与消息 CRUD；
 * - 发送消息：POST 立刻返回 runId，后台跑主循环，事件经 GET /agent/runs/:id/events（SSE）回放；
 * - 停止、重启后「已中断」标注；
 * - 更新提议卡片执行：复用 updates 的 apply 任务，任务收尾时把四类结果回写卡片；
 * - 「测试连接」：只发一次最小请求，不重试。
 */

const SSE_POLL_MS = 150
const SSE_HEARTBEAT_MS = 25_000
const SSE_TICK = '{"type":"tick"}'
const RUN_GONE_MESSAGE = '这次回答已经不在了（服务端重启过？）。请重新发送。'

function proposalOf(meta: Record<string, unknown> | null): AgentProposalMeta | null {
  const raw = meta?.proposal
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const candidate = raw as Partial<AgentProposalMeta>
  if (!Array.isArray(candidate.items)) return null
  return {
    items: candidate.items as AgentProposalItem[],
    skipped: Array.isArray(candidate.skipped) ? (candidate.skipped as AgentProposalSkipped[]) : [],
    status:
      candidate.status === 'running' || candidate.status === 'done' ? candidate.status : 'pending',
    results: Array.isArray(candidate.results) ? (candidate.results as AgentProposalResult[]) : null,
  }
}

function normalizeOutcome(value: unknown): AgentProposalResult['outcome'] {
  return value === 'updated' || value === 'already_up_to_date' || value === 'failed' || value === 'skipped'
    ? value
    : 'failed'
}

/** 把 apply 任务的逐项结果映射成卡片上的四类结果。 */
function taskResults(task: Task): Map<number, AgentProposalResult> {
  const map = new Map<number, AgentProposalResult>()
  for (const item of task.items) {
    if (item.state === 'done' && item.result !== null && typeof item.result === 'object') {
      const result = item.result as { outcome?: unknown; reason?: unknown; summary?: unknown }
      const reason =
        typeof result.reason === 'string' && result.reason !== ''
          ? result.reason
          : typeof result.summary === 'string'
            ? result.summary
            : null
      map.set(item.projectId, {
        projectId: item.projectId,
        name: item.name,
        outcome: normalizeOutcome(result.outcome),
        reason,
      })
    } else if (item.state === 'failed') {
      map.set(item.projectId, {
        projectId: item.projectId,
        name: item.name,
        outcome: 'failed',
        reason: item.error ?? '更新失败',
      })
    } else if (item.state === 'cancelled') {
      map.set(item.projectId, {
        projectId: item.projectId,
        name: item.name,
        outcome: 'skipped',
        reason: '已取消',
      })
    }
  }
  return map
}

function mergeProposalResults(
  items: AgentProposalItem[],
  preSkipped: AgentProposalResult[],
  fromTask: Map<number, AgentProposalResult>,
): AgentProposalResult[] {
  const preMap = new Map(preSkipped.map((result) => [result.projectId, result]))
  return items.map((item) => {
    const done = fromTask.get(item.projectId)
    if (done) return done
    const skipped = preMap.get(item.projectId)
    if (skipped) return skipped
    return {
      projectId: item.projectId,
      name: item.name,
      outcome: 'skipped',
      reason: '未执行（项目状态已变化）',
    }
  })
}

export const agentRoutes = (
  db: DB,
  options: { heartbeatMs?: number; fetchImpl?: typeof fetch } = {},
): FastifyPluginAsync => async (fastify) => {
  const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS
  const agentFetch = options.fetchImpl

  /* ---------------------------------------------------------------- 会话 */

  fastify.get('/agent/sessions', async () => {
    const sessions = listSessions(db).map((session) => ({
      ...session,
      running: isSessionRunning(session.id),
    }))
    return { sessions }
  })

  fastify.post('/agent/sessions', async (req, reply) => {
    const input = parse(createAgentSessionSchema, req.body ?? {})
    const session = createSession(db, input.title)
    logEvent('info', 'agent.session_created', { sessionId: session.id })
    return reply.code(201).send({ session })
  })

  fastify.patch('/agent/sessions/:id', async (req) => {
    const sessionId = parse(idParamSchema, (req.params as { id: string }).id)
    const input = parse(renameAgentSessionSchema, req.body ?? {})
    const session = renameSession(db, sessionId, input.title)
    if (!session) throw notFound('会话')
    logEvent('info', 'agent.session_renamed', { sessionId })
    return { session }
  })

  fastify.delete('/agent/sessions/:id', async (req) => {
    const sessionId = parse(idParamSchema, (req.params as { id: string }).id)
    if (!getSession(db, sessionId)) throw notFound('会话')
    if (isSessionRunning(sessionId)) throw conflict('这个会话正在运行，请先停止再删除')
    if (!deleteSession(db, sessionId)) throw notFound('会话')
    logEvent('info', 'agent.session_deleted', { sessionId })
    return { deleted: true }
  })

  /** 一次拿齐会话、全部消息与当前进行中的运行（刷新页面 / 深链进入时用） */
  fastify.get('/agent/sessions/:id/messages', async (req) => {
    const sessionId = parse(idParamSchema, (req.params as { id: string }).id)
    const session = getSession(db, sessionId)
    if (!session) throw notFound('会话')
    const active = getActiveRunForSession(sessionId)
    return {
      session: { ...session, running: active !== null },
      messages: listMessages(db, sessionId),
      activeRun: active ? { id: active.id } : null,
    }
  })

  /** 发送一条用户消息并启动一轮；立刻返回 runId，进度走 SSE */
  fastify.post('/agent/sessions/:id/messages', async (req, reply) => {
    const sessionId = parse(idParamSchema, (req.params as { id: string }).id)
    if (!getSession(db, sessionId)) throw notFound('会话')
    const { content } = parse(sendAgentMessageSchema, req.body ?? {})
    const settings = readSettings(db)
    if (!isAgentConfigured(settings)) {
      throw conflict('Agent 还没配置：请先在 设置 → Agent 里填写 Base URL 和模型名。')
    }
    if (isSessionRunning(sessionId)) {
      throw conflict('这个会话正在运行，请等待完成或先停止。')
    }
    const run = startAgentRun(db, settings, sessionId, content, {
      ...(agentFetch === undefined ? {} : { fetchImpl: agentFetch }),
    })
    logEvent('info', 'agent.run_started', { sessionId, runId: run.id })
    return reply.code(202).send({ runId: run.id, sessionId })
  })

  /* ---------------------------------------------------------------- 运行 / SSE */

  fastify.post('/agent/runs/:runId/stop', async (req) => {
    const { runId } = req.params as { runId: string }
    const result = stopAgentRun(runId)
    if (!result) throw notFound('运行')
    logEvent('info', 'agent.run_stop_requested', { runId, stopped: result.stopped })
    return { stopped: result.stopped, run: runSnapshot(result.run) }
  })

  /**
   * 运行事件流。与任务的 SSE 同一套约定：POST 启动、GET 订阅；
   * 事件按 cursor（?cursor= 或 Last-Event-ID）回放；心跳发 tick 事件帧。
   * 运行不存在时也回 200 正常收尾（EventSource 读不到 404，重连只会白费）。
   */
  fastify.get('/agent/runs/:runId/events', async (req, reply) => {
    const { runId } = req.params as { runId: string }
    const run = getRun(runId)
    if (!run) {
      await sendRunGone(req.headers.origin, reply)
      return
    }
    const query = (req.query ?? {}) as { cursor?: string }
    const headerCursor = Array.isArray(req.headers['last-event-id'])
      ? req.headers['last-event-id'][0]
      : req.headers['last-event-id']
    const lastId = Number(headerCursor ?? query.cursor ?? 0)
    await streamRunEvents(
      req.headers.origin,
      reply,
      run,
      Number.isFinite(lastId) ? lastId : 0,
      heartbeatMs,
    )
  })

  /* ---------------------------------------------------------------- 提议卡片 */

  fastify.get('/agent/messages/:messageId', async (req) => {
    const messageId = parse(idParamSchema, (req.params as { messageId: string }).messageId)
    const message = getMessage(db, messageId)
    if (!message) throw notFound('消息')
    return { message }
  })

  /**
   * 用户点击「更新这 N 个」之后：重新校验每个 id 此刻是否可执行（不绕过任何闸），
   * 可执行的交给现有 apply 任务；任务收尾时把四类结果回写卡片 meta.proposal.results。
   */
  fastify.post('/agent/messages/:messageId/apply', async (req, reply) => {
    const messageId = parse(idParamSchema, (req.params as { messageId: string }).messageId)
    const message = getMessage(db, messageId)
    if (!message) throw notFound('消息')
    if (message.role !== 'tool' || message.kind !== 'proposal') {
      throw badRequest('这条消息不是更新提议卡片')
    }
    const proposal = proposalOf(message.meta)
    if (!proposal) throw badRequest('提议内容缺失或损坏')
    if (proposal.status !== 'pending') throw conflict('这个提议已经执行过或正在执行')

    const checks = proposal.items.map((item) => ({
      item,
      check: checkUpdateCandidate(db, item.projectId),
    }))
    const executable = checks.filter((entry) => entry.check.executable)
    const preSkipped: AgentProposalResult[] = checks
      .filter((entry) => !entry.check.executable)
      .map((entry) => ({
        projectId: entry.item.projectId,
        name: entry.item.name,
        outcome: 'skipped',
        reason: entry.check.reason ?? '当前不可更新',
      }))

    const baseMeta = message.meta ?? {}
    if (executable.length === 0) {
      const results = mergeProposalResults(proposal.items, preSkipped, new Map())
      const updated =
        updateMessage(db, messageId, {
          meta: { ...baseMeta, proposal: { ...proposal, status: 'done', results } },
        }) ?? message
      logEvent('info', 'agent.proposal_applied', {
        messageId,
        taskId: null,
        executable: 0,
        skipped: results.filter((r) => r.outcome === 'skipped').length,
      })
      return reply.code(200).send({ task: null, message: updated })
    }

    const ids = executable.map((entry) => entry.item.projectId)
    updateMessage(db, messageId, {
      meta: { ...baseMeta, proposal: { ...proposal, status: 'running', results: null } },
    })

    let started: ReturnType<typeof startApplyTask>
    try {
      started = startApplyTask(db, ids, {
        onFinished: (task) => {
          const current = getMessage(db, messageId)
          const currentMeta = current?.meta ?? baseMeta
          const currentProposal = proposalOf(currentMeta) ?? proposal
          const results = mergeProposalResults(proposal.items, preSkipped, taskResults(task))
          updateMessage(db, messageId, {
            meta: {
              ...currentMeta,
              proposal: { ...currentProposal, status: 'done', results },
            },
          })
          logEvent('info', 'agent.proposal_applied', {
            messageId,
            taskId: task.id,
            executable: ids.length,
            skipped: results.filter((r) => r.outcome === 'skipped').length,
            failed: results.filter((r) => r.outcome === 'failed').length,
            updated: results.filter((r) => r.outcome === 'updated').length,
          })
        },
      })
    } catch (err) {
      // 启动失败（极小概率：校验后项目刚好被归档）：把卡片恢复为待确认
      updateMessage(db, messageId, { meta: { ...baseMeta, proposal } })
      throw err
    }

    logEvent('info', 'agent.proposal_apply_started', {
      messageId,
      taskId: started.task.id,
      count: ids.length,
    })
    return reply.code(202).send({
      task: taskSnapshot(started.task),
      message: getMessage(db, messageId),
    })
  })

  /* ---------------------------------------------------------------- 测试连接 */

  fastify.post('/agent/test-connection', async (req) => {
    const input = parse(testAgentConnectionSchema, req.body ?? {})
    const stored = readSettings(db)
    const merged = {
      ...stored,
      ...(input.agentBaseUrl === undefined ? {} : { agentBaseUrl: input.agentBaseUrl }),
      ...(input.agentModel === undefined ? {} : { agentModel: input.agentModel }),
      ...(input.agentApiKey === undefined || input.agentApiKey === ''
        ? {}
        : { agentApiKey: input.agentApiKey }),
    }
    const config = resolveAgentModelConfig(merged)
    const result = await testModelConnection(config, {
      ...(agentFetch === undefined ? {} : { fetchImpl: agentFetch }),
    })
    logEvent('info', 'agent.test_connection', {
      ok: result.ok,
      ...(result.ok ? {} : { code: result.code }),
    })
    return result
  })
}

/* ====================================================================== SSE */

async function streamRunEvents(
  origin: string | undefined,
  reply: FastifyReply,
  run: AgentRun,
  startCursor: number,
  heartbeatMs: number,
): Promise<void> {
  reply.raw.writeHead(200, sseHeaders(origin))

  let cursor = startCursor
  let lastBeat = Date.now()
  let clientGone = false
  const onClose = () => {
    clientGone = true
  }
  reply.raw.on('close', onClose)

  try {
    while (!clientGone) {
      const { events, cursor: next } = eventsSince(run, cursor)
      cursor = next
      for (const payload of events) reply.raw.write(`data: ${payload}\n\n`)

      if (run.state !== 'running') {
        const tail = eventsSince(run, cursor)
        for (const payload of tail.events) reply.raw.write(`data: ${payload}\n\n`)
        reply.raw.write('data: {"type":"closed"}\n\n')
        reply.raw.end()
        return
      }

      if (Date.now() - lastBeat > heartbeatMs) {
        lastBeat = Date.now()
        reply.raw.write(`data: ${SSE_TICK}\n\n`)
      }

      await sleep(SSE_POLL_MS)
    }
  } catch {
    // 客户端断开：正常路径
  } finally {
    reply.raw.off('close', onClose)
    if (!reply.raw.writableEnded) reply.raw.end()
  }
}

async function sendRunGone(origin: string | undefined, reply: FastifyReply): Promise<void> {
  reply.raw.writeHead(200, sseHeaders(origin))
  reply.raw.write(`data: ${JSON.stringify({ type: 'error', message: RUN_GONE_MESSAGE })}\n\n`)
  reply.raw.write('data: {"type":"closed"}\n\n')
  reply.raw.end()
}

function sseHeaders(origin: string | undefined): Record<string, string> {
  return {
    ...corsHeadersFor(origin),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
