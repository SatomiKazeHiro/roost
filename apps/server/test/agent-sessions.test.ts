import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_DEFAULT_TITLE } from '@roost/core'
import { openDatabase, type DB } from '../src/db/index.ts'
import { migrations } from '../src/db/migrations.ts'
import { evaluateSchema } from '../src/db/schema.ts'
import {
  addMessage,
  createSession,
  deleteSession,
  deriveSessionTitle,
  getMessage,
  getSession,
  listMessages,
  listSessions,
  markInterruptedStreaming,
  renameSession,
  updateMessage,
} from '../src/repos/agent.ts'

let db: DB

beforeEach(() => {
  db = openDatabase(':memory:')
})

afterEach(() => {
  db.close()
})

describe('迁移 011_agent', () => {
  it('接在 010_data_safety 之后；旧库只差这一条待补，不算不兼容', () => {
    const ids = migrations.map((m) => m.id)
    expect(ids.indexOf('011_agent')).toBe(ids.indexOf('010_data_safety') + 1)
    const e = evaluateSchema({
      appliedIds: ids.filter((id) => id !== '011_agent'),
      storedChecksums: null,
    })
    expect(e.missing).toEqual(['011_agent'])
    expect(e.unknownApplied).toEqual([])
    expect(e.checksumMismatch).toEqual([])
  })

  it('新库建出 agent_sessions 与 agent_messages 表', () => {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
        (r) => r.name,
      ),
    )
    expect(tables.has('agent_sessions')).toBe(true)
    expect(tables.has('agent_messages')).toBe(true)
  })
})

describe('会话与标题', () => {
  it('首条用户消息截断为约 24 字标题，空白压成一个；空串用默认标题', () => {
    expect(deriveSessionTitle('  帮我   看看\n最近的   更新  ')).toBe('帮我 看看 最近的 更新')
    const long = '一'.repeat(30)
    expect(deriveSessionTitle(long)).toBe(`${'一'.repeat(24)}…`)
    expect(deriveSessionTitle('   ')).toBe(AGENT_DEFAULT_TITLE)
  })

  it('创建会话默认标题；首条用户消息自动命名，后续消息不覆盖，手动重命名后也不被覆盖', () => {
    const session = createSession(db)
    expect(session.title).toBe(AGENT_DEFAULT_TITLE)

    const first = addMessage(db, { sessionId: session.id, role: 'user', content: '  找一下  部署相关的项目  ' })
    expect(getSession(db, session.id)?.title).toBe('找一下 部署相关的项目')
    expect(first.role).toBe('user')
    expect(first.status).toBe('done')

    addMessage(db, { sessionId: session.id, role: 'user', content: '第二条消息' })
    expect(getSession(db, session.id)?.title).toBe('找一下 部署相关的项目')

    expect(renameSession(db, session.id, '我的自定义标题')?.title).toBe('我的自定义标题')
    addMessage(db, { sessionId: session.id, role: 'user', content: '第三条消息' })
    expect(getSession(db, session.id)?.title).toBe('我的自定义标题')
  })

  it('重命名：空白标题无效、超长截断、不存在的会话返回 null，且不改 updated_at', () => {
    const session = createSession(db)
    expect(renameSession(db, session.id, '   ')).toBeNull()
    const long = '头'.repeat(150)
    expect(renameSession(db, session.id, long)?.title).toBe('头'.repeat(100))
    expect(renameSession(db, 9999, '标题')).toBeNull()

    db.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', session.id)
    renameSession(db, session.id, '再改一次')
    expect(getSession(db, session.id)?.updatedAt).toBe('2026-01-01T00:00:00.000Z')
  })

  it('列表按最近更新倒序', () => {
    const a = createSession(db, 'A')
    const b = createSession(db, 'B')
    db.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', a.id)
    db.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run('2026-01-02T00:00:00.000Z', b.id)
    expect(listSessions(db).map((s) => s.title)).toEqual(['B', 'A'])

    addMessage(db, { sessionId: a.id, role: 'user', content: '让 A 更新' })
    expect(listSessions(db)[0]?.id).toBe(a.id)
  })
})

describe('消息', () => {
  it('追加、读取、更新：正文、工具调用、状态、meta 都能往返', () => {
    const session = createSession(db)
    const assistant = addMessage(db, {
      sessionId: session.id,
      role: 'assistant',
      content: '半截',
      status: 'streaming',
      toolCalls: [{ id: 'call_1', name: 'list_projects', arguments: '{"attention":"ready"}' }],
    })
    expect(assistant.status).toBe('streaming')
    expect(assistant.toolCalls).toEqual([
      { id: 'call_1', name: 'list_projects', arguments: '{"attention":"ready"}' },
    ])

    const updated = updateMessage(db, assistant.id, { content: '完整回复', status: 'done' })
    expect(updated?.content).toBe('完整回复')
    expect(updated?.status).toBe('done')

    const tool = addMessage(db, {
      sessionId: session.id,
      role: 'tool',
      kind: 'tool_step',
      toolCallId: 'call_1',
      toolName: 'list_projects',
      content: '[{"id":1}]',
      meta: { count: 1 },
    })
    const fetched = getMessage(db, tool.id)
    expect(fetched?.kind).toBe('tool_step')
    expect(fetched?.toolCallId).toBe('call_1')
    expect(fetched?.toolName).toBe('list_projects')
    expect(fetched?.meta).toEqual({ count: 1 })

    const proposal = addMessage(db, {
      sessionId: session.id,
      role: 'tool',
      kind: 'proposal',
      toolCallId: 'call_2',
      toolName: 'propose_update',
      meta: { items: [{ projectId: 1, name: 'x', reason: '落后 2' }], results: null },
    })
    expect(getMessage(db, proposal.id)?.meta).toMatchObject({ items: [{ projectId: 1 }] })

    expect(listMessages(db, session.id).map((m) => m.id)).toEqual([assistant.id, tool.id, proposal.id])
  })

  it('更新不存在的消息返回 null；追加到不存在的会话抛错', () => {
    expect(updateMessage(db, 12345, { content: 'x' })).toBeNull()
    expect(() => addMessage(db, { sessionId: 12345, role: 'user', content: 'x' })).toThrow(/会话不存在/)
  })

  it('删除会话是永久的：级联清掉消息，再删返回 false', () => {
    const session = createSession(db)
    addMessage(db, { sessionId: session.id, role: 'user', content: 'hi' })
    expect(deleteSession(db, session.id)).toBe(true)
    expect(getSession(db, session.id)).toBeNull()
    expect(listMessages(db, session.id)).toEqual([])
    expect(deleteSession(db, session.id)).toBe(false)
  })

  it('启动时把残留的 streaming 消息标为 interrupted，保留正文且不动已完成消息', () => {
    const session = createSession(db)
    const a = addMessage(db, { sessionId: session.id, role: 'assistant', content: '写到一半', status: 'streaming' })
    const done = addMessage(db, { sessionId: session.id, role: 'assistant', content: '已完成', status: 'done' })
    const b = addMessage(db, { sessionId: session.id, role: 'assistant', content: '也中断', status: 'streaming' })

    expect(markInterruptedStreaming(db)).toBe(2)
    expect(getMessage(db, a.id)).toMatchObject({ status: 'interrupted', content: '写到一半' })
    expect(getMessage(db, b.id)).toMatchObject({ status: 'interrupted', content: '也中断' })
    expect(getMessage(db, done.id)?.status).toBe('done')
  })
})
