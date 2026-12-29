import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '@roost/core'
import { describeAgentContextUsage, estimateAgentContextUsage } from './contextUsage'

const createdAt = '2026-12-29T10:00:00.000Z'

function msg(partial: Partial<AgentMessage> & Pick<AgentMessage, 'id' | 'role'>): AgentMessage {
  return {
    sessionId: 1,
    kind: 'text',
    content: '',
    toolCallId: null,
    toolName: null,
    toolCalls: null,
    status: 'done',
    error: null,
    meta: null,
    createdAt,
    updatedAt: createdAt,
    ...partial,
  }
}

describe('Agent 上下文占用估算', () => {
  it('空会话为 0%；未超出预算时按全部历史计算', () => {
    const zero = estimateAgentContextUsage([], 1000)
    expect(zero.percent).toBe(0)
    expect(zero.overflow).toBe(false)

    const usage = estimateAgentContextUsage(
      [
        msg({ id: 1, role: 'user', content: '你好' }),
        msg({ id: 2, role: 'assistant', content: '你好' }),
      ],
      1000,
    )
    expect(usage.percent).toBeGreaterThan(0)
    expect(usage.percent).toBeLessThan(100)
    expect(usage.overflow).toBe(false)
    expect(usage.usedChars).toBe(usage.totalChars)
    expect(usage.omittedMessages).toBe(0)
  })

  it('达到预算的 90% 就开始压缩，不需要等到 100%', () => {
    const usage = estimateAgentContextUsage(
      [
        msg({ id: 1, role: 'user', content: '旧'.repeat(850) }),
        msg({ id: 2, role: 'user', content: '新问题' }),
      ],
      1000,
    )
    expect(usage.compressThresholdChars).toBe(900)
    expect(usage.totalChars).toBeGreaterThan(900)
    expect(usage.totalChars).toBeLessThan(1000)
    expect(usage.percent).toBeLessThan(100)
    expect(usage.overflow).toBe(true)
    expect(usage.omittedMessages).toBe(1)
    expect(usage.usedChars).toBeLessThan(usage.totalChars)
  })

  it('超过预算时标记 overflow，按最新轮次装入并统计省略条数', () => {
    const usage = estimateAgentContextUsage(
      [
        msg({ id: 1, role: 'user', content: '旧'.repeat(300) }),
        msg({ id: 2, role: 'assistant', content: '旧答' }),
        msg({ id: 3, role: 'user', content: '新问题' }),
        msg({ id: 4, role: 'assistant', content: '新回答' }),
      ],
      100,
    )
    expect(usage.overflow).toBe(true)
    expect(usage.percent).toBe(100)
    expect(usage.omittedMessages).toBe(2)
    expect(usage.usedChars).toBeLessThan(usage.totalChars)
    const tooltip = describeAgentContextUsage(usage)
    expect(tooltip).toContain('超过 90% 压缩阈值')
    expect(tooltip).toContain('省略最早的 2 条消息')
  })

  it('工具调用与结果成对计入换算字符数', () => {
    const usage = estimateAgentContextUsage(
      [
        msg({ id: 1, role: 'user', content: '看看' }),
        msg({
          id: 2,
          role: 'assistant',
          toolCalls: [{ id: 'c1', name: 'get_project', arguments: '{"id":1}' }],
        }),
        msg({
          id: 3,
          role: 'tool',
          kind: 'tool_step',
          toolCallId: 'c1',
          toolName: 'get_project',
          content: '{"name":"demo"}',
        }),
        msg({ id: 4, role: 'assistant', content: '好了' }),
      ],
      1000,
    )
    expect(usage.totalChars).toBeGreaterThan(0)
    expect(usage.overflow).toBe(false)
  })
})
