import {
  AGENT_CONTEXT_COMPRESS_PERCENT,
  agentContextCompressLimit,
  type AgentMessage,
} from '@roost/core'

/**
 * 当前会话历史上下文的占用估算（与服务端 buildModelMessages 的分组/预算算法保持一致）：
 * - 按用户消息切分轮次，同一轮内把 assistant tool_calls 与紧随的 tool 结果成对换算；
 * - 预算按 JSON.stringify 后的字符数计算，最新一轮无论多大都保留；
 * - 超出预算时从最旧轮次开始省略，并在系统消息里注明。
 */
export interface AgentContextUsage {
  /** 全部历史消息换算后的字符数（未省略前） */
  totalChars: number
  /** 按预算装填后实际会发给模型的字符数 */
  usedChars: number
  /** 当前配置的字符预算 */
  budgetChars: number
  /** 开始省略最早对话的字符阈值（预算的 90%） */
  compressThresholdChars: number
  /** 用于圆环的占比（按 totalChars / budget，封顶 100） */
  percent: number
  /** 是否已达到/超过压缩阈值（预算的 90%），会在下一轮省略最早对话 */
  overflow: boolean
  /** 超出预算时将被省略的消息条数 */
  omittedMessages: number
}

function toModelMessages(group: AgentMessage[]): unknown[] {
  const out: unknown[] = []
  let index = 0
  while (index < group.length) {
    const message = group[index]
    if (!message) break
    index += 1

    if (message.role === 'user') {
      out.push({ role: 'user', content: message.content })
      continue
    }
    if (message.role === 'assistant') {
      const calls = message.toolCalls ?? []
      if (calls.length === 0) {
        if (message.content !== '') out.push({ role: 'assistant', content: message.content })
        continue
      }
      const results = new Map<string, AgentMessage>()
      let cursor = index
      while (cursor < group.length) {
        const next = group[cursor]
        if (!next || next.role !== 'tool') break
        if (next.toolCallId !== null) results.set(next.toolCallId, next)
        cursor += 1
      }
      index = cursor
      const complete = calls.every((call) => {
        const result = results.get(call.id)
        return result !== undefined && result.status !== 'streaming'
      })
      if (complete) {
        out.push({
          role: 'assistant',
          content: message.content,
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
        })
        for (const call of calls) {
          const result = results.get(call.id)!
          out.push({ role: 'tool', tool_call_id: call.id, content: result.content })
        }
      } else if (message.content !== '') {
        out.push({ role: 'assistant', content: message.content })
      }
      continue
    }
    // 孤立的 tool 消息不发给模型
  }
  return out
}

export function estimateAgentContextUsage(
  messages: AgentMessage[],
  budgetChars: number,
): AgentContextUsage {
  const budget = Math.max(1, Math.round(budgetChars))
  const compressLimit = agentContextCompressLimit(budget)
  const groups: AgentMessage[][] = []
  for (const message of messages) {
    const current = groups[groups.length - 1]
    if (message.role === 'user' || current === undefined) groups.push([message])
    else current.push(message)
  }
  const sizes = groups.map((group) => JSON.stringify(toModelMessages(group)).length)
  const totalChars = sizes.reduce((sum, size) => sum + size, 0)

  let usedChars = 0
  let selected = 0
  let omittedMessages = 0
  for (let i = sizes.length - 1; i >= 0; i -= 1) {
    const size = sizes[i]!
    if (selected > 0 && usedChars + size > compressLimit) {
      for (let j = i; j >= 0; j -= 1) omittedMessages += groups[j]!.length
      break
    }
    selected += 1
    usedChars += size
  }

  return {
    totalChars,
    usedChars,
    budgetChars: budget,
    compressThresholdChars: compressLimit,
    percent: Math.min(100, Math.round((totalChars / budget) * 100)),
    overflow: totalChars > compressLimit,
    omittedMessages,
  }
}

function formatChars(value: number): string {
  return value.toLocaleString('en-US')
}

export function describeAgentContextUsage(usage: AgentContextUsage): string {
  const total = formatChars(usage.totalChars)
  const budget = formatChars(usage.budgetChars)
  if (usage.overflow) {
    if (usage.omittedMessages > 0) {
      return (
        '历史上下文约 ' +
        total +
        ' / ' +
        budget +
        ' 字符（' +
        usage.percent +
        '%，超过 ' +
        AGENT_CONTEXT_COMPRESS_PERCENT +
        '% 压缩阈值）；下一轮会省略最早的 ' +
        usage.omittedMessages +
        ' 条消息，实际装入约 ' +
        formatChars(usage.usedChars) +
        ' 字符。'
      )
    }
    return (
      '历史上下文约 ' +
      total +
      ' / ' +
      budget +
      ' 字符（' +
      usage.percent +
      '%，超过 ' +
      AGENT_CONTEXT_COMPRESS_PERCENT +
      '% 压缩阈值）；最新一轮已超过阈值，实际装入约 ' +
      formatChars(usage.usedChars) +
      ' 字符。'
    )
  }
  return (
    '历史上下文约 ' +
    total +
    ' / ' +
    budget +
    ' 字符（' +
    usage.percent +
    '%）；达到 ' +
    AGENT_CONTEXT_COMPRESS_PERCENT +
    '%（约 ' +
    formatChars(usage.compressThresholdChars) +
    ' 字符）后会在下一轮省略最早对话。'
  )
}
