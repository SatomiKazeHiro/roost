import type { DB } from '../../db/index.ts'
import {
  AGENT_MAX_MODEL_CALLS,
  type AgentMessage,
  type AgentMessageStatus,
  type AgentRunEvent,
  type AgentRunStatus,
} from '@roost/core'
import { addMessage, listMessages, updateMessage } from '../../repos/agent.ts'
import { logEvent } from '../app-log.ts'
import type { Settings } from '../settings.ts'
import { buildModelMessages, buildRepoSummary, buildSystemPrompt, truncateToolResult } from './context.ts'
import {
  AgentModelError,
  callModel,
  resolveAgentModelConfig,
  type CallModelOptions,
  type ModelCompletion,
} from './model.ts'
import { sharePathsEnabled } from './privacy.ts'
import { executeAgentTool, listAgentToolSpecs, toolCallSummary } from './tools.ts'

/**
 * Agent 单轮主循环（docs/AGENT.md §4 / A1）。
 *
 * 一轮 = 落库用户消息 → 最多 10 次「模型调用（流式文本 + tool_calls）→ 执行工具」往返。
 * 每产生一条消息都先落库再推事件（SSE 层只搬运事件），因此停止或重启后已生成的
 * 半截回复仍在库里，可标注「已停止 / 已中断」并重发。
 *
 * 不直接执行更新：唯一的「动作」是 run_check（检查）与 propose_update（只产出卡片）。
 */

export interface RunAgentTurnOptions {
  db: DB
  settings: Settings
  sessionId: number
  userContent: string
  signal?: AbortSignal
  onEvent?: (event: AgentRunEvent) => void
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxModelCalls?: number
  /** 测试注入：替换真实模型请求 */
  callModelImpl?: (options: CallModelOptions) => Promise<ModelCompletion>
}

export interface RunAgentTurnResult {
  status: AgentRunStatus
  error: string | null
  assistantMessageIds: number[]
}

function finalizeAssistant(
  db: DB,
  message: AgentMessage,
  status: AgentMessageStatus,
  patch: { content?: string; toolCalls?: AgentMessage['toolCalls']; error?: string | null } = {},
): AgentMessage {
  return (
    updateMessage(db, message.id, {
      ...(patch.content === undefined ? {} : { content: patch.content }),
      ...(patch.toolCalls === undefined ? {} : { toolCalls: patch.toolCalls }),
      ...(patch.error === undefined ? {} : { error: patch.error }),
      status,
    }) ?? message
  )
}

export async function runAgentTurn(options: RunAgentTurnOptions): Promise<RunAgentTurnResult> {
  const { db, settings, sessionId } = options
  const emit = (event: AgentRunEvent) => options.onEvent?.(event)
  const config = resolveAgentModelConfig(settings)
  if (!config) {
    throw new AgentModelError(
      'not_configured',
      'Agent 还没配置：请先在 设置 → Agent 里填写 Base URL 和模型名。',
    )
  }
  const maxCalls = options.maxModelCalls ?? AGENT_MAX_MODEL_CALLS
  const modelCaller = options.callModelImpl ?? callModel

  const userMessage = addMessage(db, {
    sessionId,
    role: 'user',
    kind: 'text',
    content: options.userContent,
    status: 'done',
  })
  emit({ type: 'user_message', message: userMessage })

  const assistantMessageIds: number[] = []
  let status: AgentRunStatus = 'done'
  let errorText: string | null = null
  let streaming: AgentMessage | null = null
  let finished = false

  const markStopped = (assistant: AgentMessage): void => {
    const stopped = finalizeAssistant(db, assistant, 'stopped')
    emit({ type: 'assistant_end', message: stopped })
    status = 'stopped'
  }

  try {
    for (let round = 0; round < maxCalls; round += 1) {
      if (options.signal?.aborted) {
        status = 'stopped'
        break
      }

      const summary = buildRepoSummary(db, { sharePaths: sharePathsEnabled(settings) })
      const systemPrompt = buildSystemPrompt(summary)
      const history = listMessages(db, sessionId)
      const { messages } = buildModelMessages({
        history,
        systemPrompt,
        charBudget: settings.agentContextChars,
      })

      let assistant = addMessage(db, {
        sessionId,
        role: 'assistant',
        kind: 'text',
        content: '',
        status: 'streaming',
      })
      assistantMessageIds.push(assistant.id)
      streaming = assistant
      emit({ type: 'assistant_start', message: assistant })

      let streamed = ''
      const onText = (delta: string) => {
        if (delta === '') return
        streamed += delta
        const updated = updateMessage(db, assistant.id, { content: streamed })
        if (updated) assistant = updated
        emit({ type: 'assistant_delta', messageId: assistant.id, delta })
      }

      const startedAt = Date.now()
      let completion: ModelCompletion
      try {
        completion = await modelCaller({
          config,
          messages,
          tools: listAgentToolSpecs(),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          onText,
          ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        })
      } catch (err) {
        const aborted =
          options.signal?.aborted === true || (err instanceof AgentModelError && err.code === 'aborted')
        const code = err instanceof AgentModelError ? err.code : 'unknown'
        logEvent('info', 'agent.model_call', {
          sessionId,
          assistantMessageId: assistant.id,
          round: round + 1,
          ok: false,
          errorCode: code,
          durationMs: Date.now() - startedAt,
        })
        if (aborted) {
          streaming = null
          markStopped(assistant)
          break
        }
        const message = err instanceof Error ? err.message : '模型调用失败'
        streaming = null
        assistant = finalizeAssistant(db, assistant, 'error', { error: message })
        emit({ type: 'assistant_end', message: assistant })
        status = 'error'
        errorText = message
        break
      }
      streaming = null
      logEvent('info', 'agent.model_call', {
        sessionId,
        assistantMessageId: assistant.id,
        round: round + 1,
        ok: true,
        toolCalls: completion.toolCalls.length,
        durationMs: Date.now() - startedAt,
      })

      const finalContent = completion.content !== '' ? completion.content : assistant.content

      if (completion.toolCalls.length === 0) {
        const empty = finalContent.trim() === ''
        assistant = finalizeAssistant(db, assistant, empty ? 'error' : 'done', {
          content: finalContent,
          toolCalls: null,
          error: empty ? '模型没有返回内容。' : null,
        })
        emit({ type: 'assistant_end', message: assistant })
        if (empty) {
          status = 'error'
          errorText = '模型没有返回内容。'
        }
        finished = true
        break
      }

      assistant = finalizeAssistant(db, assistant, 'done', {
        content: finalContent,
        toolCalls: completion.toolCalls,
      })
      emit({ type: 'assistant_end', message: assistant })

      let stoppedDuringTools = false
      for (const call of completion.toolCalls) {
        if (options.signal?.aborted) {
          stoppedDuringTools = true
          break
        }
        const summaryLine = toolCallSummary(call.name, call.arguments)
        let toolRow = addMessage(db, {
          sessionId,
          role: 'tool',
          kind: call.name === 'propose_update' ? 'proposal' : 'tool_step',
          toolCallId: call.id,
          toolName: call.name,
          content: '',
          status: 'streaming',
          meta: { summary: summaryLine },
        })
        emit({ type: 'tool_start', message: toolRow })

        const toolStarted = Date.now()
        const execution = await executeAgentTool(call.name, call.arguments, { db, settings })
        const content = truncateToolResult(call.name, execution.content)
        toolRow =
          updateMessage(db, toolRow.id, {
            content,
            status: execution.ok ? 'done' : 'error',
            error: execution.ok ? null : execution.content,
            meta: { summary: summaryLine, ...(execution.meta ?? {}) },
          }) ?? toolRow
        logEvent('info', 'agent.tool', {
          sessionId,
          tool: call.name,
          ok: execution.ok,
          durationMs: Date.now() - toolStarted,
        })
        emit({ type: 'tool_result', message: toolRow })
      }

      if (stoppedDuringTools || options.signal?.aborted) {
        assistant = finalizeAssistant(db, assistant, 'stopped')
        emit({ type: 'assistant_end', message: assistant })
        status = 'stopped'
        break
      }
      // 这一轮模型要求了工具调用且都执行完，继续下一轮让模型给出回答；
      // 如果已经是最后一次模型调用，循环结束后会补一条超限说明。
    }

    if (!finished && status === 'done') {
      const noticeText = `已达到单轮最多 ${maxCalls} 次模型调用，先停在这里。可以再发一条消息继续。`
      const notice = addMessage(db, {
        sessionId,
        role: 'assistant',
        kind: 'text',
        content: noticeText,
        status: 'done',
        meta: { notice: 'max_model_calls' },
      })
      assistantMessageIds.push(notice.id)
      emit({ type: 'assistant_start', message: notice })
      emit({ type: 'assistant_end', message: notice })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : '运行失败'
    status = 'error'
    errorText = message
    if (streaming) {
      const failed = finalizeAssistant(db, streaming, 'error', { error: message })
      streaming = null
      emit({ type: 'assistant_end', message: failed })
    }
  } finally {
    emit({ type: 'turn_end', status, error: errorText })
  }

  return { status, error: errorText, assistantMessageIds }
}
