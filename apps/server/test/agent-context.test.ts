import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentMessage } from '@roost/core'
import { openDatabase, type DB } from '../src/db/index.ts'
import { insertProject } from '../src/repos/projects.ts'
import { setProjectTags } from '../src/repos/tags.ts'
import {
  buildModelMessages,
  buildRepoSummary,
  truncateToolResult,
} from '../src/lib/agent/context.ts'
import {
  pathForModel,
  remoteForModel,
  remoteHost,
  sanitizeRemoteUrl,
} from '../src/lib/agent/privacy.ts'

let db: DB

beforeEach(() => {
  db = openDatabase(':memory:')
})

afterEach(() => {
  db.close()
})

describe('隐私：remote 凭据与路径', () => {
  it('剥掉 URL 里的 userinfo 与敏感 query', () => {
    expect(sanitizeRemoteUrl('https://user:ghp_secret@github.com/org/repo.git')).toBe(
      'https://github.com/org/repo.git',
    )
    expect(sanitizeRemoteUrl('https://github.com/org/repo.git?token=abc&ref=main&access_token=x')).toBe(
      'https://github.com/org/repo.git?ref=main',
    )
    expect(sanitizeRemoteUrl('git@github.com:org/repo.git')).toBe('github.com:org/repo.git')
    expect(sanitizeRemoteUrl('')).toBeNull()
  })

  it('host 提取与开关行为', () => {
    expect(remoteHost('https://user:pass@git.example.invalid/a/b.git')).toBe('git.example.invalid')
    expect(remoteHost('git@github.com:org/repo.git')).toBe('github.com')
    expect(remoteForModel('https://user:pass@github.com/org/repo.git', false)).toBe('github.com')
    expect(remoteForModel('https://user:pass@github.com/org/repo.git', true)).toBe(
      'https://github.com/org/repo.git',
    )
    expect(pathForModel('D:/work/repo', true)).toBe('D:/work/repo')
    expect(pathForModel('D:/work/repo', false)).toBeNull()
  })
})

describe('工具结果截断', () => {
  it('普通工具 8KB 截断并标注；read_readme 允许 32KB', () => {
    const long = 'x'.repeat(10_000)
    const cut = truncateToolResult('get_project', long)
    expect(cut.length).toBeLessThan(long.length)
    expect(cut).toContain('已截断')
    expect(truncateToolResult('read_readme', long)).toBe(long)
    expect(truncateToolResult('read_readme', 'y'.repeat(40_000))).toContain('已截断')
    expect(truncateToolResult('list_projects', 'short')).toBe('short')
  })
})

describe('仓库总表注入', () => {
  function addProject(name: string, extra: { record?: string; category?: string } = {}) {
    return insertProject(db, {
      name,
      path: `D:/repos/${name}`,
      remoteUrl: 'https://user:secret@github.com/u/r.git',
      category: extra.category ?? 'tools',
      record: extra.record ?? '',
    })
  }

  it('包含字段但不含记录正文；路径受开关控制；超行数截断并注明总数', () => {
    const a = addProject('alpha', { record: 'SECRET-NOTE 不该出现在总表' })
    addProject('beta')
    addProject('gamma')
    setProjectTags(db, a, ['重要'])

    const full = buildRepoSummary(db, { sharePaths: true, maxRows: 2 })
    expect(full).toContain('alpha')
    expect(full).toContain('tools')
    expect(full).toContain('重要')
    expect(full).toContain('D:/repos/alpha')
    expect(full).toContain('| 是 |')
    expect(full).toContain('共 3 个项目，已截断')
    expect(full).not.toContain('SECRET-NOTE')
    expect(full).not.toContain('secret@')
    // 总表本身不含 remote 地址
    expect(full).not.toContain('github.com')

    const hidden = buildRepoSummary(db, { sharePaths: false })
    expect(hidden).toContain('alpha')
    expect(hidden).not.toContain('D:/repos/alpha')
    expect(hidden).not.toContain('共 3 个项目，已截断')
  })
})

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
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  }
}

describe('上下文预算与历史转换', () => {
  it('从最新往前装：装不下的最旧一组整组省略，并在系统消息注明', () => {
    const history: AgentMessage[] = [
      msg({ id: 1, role: 'user', content: '旧问题'.repeat(30) }),
      msg({ id: 2, role: 'assistant', content: '旧回答'.repeat(30) }),
      msg({ id: 3, role: 'user', content: '新问题' }),
      msg({ id: 4, role: 'assistant', content: '新回答' }),
    ]
    const full = buildModelMessages({ history, systemPrompt: 'SYS', charBudget: 100_000 })
    expect(full.omitted).toBe(0)
    expect(full.messages).toHaveLength(5)
    expect(full.messages[0]).toEqual({ role: 'system', content: 'SYS' })

    const tight = buildModelMessages({ history, systemPrompt: 'SYS', charBudget: 120 })
    expect(tight.omitted).toBe(2)
    expect(tight.messages[0]).toMatchObject({ role: 'system' })
    expect((tight.messages[0] as { content: string }).content).toContain('更早的 2 条对话已省略')
    expect(JSON.stringify(tight.messages)).not.toContain('旧问题')
    expect(JSON.stringify(tight.messages)).toContain('新问题')
    expect(JSON.stringify(tight.messages)).toContain('新回答')
  })

  it('达到预算的 90% 就开始省略最旧轮次（预留 10% 余量）', () => {
    const between = [
      msg({ id: 1, role: 'user', content: '旧'.repeat(850) }),
      msg({ id: 2, role: 'user', content: '新问题' }),
    ]
    const compressed = buildModelMessages({ history: between, systemPrompt: 'SYS', charBudget: 1000 })
    expect(compressed.omitted).toBe(1)
    expect(JSON.stringify(compressed.messages)).not.toContain('旧'.repeat(850))
    expect(JSON.stringify(compressed.messages)).toContain('新问题')

    const under = [
      msg({ id: 1, role: 'user', content: '旧'.repeat(800) }),
      msg({ id: 2, role: 'user', content: '新问题' }),
    ]
    const kept = buildModelMessages({ history: under, systemPrompt: 'SYS', charBudget: 1000 })
    expect(kept.omitted).toBe(0)
    expect(JSON.stringify(kept.messages)).toContain('旧'.repeat(800))
  })

  it('完整的 tool_calls + tool 结果成对发给模型；残缺的只保留正文；孤立 tool 跳过', () => {
    const history: AgentMessage[] = [
      msg({ id: 1, role: 'user', content: '看看' }),
      msg({
        id: 2,
        role: 'assistant',
        content: '我查一下',
        toolCalls: [{ id: 'call_1', name: 'get_project', arguments: '{"id":1}' }],
      }),
      msg({ id: 3, role: 'tool', kind: 'tool_step', toolCallId: 'call_1', toolName: 'get_project', content: '{"id":1}' }),
      // 停止后的残缺工具调用：assistant 有 tool_calls 但没有对应结果
      msg({
        id: 4,
        role: 'assistant',
        content: '半截回复',
        status: 'stopped',
        toolCalls: [
          { id: 'call_x', name: 'run_check', arguments: '{}' },
          { id: 'call_y', name: 'get_project', arguments: '{}' },
        ],
      }),
      msg({ id: 5, role: 'tool', kind: 'tool_step', toolCallId: 'call_x', toolName: 'run_check', content: '{}' }),
      msg({ id: 6, role: 'user', content: '继续' }),
    ]
    const { messages } = buildModelMessages({ history, systemPrompt: 'SYS' })
    const assistantWithTools = messages.find(
      (m) => m.role === 'assistant' && Array.isArray((m as { tool_calls?: unknown[] }).tool_calls),
    ) as { role: 'assistant'; content: string; tool_calls: { id: string }[] }
    expect(assistantWithTools.tool_calls.map((c) => c.id)).toEqual(['call_1'])
    expect(messages).toContainEqual({ role: 'tool', tool_call_id: 'call_1', content: '{"id":1}' })
    // 残缺的 assistant 只保留正文，没有 tool_calls；它的孤立 tool 结果被跳过
    const partial = messages.find((m) => m.role === 'assistant' && m.content === '半截回复') as
      | { tool_calls?: unknown }
      | undefined
    expect(partial).toBeDefined()
    expect(partial?.tool_calls).toBeUndefined()
    expect(messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_x')).toBe(false)
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: '继续' })
  })
})
