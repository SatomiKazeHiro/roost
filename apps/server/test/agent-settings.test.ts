import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AGENT_CONTEXT_CHAR_BUDGET,
  AGENT_CONTEXT_CHAR_BUDGET_MAX,
  AGENT_CONTEXT_CHAR_BUDGET_MIN,
} from '@roost/core'
import { buildApp } from '../src/app.ts'
import { openDatabase, type DB } from '../src/db/index.ts'
import { recentLogEvents, sanitizeValue } from '../src/lib/app-log.ts'
import { buildDiagnosticsPack } from '../src/lib/diagnostics-pack.ts'
import { DEFAULT_SETTINGS, readSettings, toPublicSettings } from '../src/lib/settings.ts'

const json = { 'content-type': 'application/json' }
const SECRET = 'sk-agent-test-secret-1234567890'

let db: DB
let app: ReturnType<typeof buildApp>['app']

beforeAll(() => {
  db = openDatabase(':memory:')
  app = buildApp({ db, logger: false }).app
})

afterAll(() => {
  db.close()
})

function setRaw(key: string, value: string) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

describe('Agent 设置：默认值与读取兜底', () => {
  it('默认值：未配置、默认发送本机路径', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({
      agentBaseUrl: '',
      agentApiKey: '',
      agentModel: '',
      agentContextChars: AGENT_CONTEXT_CHAR_BUDGET,
      agentSharePaths: true,
    })
    expect(readSettings(db)).toMatchObject({
      agentBaseUrl: '',
      agentApiKey: '',
      agentModel: '',
      agentContextChars: AGENT_CONTEXT_CHAR_BUDGET,
      agentSharePaths: true,
    })
  })

  it('直连改库塞进非法 Base URL → 读取侧按未配置处理；false 能正确读回', () => {
    setRaw('agentBaseUrl', 'ftp://not-http.example')
    setRaw('agentSharePaths', 'false')
    const s = readSettings(db)
    expect(s.agentBaseUrl).toBe('')
    expect(s.agentSharePaths).toBe(false)

    setRaw('agentBaseUrl', 'https://api.example.invalid/v1/')
    expect(readSettings(db).agentBaseUrl).toBe('https://api.example.invalid/v1/')

    setRaw('agentContextChars', '1')
    expect(readSettings(db).agentContextChars).toBe(AGENT_CONTEXT_CHAR_BUDGET_MIN)
    setRaw('agentContextChars', '99999999')
    expect(readSettings(db).agentContextChars).toBe(AGENT_CONTEXT_CHAR_BUDGET_MAX)
    setRaw('agentContextChars', 'bad')
    expect(readSettings(db).agentContextChars).toBe(AGENT_CONTEXT_CHAR_BUDGET)
    db.prepare("DELETE FROM settings WHERE key = 'agentContextChars'").run()
  })

  it('toPublicSettings 去掉明文 Key，只保留已配置标记', () => {
    const pub = toPublicSettings({ ...DEFAULT_SETTINGS, agentApiKey: SECRET })
    expect('agentApiKey' in pub).toBe(false)
    expect(pub.agentApiKeyConfigured).toBe(true)
    expect(JSON.stringify(pub)).not.toContain(SECRET)
  })
})

describe('GET/PATCH /api/settings 的 Key 保护', () => {
  it('GET 永不返回 Key 明文，只给已配置标记', async () => {
    db.prepare('DELETE FROM settings').run()
    const res = await app.inject({ method: 'GET', url: '/api/settings' })
    expect(res.statusCode).toBe(200)
    const settings = res.json().settings as Record<string, unknown>
    expect(settings).toMatchObject({
      agentBaseUrl: '',
      agentModel: '',
      agentSharePaths: true,
      agentApiKeyConfigured: false,
    })
    expect('agentApiKey' in settings).toBe(false)
  })

  it('PATCH 写入 Base URL/Key/模型/路径开关：响应与后续 GET 都不含明文', async () => {
    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: {
        agentBaseUrl: 'https://api.example.invalid/v1',
        agentApiKey: SECRET,
        agentModel: 'test-model',
        agentContextChars: 320_000,
        agentSharePaths: false,
      },
    })
    expect(patch.statusCode).toBe(200)
    expect(JSON.stringify(patch.json())).not.toContain(SECRET)
    expect(patch.json().settings).toMatchObject({
      agentBaseUrl: 'https://api.example.invalid/v1',
      agentModel: 'test-model',
      agentContextChars: 320_000,
      agentSharePaths: false,
      agentApiKeyConfigured: true,
    })
    expect('agentApiKey' in patch.json().settings).toBe(false)

    expect(readSettings(db).agentApiKey).toBe(SECRET)

    const get = await app.inject({ method: 'GET', url: '/api/settings' })
    expect(JSON.stringify(get.json())).not.toContain(SECRET)
    expect(get.json().settings.agentApiKeyConfigured).toBe(true)
  })

  it('PATCH 不传 Key 表示保留；空串表示清除', async () => {
    const keep = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { agentModel: 'another-model' },
    })
    expect(keep.statusCode).toBe(200)
    expect(keep.json().settings.agentApiKeyConfigured).toBe(true)
    expect(readSettings(db).agentApiKey).toBe(SECRET)

    const clear = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { agentApiKey: '' },
    })
    expect(clear.statusCode).toBe(200)
    expect(clear.json().settings.agentApiKeyConfigured).toBe(false)
    expect(readSettings(db).agentApiKey).toBe('')
  })

  it('非法 Base URL → 422', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { agentBaseUrl: 'ftp://example.invalid' },
    })
    expect(res.statusCode).toBe(422)
  })

  it('上下文预算超出范围或非整数 → 422', async () => {
    for (const value of [1_000, AGENT_CONTEXT_CHAR_BUDGET_MAX + 1, 12_345.5]) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: json,
        payload: { agentContextChars: value },
      })
      expect(res.statusCode).toBe(422)
    }
  })
})

describe('Key 脱敏：日志、字符串、诊断包', () => {
  it('settings.updated 事件只记「是否配置」，不出现 Key 明文', async () => {
    await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: json,
      payload: { agentApiKey: SECRET },
    })
    const events = recentLogEvents()
    const updated = events.filter((e) => e.event === 'settings.updated')
    expect(updated.length).toBeGreaterThan(0)
    const latest = updated[updated.length - 1]!
    expect(latest.agentKeyConfigured).toBe(true)
    expect(JSON.stringify(updated)).not.toContain(SECRET)
  })

  it('sanitizeValue 按字段名把 agentApiKey 打码（含嵌套）', () => {
    expect(sanitizeValue({ agentApiKey: SECRET })).toEqual({ agentApiKey: '***' })
    expect(sanitizeValue({ settings: { agentApiKey: SECRET, agentModel: 'm' } })).toEqual({
      settings: { agentApiKey: '***', agentModel: 'm' },
    })
  })

  it('诊断包里的设置不含 Key 明文', () => {
    setRaw('agentApiKey', SECRET)
    const pack = buildDiagnosticsPack(db, {
      paths: {
        dbFile: ':memory:',
        logDir: null,
        backupsDir: null,
        exportsDir: null,
        diagnosticsDir: null,
      },
      note: '',
    })
    expect(JSON.stringify(pack)).not.toContain(SECRET)
    expect((pack.settings as unknown as Record<string, unknown>).agentApiKey).toBe('***')
  })
})
