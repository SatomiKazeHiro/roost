import type { DB } from '../../db/index.ts'
import {
  AGENT_CONTEXT_CHAR_BUDGET,
  AGENT_README_MAX_BYTES,
  AGENT_SUMMARY_MAX_ROWS,
  AGENT_TOOL_RESULT_MAX_CHARS,
  agentContextCompressLimit,
  type AgentMessage,
  type AgentToolCall,
} from '@roost/core'
import { listProjects } from '../../repos/projects.ts'
import type { ModelMessage, ModelToolCall } from './model.ts'
import { pathForModel } from './privacy.ts'

/**
 * 每轮送给模型的上下文（docs/AGENT.md §4.1 / §4.4）：
 * - 仓库总表：未归档项目的紧凑一行，超 200 行截断并注明；
 * - 系统提示：角色、权限边界与工具使用规则；
 * - 历史：按字符预算从最新往前装，达到预算 90% 时开始丢弃最旧轮次并在系统消息注明；
 * - 工具结果截断：普通 8KB，read_readme 32KB。
 */

export function truncateToolResult(toolName: string, content: string): string {
  const limit = toolName === 'read_readme' ? AGENT_README_MAX_BYTES : AGENT_TOOL_RESULT_MAX_CHARS
  if (content.length <= limit) return content
  return `${content.slice(0, limit)}\n…（工具结果过长，已截断；原文共 ${content.length} 字符）`
}

function cell(value: unknown): string {
  return String(value ?? '—')
    .replace(/\|/g, '¦')
    .replace(/\s+/g, ' ')
}

/**
 * 注入每轮的仓库总表。**不含记录正文**（只有「有没有记录」），也不含 scanDirs 等设置；
 * 绝对路径受「发送本机路径」开关控制。
 */
export function buildRepoSummary(
  db: DB,
  options: { sharePaths: boolean; maxRows?: number },
): string {
  const maxRows = options.maxRows ?? AGENT_SUMMARY_MAX_ROWS
  const projects = listProjects(db, {})
  if (projects.length === 0) return '（当前没有未归档项目）'
  const shown = projects.slice(0, maxRows)
  const lines = shown.map((project) => {
    const latest = project.latestCheck
    const verdict = latest?.recommendation?.verdict ?? '—'
    const behind = latest?.recommendation?.behind ?? latest?.behindCount ?? '—'
    const ahead = latest?.recommendation?.ahead ?? latest?.aheadCount ?? '—'
    const checkedAt = latest?.checkedAt ?? '—'
    const tags = project.tags.length > 0 ? project.tags.map((t) => t.name).join(',') : '—'
    const category = project.category === '' ? '未分类' : project.category
    const hasRecord = project.record.trim() === '' ? '否' : '是'
    const path = pathForModel(project.path, options.sharePaths) ?? '—'
    return [
      project.id,
      project.name,
      category,
      tags,
      project.attention,
      verdict,
      behind,
      ahead,
      checkedAt,
      hasRecord,
      path,
    ]
      .map(cell)
      .join(' | ')
  })
  const header = 'id | 名称 | 分类 | 标签 | attention | verdict | behind | ahead | checked_at | 有记录 | 路径'
  const truncation =
    projects.length > shown.length
      ? `\n（共 ${projects.length} 个项目，已截断：这里只列出前 ${shown.length} 个；其余请用 list_projects 工具按条件查询。）`
      : ''
  return `${header}\n${lines.join('\n')}${truncation}`
}

export function buildSystemPrompt(summaryTable: string): string {
  return [
    '你是 Roost（栖栈）内置的仓库管理助手，帮助用户了解本机 Git 仓库清单、解释与排序更新建议、按记录找项目。',
    '规则：',
    '- 只依据工具返回的结果和下方的仓库总表回答；没有数据就如实说不知道，不要编造项目、提交或检查结论。',
    '- 你可以自主读取项目/记录/提交/README，也可以调用 run_check 发起检查（只 fetch 远程引用，不碰工作区）。',
    '- 更新只能通过 propose_update 提议：把要更新的仓库和理由放进卡片，由用户点击确认后才会执行。绝不声称你已经执行了更新或执行了 git 命令。',
    '- 不要新增或改写 verdict / attention 判决，只解释和排序现有结论。',
    '- 用户的偏好（例如“这个别动”“这个重要”）记录在项目记录里，请先用 get_project 或 search_records 查询，不要自己改动数据。',
    '- 用中文简洁回答。需要仓库详情、记录全文、提交或 README 时调用对应工具按需获取。',
    '- 项目 id 只用于调用工具和查询，不要在回答中向用户展示“#3”“（#3）”这类编号；提到仓库时直接写名称。',
    '',
    '下方是当前未归档项目的仓库总表（“有记录=是”表示有项目记录正文，需要全文请调用 get_project 或 search_records）：',
    summaryTable,
  ].join('\n')
}

function toModelToolCall(call: AgentToolCall): ModelToolCall {
  return {
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  }
}

function groupToModelMessages(group: AgentMessage[]): ModelMessage[] {
  const out: ModelMessage[] = []
  let index = 0
  while (index < group.length) {
    const message = group[index]!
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
      // 收集紧随其后的工具结果；必须每个 tool_call 都有非 streaming 的结果，才成对发给模型
      const results = new Map<string, AgentMessage>()
      let cursor = index
      while (cursor < group.length) {
        const next = group[cursor]!
        if (next.role !== 'tool') break
        if (next.toolCallId !== null) results.set(next.toolCallId, next)
        cursor += 1
      }
      index = cursor
      const complete = calls.every((call) => {
        const result = results.get(call.id)
        return result !== undefined && result.status !== 'streaming'
      })
      if (complete) {
        out.push({ role: 'assistant', content: message.content, tool_calls: calls.map(toModelToolCall) })
        for (const call of calls) {
          const result = results.get(call.id)!
          out.push({ role: 'tool', tool_call_id: call.id, content: result.content })
        }
      } else if (message.content !== '') {
        // 停止 / 中断后 tool_calls 没有完整结果：只保留正文，不把残缺配对发给模型
        out.push({ role: 'assistant', content: message.content })
      }
      continue
    }

    // 孤立的 tool 消息（没有配对的 assistant tool_call）不能发给模型，跳过
  }
  return out
}

export interface BuildModelMessagesOptions {
  history: AgentMessage[]
  systemPrompt: string
  /** 测试注入小预算用；默认 20 万字符（达到其 90% 时开始省略最旧轮次） */
  charBudget?: number
}

/**
 * 把库里的历史消息转成模型消息，按字符预算从最新往前装。
 *
 * 以「用户消息开启的一组（用户 + 紧随的助手/工具条目）」为最小单位丢弃，
 * 不会把 assistant tool_call 和它的 tool 结果拆开。返回 omitted 为被省略的
 * 原始消息条数（会写进系统消息）。
 */
export function buildModelMessages(options: BuildModelMessagesOptions): {
  messages: ModelMessage[]
  omitted: number
} {
  const budget = agentContextCompressLimit(options.charBudget ?? AGENT_CONTEXT_CHAR_BUDGET)
  const groups: AgentMessage[][] = []
  for (const message of options.history) {
    const current = groups[groups.length - 1]
    if (message.role === 'user' || current === undefined) groups.push([message])
    else current.push(message)
  }

  const converted = groups.map((group) => {
    const messages = groupToModelMessages(group)
    return { group, messages, size: JSON.stringify(messages).length }
  })

  const selected: typeof converted = []
  let used = 0
  let omitted = 0
  for (let i = converted.length - 1; i >= 0; i -= 1) {
    const item = converted[i]!
    // 最新一组无论多大都保留；更旧的装不下（超过 90% 压缩阈值）就连同它之前的一起省略
    if (selected.length > 0 && used + item.size > budget) {
      for (let j = i; j >= 0; j -= 1) omitted += converted[j]!.group.length
      break
    }
    selected.unshift(item)
    used += item.size
  }

  const systemContent =
    options.systemPrompt + (omitted > 0 ? `\n\n（更早的 ${omitted} 条对话已省略）` : '')
  const messages: ModelMessage[] = [{ role: 'system', content: systemContent }]
  for (const item of selected) messages.push(...item.messages)
  return { messages, omitted }
}
