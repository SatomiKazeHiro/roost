import { z } from 'zod'
import {
  AGENT_README_MAX_BYTES,
  MAX_BATCH_IDS,
  type AgentProposalItem,
  type AgentProposalMeta,
  type AgentProposalSkipped,
} from '@roost/core'
import type { DB } from '../../db/index.ts'
import { readBaseline } from '../../repos/repo-state.ts'
import { getProject, listProjects } from '../../repos/projects.ts'
import { readReadme, repoFacts, repoLog } from '../git.ts'
import type { Settings } from '../settings.ts'
import { getTask } from '../tasks.ts'
import { checkUpdateCandidate } from '../update-eligibility.ts'
import { startCheckTask } from '../../routes/updates.ts'
import { truncateToolResult } from './context.ts'
import { pathForModel, remoteForModel, sharePathsEnabled } from './privacy.ts'
import type { AgentToolSpec } from './model.ts'

/**
 * Agent 的 8 个工具（docs/AGENT.md §4.2）。
 *
 * 权限边界在这里落实：读 / 检查类工具复用现有数据库查询与任务入口；
 * **没有任何直接执行 git 或直接执行更新的工具**——propose_update 只产出提议，
 * 执行永远由用户点击卡片触发现有 /api/updates/apply。
 */

export type AgentToolName =
  | 'list_projects'
  | 'get_project'
  | 'search_records'
  | 'get_commits'
  | 'read_readme'
  | 'run_check'
  | 'get_task_status'
  | 'propose_update'

export const AGENT_TOOL_NAMES: readonly AgentToolName[] = [
  'list_projects',
  'get_project',
  'search_records',
  'get_commits',
  'read_readme',
  'run_check',
  'get_task_status',
  'propose_update',
]

export interface AgentToolContext {
  db: DB
  settings: Settings
}

export interface AgentToolExecution {
  ok: boolean
  content: string
  /** 给界面/流程的附加信息（如 propose_update 的卡片清单） */
  meta?: Record<string, unknown>
}

function parseArgs<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw ?? {})
  if (!result.success) {
    const issue = result.error.issues[0]
    const path = issue?.path.join('.') ?? ''
    throw new Error(`参数不合法${path ? `（${path}）` : ''}：${issue?.message ?? '格式不对'}`)
  }
  return result.data
}

function compactJson(value: unknown): string {
  return JSON.stringify(value)
}

const listProjectsArgs = z.object({
  attention: z.enum(['unchecked', 'blocked', 'decide', 'ready', 'synced']).optional(),
  category: z.string().max(200).optional(),
  tag: z.string().max(100).optional(),
  q: z.string().max(200).optional(),
  includeArchived: z.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const idArgs = z.object({ id: z.coerce.number().int().positive() })
const searchArgs = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})
const commitsArgs = z.object({
  id: z.coerce.number().int().positive(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})
const runCheckArgs = z.object({
  ids: z.array(z.coerce.number().int().positive()).min(1).max(MAX_BATCH_IDS).optional(),
})
const taskArgs = z.object({ taskId: z.string().trim().min(1).max(200) })
const proposeArgs = z.object({
  items: z
    .array(
      z.object({
        projectId: z.coerce.number().int().positive(),
        reason: z.string().trim().min(1).max(300),
      }),
    )
    .min(1)
    .max(MAX_BATCH_IDS),
})

interface ToolDefinition extends AgentToolSpec {
  name: AgentToolName
  execute(rawArgs: unknown, ctx: AgentToolContext): Promise<AgentToolExecution>
}

const TOOLS: ToolDefinition[] = [
  {
    name: 'list_projects',
    description:
      '按条件列出仓库清单（精简字段：id、名称、分类、标签、attention、verdict、behind/ahead、检查时间、是否有记录）。可按行动分类 attention、分类、标签、关键词过滤，默认不含已归档项目。',
    parameters: {
      type: 'object',
      properties: {
        attention: {
          type: 'string',
          enum: ['unchecked', 'blocked', 'decide', 'ready', 'synced'],
          description:
            '行动分类：ready=可更新，blocked=不建议拉/待确认改写，decide=分叉需决定，unchecked=待检查，synced=已同步',
        },
        category: { type: 'string', description: '分类 key；传空串表示只看未分类' },
        tag: { type: 'string', description: '标签名' },
        q: { type: 'string', description: '按名称/记录/路径/远程地址做子串搜索' },
        includeArchived: { type: 'boolean', description: '是否包含已归档项目，默认 false' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回多少行，默认 50' },
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(listProjectsArgs, rawArgs)
      const share = sharePathsEnabled(ctx.settings)
      const projects = listProjects(ctx.db, {
        ...(args.category === undefined ? {} : { category: args.category }),
        ...(args.tag === undefined ? {} : { tag: args.tag }),
        ...(args.q === undefined ? {} : { q: args.q }),
        ...(args.attention === undefined ? {} : { attention: [args.attention] }),
        ...(args.includeArchived === undefined ? {} : { includeArchived: args.includeArchived }),
      })
      const limit = args.limit ?? 50
      const shown = projects.slice(0, limit)
      const items = shown.map((project) => {
        const latest = project.latestCheck
        return {
          id: project.id,
          name: project.name,
          category: project.category,
          tags: project.tags.map((t) => t.name),
          attention: project.attention,
          verdict: latest?.recommendation?.verdict ?? null,
          behind: latest?.recommendation?.behind ?? latest?.behindCount ?? null,
          ahead: latest?.recommendation?.ahead ?? latest?.aheadCount ?? null,
          checkedAt: latest?.checkedAt ?? null,
          hasRecord: project.record.trim() !== '',
          ...(share ? { path: project.path } : {}),
        }
      })
      return {
        ok: true,
        content: compactJson({
          total: projects.length,
          returned: items.length,
          truncated: projects.length > shown.length,
          projects: items,
        }),
      }
    },
  },
  {
    name: 'get_project',
    description:
      '读取单个仓库的详情：状态、最近一次检查结论与待拉提交、上游基线、待确认改写告警、最近一次尝试、项目记录全文、标签与 remote。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '项目 id' },
      },
      required: ['id'],
    },
    async execute(rawArgs, ctx) {
      const { id } = parseArgs(idArgs, rawArgs)
      const project = getProject(ctx.db, id)
      if (!project) throw new Error(`没有 id 为 ${id} 的项目`)
      const share = sharePathsEnabled(ctx.settings)
      const baseline = readBaseline(ctx.db, id)
      const latest = project.latestCheck
      const path = pathForModel(project.path, share)
      const detail = {
        id: project.id,
        name: project.name,
        category: project.category,
        tags: project.tags.map((t) => t.name),
        isOwn: project.isOwn,
        paused: project.paused ?? false,
        archived: project.archived ?? false,
        attention: project.attention,
        ...(path === null ? {} : { path }),
        remote: remoteForModel(project.remoteUrl, share),
        record: project.record,
        addedAt: project.addedAt,
        latestCheck: latest
          ? {
              checkedAt: latest.checkedAt,
              status: latest.status,
              verdict: latest.recommendation?.verdict ?? null,
              reason: latest.recommendation?.reason ?? null,
              canPull: latest.recommendation?.canPull ?? false,
              ahead: latest.recommendation?.ahead ?? latest.aheadCount,
              behind: latest.recommendation?.behind ?? latest.behindCount,
              incoming: latest.incoming,
            }
          : null,
        lastAttempt: project.lastAttempt,
        rewriteAlert: project.rewriteAlert ?? null,
        baseline,
      }
      return { ok: true, content: compactJson(detail) }
    },
  },
  {
    name: 'search_records',
    description: '在项目记录（备注）正文里做关键词子串检索，返回命中项目的 id、名称与命中片段。需要找“记录里提过某事的项目”时使用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词（子串，不区分英文大小写）' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回多少条，默认 20' },
      },
      required: ['query'],
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(searchArgs, rawArgs)
      const limit = args.limit ?? 20
      const escaped = args.query.replace(/[\\%_]/g, (ch) => `\\${ch}`)
      const pattern = `%${escaped}%`
      const totalRow = ctx.db
        .prepare(`SELECT COUNT(*) AS n FROM projects WHERE record LIKE @pattern ESCAPE '\\'`)
        .get({ pattern }) as { n: number }
      const rows = ctx.db
        .prepare(
          `SELECT p.id, p.name, p.record, p.category, COALESCE(pf.archived, 0) AS archived
           FROM projects p LEFT JOIN project_flags pf ON pf.project_id = p.id
           WHERE p.record LIKE @pattern ESCAPE '\\'
           ORDER BY p.name COLLATE NOCASE
           LIMIT @limit`,
        )
        .all({ pattern, limit }) as {
        id: number
        name: string
        record: string
        category: string
        archived: number
      }[]
      const needle = args.query.toLowerCase()
      const matches = rows.map((row) => {
        const text = row.record
        const index = text.toLowerCase().indexOf(needle)
        const start = Math.max(0, (index < 0 ? 0 : index) - 60)
        const end = Math.min(text.length, start + args.query.length + 180)
        const snippet =
          (start > 0 ? '…' : '') +
          text.slice(start, end).replace(/\s+/g, ' ') +
          (end < text.length ? '…' : '')
        return {
          id: row.id,
          name: row.name,
          category: row.category,
          archived: row.archived === 1,
          snippet,
        }
      })
      return {
        ok: true,
        content: compactJson({ total: totalRow.n, returned: matches.length, matches }),
      }
    },
  },
  {
    name: 'get_commits',
    description: '读取指定仓库当前分支最近的提交列表（默认 20 条，最多 50 条）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '项目 id' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '条数，默认 20，上限 50' },
      },
      required: ['id'],
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(commitsArgs, rawArgs)
      const project = getProject(ctx.db, args.id)
      if (!project) throw new Error(`没有 id 为 ${args.id} 的项目`)
      const facts = await repoFacts(project.path)
      if (facts.error) {
        throw new Error(
          facts.error.kind === 'missing'
            ? '目录不在了，读不到提交记录'
            : '这个目录不是 git 仓库，读不到提交记录',
        )
      }
      const branch = facts.branch ?? 'HEAD'
      let entries: Awaited<ReturnType<typeof repoLog>>
      try {
        entries = await repoLog(project.path, args.limit ?? 20, branch)
      } catch {
        throw new Error('读不到提交记录（仓库可能为空或损坏）')
      }
      const commits = entries.map((entry) => ({
        hash: entry.shortHash,
        subject: entry.subject,
        author: entry.authorName,
        date: entry.date,
      }))
      return {
        ok: true,
        content: compactJson({ projectId: project.id, branch, count: commits.length, commits }),
      }
    },
  },
  {
    name: 'read_readme',
    description: '读取指定仓库的 README（最多前 32KB）；用于了解项目用途、安装方式或用户询问项目内容时。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '项目 id' },
      },
      required: ['id'],
    },
    async execute(rawArgs, ctx) {
      const { id } = parseArgs(idArgs, rawArgs)
      const project = getProject(ctx.db, id)
      if (!project) throw new Error(`没有 id 为 ${id} 的项目`)
      const facts = await repoFacts(project.path)
      if (facts.error) {
        throw new Error(
          facts.error.kind === 'missing' ? '目录不在了，读不到 README' : '这个目录不是 git 仓库，读不到 README',
        )
      }
      let readme: Awaited<ReturnType<typeof readReadme>>
      try {
        readme = await readReadme(project.path, { maxBytes: AGENT_README_MAX_BYTES })
      } catch {
        throw new Error('读不到 README')
      }
      if (readme.file === null || readme.content === null) {
        return { ok: true, content: `项目 #${project.id}（${project.name}）没有可读的 README。` }
      }
      const note = readme.truncated
        ? `（已截断，原文件 ${readme.bytes} 字节）`
        : ''
      return {
        ok: true,
        content: `# ${readme.file}${note}\n\n${readme.content}`,
      }
    },
  },
  {
    name: 'run_check',
    description:
      '对指定仓库发起检查（fetch 远程引用并重算状态，只动 refs/remotes/*，不碰工作区）。返回任务 id；随后可用 get_task_status 查看进度。不传 ids 时检查所有可检查的仓库（跳过已归档与暂停自动检查的）。',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '要检查的项目 id 列表；不传表示按默认范围检查全部可检查仓库',
        },
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(runCheckArgs, rawArgs)
      const { task, skipped } = startCheckTask(ctx.db, args.ids)
      return {
        ok: true,
        content: compactJson({
          taskId: task.id,
          total: task.total,
          skipped: skipped.length,
          skippedReasons: skipped,
        }),
        meta: { taskId: task.id },
      }
    },
  },
  {
    name: 'get_task_status',
    description: '查看检查或更新任务的当前进度与逐项结果。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id（由 run_check 或更新卡片产生）' },
      },
      required: ['taskId'],
    },
    async execute(rawArgs, _ctx) {
      const { taskId } = parseArgs(taskArgs, rawArgs)
      const task = getTask(taskId)
      if (!task) throw new Error(`任务不存在或已过期：${taskId}`)
      const items = task.items.map((item) => {
        const result =
          item.result !== null && typeof item.result === 'object'
            ? (item.result as Record<string, unknown>)
            : null
        return {
          projectId: item.projectId,
          name: item.name,
          state: item.state,
          error: item.error ?? null,
          ...(result === null
            ? {}
            : {
                outcome: result.outcome ?? null,
                reason: result.reason ?? result.summary ?? null,
              }),
        }
      })
      return {
        ok: true,
        content: compactJson({
          id: task.id,
          kind: task.kind,
          status: task.status,
          total: task.total,
          done: task.done,
          cancelRequested: task.cancelRequested,
          summary: task.summary ?? null,
          error: task.error ?? null,
          items,
        }),
      }
    },
  },
  {
    name: 'propose_update',
    description:
      '生成待用户确认的更新清单卡片（只提议，绝不执行）。每个项目都要给出理由。不可执行的项目（未检查、分叉、待确认改写告警、已归档、已是最新等）会被排除并给出原因。',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '要提议更新的项目及理由',
          items: {
            type: 'object',
            properties: {
              projectId: { type: 'integer', description: '项目 id' },
              reason: { type: 'string', description: '为什么建议更新这个仓库（给用户看的简短理由）' },
            },
            required: ['projectId', 'reason'],
          },
        },
      },
      required: ['items'],
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(proposeArgs, rawArgs)
      const items: AgentProposalItem[] = []
      const skipped: AgentProposalSkipped[] = []
      const seen = new Set<number>()
      for (const requested of args.items) {
        if (seen.has(requested.projectId)) continue
        seen.add(requested.projectId)
        const check = checkUpdateCandidate(ctx.db, requested.projectId)
        if (check.executable && check.name !== null) {
          items.push({ projectId: requested.projectId, name: check.name, reason: requested.reason })
        } else {
          skipped.push({
            projectId: requested.projectId,
            name: check.name,
            reason: check.reason ?? '当前不可更新',
          })
        }
      }
      if (items.length === 0) {
        return {
          ok: false,
          content: `没有可提议更新的项目：${skipped.map((s) => `#${s.projectId}${s.name ? ` ${s.name}` : ''}（${s.reason}）`).join('；')}`,
        }
      }
      const proposal: AgentProposalMeta = {
        items,
        skipped,
        status: 'pending',
        results: null,
      }
      const content =
        `已生成待用户确认的更新清单：${items.length} 个可更新（${items.map((i) => `#${i.projectId} ${i.name}`).join('、')}）` +
        (skipped.length > 0
          ? `；另有 ${skipped.length} 个不可执行：${skipped.map((s) => `#${s.projectId}（${s.reason}）`).join('；')}`
          : '') +
        '。卡片会展示给用户；只有用户点击「更新这 N 个」后才会执行，现在还没有执行任何更新。'
      return { ok: true, content, meta: { proposal } }
    },
  },
]

/** 给模型的工具清单（OpenAI tools 参数用） */
export function listAgentToolSpecs(): AgentToolSpec[] {
  return TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters }))
}

export function hasAgentTool(name: string): name is AgentToolName {
  return TOOLS.some((tool) => tool.name === name)
}

/** 执行一个工具；任何参数/执行错误都转成 ok=false 的文本结果（由模型自行调整或如实告知）。 */
export async function executeAgentTool(
  name: string,
  rawArguments: string | Record<string, unknown> | undefined,
  ctx: AgentToolContext,
): Promise<AgentToolExecution> {
  const tool = TOOLS.find((item) => item.name === name)
  if (!tool) {
    return { ok: false, content: `没有这个工具：${name}。可用工具：${AGENT_TOOL_NAMES.join(', ')}` }
  }
  let args: unknown
  if (typeof rawArguments === 'string') {
    const trimmed = rawArguments.trim()
    if (trimmed === '') {
      args = {}
    } else {
      try {
        args = JSON.parse(trimmed)
      } catch {
        return { ok: false, content: '工具参数不是合法的 JSON。' }
      }
    }
  } else {
    args = rawArguments ?? {}
  }
  try {
    const execution = await tool.execute(args, ctx)
    return { ...execution, content: truncateToolResult(tool.name, execution.content) }
  } catch (err) {
    return {
      ok: false,
      content: `工具执行失败：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/** 工具步骤的一行摘要（界面折叠行用：工具名 + 关键参数） */
export function toolCallSummary(name: string, rawArguments: string | Record<string, unknown> | undefined): string {
  let args: Record<string, unknown> = {}
  if (typeof rawArguments === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawArguments)
      if (parsed !== null && typeof parsed === 'object') args = parsed as Record<string, unknown>
    } catch {
      // 参数坏了也给一个能读的标题
    }
  } else if (rawArguments) {
    args = rawArguments
  }

  switch (name) {
    case 'list_projects': {
      const parts: string[] = []
      if (typeof args.attention === 'string') parts.push(`attention=${args.attention}`)
      if (typeof args.category === 'string') parts.push(`分类=${args.category || '未分类'}`)
      if (typeof args.tag === 'string') parts.push(`标签=${args.tag}`)
      if (typeof args.q === 'string') parts.push(`关键词=${args.q}`)
      return parts.length > 0 ? `查询项目（${parts.join('，')}）` : '查询项目清单'
    }
    case 'get_project':
      return `查看项目 #${String(args.id ?? '?')}`
    case 'search_records':
      return `搜索记录：${String(args.query ?? '')}`
    case 'get_commits':
      return `读取提交 #${String(args.id ?? '?')}`
    case 'read_readme':
      return `读取 README #${String(args.id ?? '?')}`
    case 'run_check':
      return Array.isArray(args.ids)
        ? `检查 ${args.ids.length} 个仓库`
        : '检查全部可检查仓库'
    case 'get_task_status':
      return `查看任务状态 ${String(args.taskId ?? '')}`
    case 'propose_update':
      return Array.isArray(args.items)
        ? `提议更新 ${args.items.length} 个仓库`
        : '提议更新'
    default:
      return name
  }
}
