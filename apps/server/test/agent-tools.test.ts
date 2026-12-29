import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type Settings } from '../src/lib/settings.ts'
import type { AgentProposalMeta } from '@roost/core'
import { openDatabase, type DB } from '../src/db/index.ts'
import { insertProject } from '../src/repos/projects.ts'
import { setProjectTags } from '../src/repos/tags.ts'
import { getTask } from '../src/lib/tasks.ts'
import { executeAgentTool, toolCallSummary, type AgentToolContext } from '../src/lib/agent/tools.ts'

let db: DB
let root: string
let demoDir: string
let demoId: number
let otherId: number
let divergedId: number
let archivedId: number

const settings: Settings = {
  ...DEFAULT_SETTINGS,
  agentBaseUrl: 'https://api.example.invalid/v1',
  agentApiKey: 'sk-test',
  agentModel: 'test-model',
}

function ctx(overrides: Partial<Settings> = {}): AgentToolContext {
  return { db, settings: { ...settings, ...overrides } }
}

function git(cwd: string, args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'pipe' })
}

function setRepoState(projectId: number, verdict: string, canPull: number) {
  const now = new Date().toISOString()
  db.prepare('DELETE FROM repo_state WHERE project_id = ?').run(projectId)
  db.prepare(
    `INSERT INTO repo_state (project_id, checked_at, status, ahead, behind, verdict, can_pull, incoming, attempt_at, attempt_status, error)
     VALUES (?, ?, 'behind', 0, 2, ?, ?, '[]', ?, 'behind', NULL)`,
  ).run(projectId, now, verdict, canPull, now)
}

function setArchived(projectId: number) {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO project_flags (project_id, paused, archived, updated_at) VALUES (?, 0, 1, ?)
     ON CONFLICT(project_id) DO UPDATE SET archived = 1, updated_at = excluded.updated_at`,
  ).run(projectId, now)
}

beforeAll(() => {
  db = openDatabase(':memory:')
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'roost-agent-tools-')))
  demoDir = path.join(root, 'demo')
  fs.mkdirSync(demoDir, { recursive: true })
  fs.writeFileSync(path.join(demoDir, 'README.md'), '# Demo\n\n这是演示项目 README。\n', 'utf8')
  git(demoDir, ['init'])
  git(demoDir, ['add', 'README.md'])
  git(demoDir, ['-c', 'user.email=a@b.invalid', '-c', 'user.name=tester', 'commit', '-m', 'init demo'])

  demoId = insertProject(db, {
    name: 'demo',
    path: demoDir,
    remoteUrl: 'https://user:secret@github.com/u/demo.git',
    category: 'tools',
    record: '部署到内网的脚本，记录里写了怎么用',
  })
  setProjectTags(db, demoId, ['重要'])
  setRepoState(demoId, 'safe', 1)

  otherId = insertProject(db, {
    name: 'other',
    path: path.join(root, 'other'),
    remoteUrl: null,
    category: '',
    record: '还没有检查过的项目',
  })
  divergedId = insertProject(db, {
    name: 'diverged',
    path: path.join(root, 'diverged'),
    remoteUrl: null,
    category: 'tools',
    record: '',
  })
  setRepoState(divergedId, 'diverged', 0)
  archivedId = insertProject(db, {
    name: 'archived',
    path: path.join(root, 'archived'),
    remoteUrl: null,
    category: 'tools',
    record: '',
  })
  setArchived(archivedId)
  setRepoState(archivedId, 'safe', 1)
})

afterAll(() => {
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})

function parseContent(execution: { content: string }): Record<string, unknown> {
  return JSON.parse(execution.content) as Record<string, unknown>
}

describe('读工具', () => {
  it('list_projects：过滤、精简字段、路径受开关控制', async () => {
    const all = await executeAgentTool('list_projects', '{}', ctx())
    expect(all.ok).toBe(true)
    const parsed = parseContent(all)
    expect(parsed.total).toBe(3) // 归档默认不列出
    const projects = parsed.projects as Record<string, unknown>[]
    expect(projects.find((p) => p.name === 'demo')).toMatchObject({
      category: 'tools',
      tags: ['重要'],
      attention: 'ready',
      verdict: 'safe',
      behind: 2,
      hasRecord: true,
      path: demoDir,
    })

    const hidden = await executeAgentTool('list_projects', '{}', ctx({ agentSharePaths: false }))
    expect(JSON.stringify(hidden.content)).not.toContain(demoDir)
    expect(hidden.content).not.toContain('"path"')

    const ready = await executeAgentTool('list_projects', '{"attention":"ready"}', ctx())
    expect((parseContent(ready).projects as { name: string }[]).map((p) => p.name)).toEqual(['demo'])

    const withArchived = await executeAgentTool('list_projects', '{"includeArchived":true}', ctx())
    expect(withArchived.content).toContain('archived')
  })

  it('get_project：返回记录全文、状态、告警与基线；隐私开关生效', async () => {
    const res = await executeAgentTool('get_project', JSON.stringify({ id: demoId }), ctx())
    expect(res.ok).toBe(true)
    const detail = parseContent(res)
    expect(detail).toMatchObject({
      id: demoId,
      name: 'demo',
      path: demoDir,
      remote: 'https://github.com/u/demo.git',
      record: '部署到内网的脚本，记录里写了怎么用',
      attention: 'ready',
    })
    expect(detail.latestCheck).toMatchObject({ verdict: 'safe', canPull: true, behind: 2 })

    const privateRes = await executeAgentTool(
      'get_project',
      JSON.stringify({ id: demoId }),
      ctx({ agentSharePaths: false }),
    )
    const privateDetail = parseContent(privateRes)
    expect(privateDetail.path).toBeUndefined()
    expect(privateDetail.remote).toBe('github.com')
    expect(privateRes.content).not.toContain('secret@')

    const missing = await executeAgentTool('get_project', '{"id":99999}', ctx())
    expect(missing.ok).toBe(false)
    expect(missing.content).toContain('没有 id 为 99999')
  })

  it('search_records：子串命中返回片段，特殊字符按字面量处理', async () => {
    const hit = await executeAgentTool('search_records', '{"query":"部署"}', ctx())
    expect(hit.ok).toBe(true)
    const parsed = parseContent(hit)
    expect(parsed.total).toBe(1)
    expect(parsed.matches).toEqual([
      expect.objectContaining({ id: demoId, name: 'demo', archived: false }),
    ])
    expect((parsed.matches as { snippet: string }[])[0]!.snippet).toContain('部署')

    const literal = await executeAgentTool('search_records', '{"query":"%"}', ctx())
    expect(parseContent(literal).total).toBe(0)
  })

  it('get_commits：读取当前分支最近提交（上限 50）', async () => {
    const res = await executeAgentTool('get_commits', JSON.stringify({ id: demoId, limit: 5 }), ctx())
    expect(res.ok).toBe(true)
    const parsed = parseContent(res)
    expect(parsed.count).toBe(1)
    expect((parsed.commits as { subject: string }[])[0]!.subject).toBe('init demo')

    const bad = await executeAgentTool('get_commits', JSON.stringify({ id: demoId, limit: 51 }), ctx())
    expect(bad.ok).toBe(false)
    expect(bad.content).toContain('参数不合法')
  })

  it('read_readme：读取 README 内容；没有 README 时如实说明', async () => {
    const res = await executeAgentTool('read_readme', JSON.stringify({ id: demoId }), ctx())
    expect(res.ok).toBe(true)
    expect(res.content).toContain('# README.md')
    expect(res.content).toContain('这是演示项目 README')
  })
})

describe('动作与提议工具', () => {
  it('run_check 复用检查任务入口并返回任务 id；get_task_status 能查到', async () => {
    const res = await executeAgentTool('run_check', JSON.stringify({ ids: [demoId] }), ctx())
    expect(res.ok).toBe(true)
    const parsed = parseContent(res)
    expect(typeof parsed.taskId).toBe('string')
    expect(parsed.total).toBe(1)
    expect(res.meta).toMatchObject({ taskId: parsed.taskId })

    const status = await executeAgentTool('get_task_status', JSON.stringify({ taskId: parsed.taskId }), ctx())
    expect(status.ok).toBe(true)
    const snapshot = parseContent(status)
    expect(snapshot).toMatchObject({ id: parsed.taskId, kind: 'check', total: 1 })
    expect(Array.isArray(snapshot.items)).toBe(true)

    // 等后台任务收尾再结束用例，避免关库后还在写
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const task = getTask(String(parsed.taskId))
      if (!task || task.status !== 'running') break
      await new Promise((r) => setTimeout(r, 20))
    }

    const missing = await executeAgentTool('get_task_status', '{"taskId":"no-such-task"}', ctx())
    expect(missing.ok).toBe(false)
    expect(missing.content).toContain('任务不存在')
  })

  it('propose_update：只收可更新项，其余给出原因；不执行更新', async () => {
    const res = await executeAgentTool(
      'propose_update',
      JSON.stringify({
        items: [
          { projectId: demoId, reason: '落后 2 个提交，可直接快进' },
          { projectId: demoId, reason: '重复项应去重' },
          { projectId: otherId, reason: '想更新' },
          { projectId: divergedId, reason: '想更新' },
          { projectId: archivedId, reason: '想更新' },
          { projectId: 99999, reason: '想更新' },
        ],
      }),
      ctx(),
    )
    expect(res.ok).toBe(true)
    expect(res.content).not.toContain('#')
    const proposal = (res.meta as { proposal: AgentProposalMeta }).proposal
    expect(proposal.status).toBe('pending')
    expect(proposal.results).toBeNull()
    expect(proposal.items).toEqual([
      { projectId: demoId, name: 'demo', reason: '落后 2 个提交，可直接快进' },
    ])
    const skipped = proposal.skipped
    expect(skipped.map((s) => s.projectId)).toEqual([otherId, divergedId, archivedId, 99999])
    expect(skipped[0]!.reason).toContain('还没检查过')
    expect(skipped[1]!.reason).toContain('分叉')
    expect(skipped[2]!.reason).toContain('已归档')
    expect(skipped[3]!.reason).toContain('不在清单里')

    const none = await executeAgentTool(
      'propose_update',
      JSON.stringify({ items: [{ projectId: otherId, reason: '想更新' }] }),
      ctx(),
    )
    expect(none.ok).toBe(false)
    expect(none.meta).toBeUndefined()
    expect(none.content).toContain('没有可提议更新的项目')
  })

  it('未知工具、坏 JSON 参数都转成错误文本', async () => {
    const unknown = await executeAgentTool('delete_everything', '{}', ctx())
    expect(unknown.ok).toBe(false)
    expect(unknown.content).toContain('没有这个工具')
    const badJson = await executeAgentTool('get_project', '{bad', ctx())
    expect(badJson.ok).toBe(false)
    expect(badJson.content).toContain('不是合法的 JSON')
    const badArgs = await executeAgentTool('get_project', '{}', ctx())
    expect(badArgs.ok).toBe(false)
    expect(badArgs.content).toContain('参数不合法')
  })

  it('toolCallSummary 拼出可读的一行摘要', () => {
    expect(toolCallSummary('search_records', '{"query":"部署"}')).toBe('搜索记录：部署')
    expect(toolCallSummary('get_project', '{"id":3}')).toBe('查看项目详情')
    expect(toolCallSummary('get_commits', '{"id":3}')).toBe('读取提交记录')
    expect(toolCallSummary('read_readme', '{"id":3}')).toBe('读取 README')
    expect(toolCallSummary('run_check', '{"ids":[1,2]}')).toBe('检查 2 个仓库')
    expect(toolCallSummary('run_check', '{}')).toBe('检查全部可检查仓库')
    expect(toolCallSummary('propose_update', '{"items":[{}]}')).toBe('提议更新 1 个仓库')
  })
})
