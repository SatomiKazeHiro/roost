import { z } from 'zod'
import {
  AGENT_CONTEXT_CHAR_BUDGET,
  AGENT_CONTEXT_CHAR_BUDGET_MAX,
  AGENT_CONTEXT_CHAR_BUDGET_MIN,
} from '@roost/core'
import type { DB } from '../db/index.ts'
import { clearStatusCache } from './git.ts'

const trimmed = z.string().trim()

/**
 * 设置项：超时 / 并发 / 扫描目录那几个参数。
 * 一张 key-value 表就够，不做正经的配置系统。
 */
export interface Settings {
  /** 单条 git 命令超时（毫秒） */
  gitTimeoutMs: number
  /** 跨仓库并发上限 */
  concurrency: number
  /**
   * 「一次加进来太多」的那道确认：扫目录后批量导入超过这个数时先问一句。
   *
   * **它曾经也管「批量检查」**（弹窗里那句「要对 N 个项目联网 fetch，确认吗」）。
   * 那个弹窗删掉之后（检查变成顶部刷新 / 每 :00/:30 一轮），只剩导入在用——
   * 所以别再按「检查前确认」去读它，那会让人以为它已经没人用。
   */
  confirmThreshold: number
  /**
   * README 图片代理：开 = 网络图片经本机服务端白名单代理后显示。
   *
   * 默认**关**——「打开一个仓库不向外部发任何请求」是这份软件的定位
   * （`docs/软件定位.md`），看图是用户显式让渡出去的隐私。代理本身也有闸：
   * 主机白名单、https only、大小/超时上限、落盘缓存（见 `lib/image-proxy.ts`）。
   */
  readmeImages: boolean
  /** 常用扫描目录，扫完不用再输路径 */
  scanDirs: string[]
  /**
   * README 图片白名单的**用户附加**清单：在内置主机（`lib/image-proxy.ts` 的
   * `ALLOWED_BASE_HOSTS`）之外额外放行的基础域名，每行一个、存为数组。
   * 只加不减——内置那份是安全骨架，这里扩它不拆它。
   */
  imageHosts: string[]
  /**
   * Agent 对话的 OpenAI 兼容 API 基础地址（不含 `/chat/completions`）。
   * 空串 = 未配置；配好前不能发消息。
   */
  agentBaseUrl: string
  /**
   * Agent 对话的 API Key。**只存本机 SQLite**：`GET /api/settings` 永不返回明文
   * （只给「已配置」标记），日志/诊断包按字段名打码；JSON 导出不含设置。
   */
  agentApiKey: string
  /** Agent 对话的模型名（用户自己填，不设预设名单） */
  agentModel: string
  /**
   * 发给模型的历史上下文预算（字符，默认 20 万）：从最新消息往前装，
   * 超出时丢弃最旧整轮并在系统提示注明省略了多少条；按模型上下文窗口调整。
   */
  agentContextChars: number
  /**
   * 发给模型的内容里是否带本机绝对路径（默认**开**：能区分同名项目、告知位置）。
   * 关闭后只留 id、名称、分类、标签、状态、记录、remote 的 host。
   */
  agentSharePaths: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  gitTimeoutMs: 120_000,
  concurrency: 4,
  confirmThreshold: 20,
  readmeImages: false,
  scanDirs: [],
  imageHosts: [],
  agentBaseUrl: '',
  agentApiKey: '',
  agentModel: '',
  agentContextChars: AGENT_CONTEXT_CHAR_BUDGET,
  agentSharePaths: true,
}

/** 主机条目的最低要求：不含协议 / 路径 / 空白——用户填的必须是「域名」这一格。 */
const HOST_ENTRY = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((h) => !/[\/:\s]/.test(h), { message: '只填域名本身：不带协议（https://）、路径或空格' })

/** Agent Base URL：空串 = 未配置；非空必须是 http(s) 完整地址。 */
function isValidBaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export const settingsSchema = z
  .object({
    gitTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    concurrency: z.number().int().min(1).max(16).optional(),
    confirmThreshold: z.number().int().min(1).max(200).optional(),
    readmeImages: z.boolean().optional(),
    scanDirs: z.array(trimmed.min(1).max(400)).max(50).optional(),
    imageHosts: z.array(HOST_ENTRY).max(50).optional(),
    agentBaseUrl: z
      .string()
      .trim()
      .max(500)
      .refine((v) => v === '' || isValidBaseUrl(v), {
        message: '只填 http:// 或 https:// 开头的完整地址',
      })
      .optional(),
    /** 不传 = 保留原 Key；空串 = 清除；非空 = 替换。 */
    agentApiKey: z.string().trim().max(1000).optional(),
    agentModel: z.string().trim().max(200).optional(),
    agentContextChars: z
      .number()
      .int()
      .min(AGENT_CONTEXT_CHAR_BUDGET_MIN)
      .max(AGENT_CONTEXT_CHAR_BUDGET_MAX)
      .optional(),
    agentSharePaths: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: '没有要改的设置' })

/**
 * 数值设置的合法区间。**与 `settingsSchema` 的边界必须一致** ——
 * 这里是读取侧的兜底，写入口在路由层。
 */
const RANGES = {
  gitTimeoutMs: { min: 1_000, max: 600_000 },
  concurrency: { min: 1, max: 16 },
  confirmThreshold: { min: 1, max: 200 },
  agentContextChars: {
    min: AGENT_CONTEXT_CHAR_BUDGET_MIN,
    max: AGENT_CONTEXT_CHAR_BUDGET_MAX,
  },
} as const

/** 把库里的数字夹到合法区间；非有限值退回默认值。 */
function clampNumber(key: keyof typeof RANGES, value: number, fallback: number): number {
  const { min, max } = RANGES[key]
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function readSettings(db: DB): Settings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as {
    key: string
    value: string
  }[]
  const stored = new Map(rows.map((r) => [r.key, r.value]))
  const out: Settings = { ...DEFAULT_SETTINGS }

  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const raw = stored.get(key)
    if (raw === undefined) continue
    const fallback = DEFAULT_SETTINGS[key]
    const bag = out as unknown as Record<string, unknown>
    if (typeof fallback === 'boolean') {
      bag[key] = raw === 'true'
    } else if (Array.isArray(fallback)) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (Array.isArray(parsed)) bag[key] = parsed.filter((v) => typeof v === 'string')
      } catch {
        // 存坏了就当没配过
      }
    } else if (typeof fallback === 'string') {
      const value = raw.trim()
      // 读侧也兜底：直连改库塞进非法地址时按未配置处理，绝不把请求发出去
      bag[key] = key === 'agentBaseUrl' && value !== '' && !isValidBaseUrl(value) ? '' : value
    } else {
      // 读取侧也夹一道：校验只在路由层，任何绕过路由的写入（直连 sqlite 改库、
      // 将来的迁移脚本）都能塞进 0 或负数，而 `gitTimeoutMs = 0` 会让**所有**
      // git 命令立刻超时。这里照 schema 的边界收口。
      bag[key] = clampNumber(key as keyof typeof RANGES, Number(raw), fallback as number)
    }
  }
  return out
}

/** 对外的设置视图：不含 `agentApiKey` 明文，只给「是否已配置」标记。 */
export type PublicSettings = Omit<Settings, 'agentApiKey'> & { agentApiKeyConfigured: boolean }

export function toPublicSettings(settings: Settings): PublicSettings {
  const { agentApiKey, ...rest } = settings
  return { ...rest, agentApiKeyConfigured: agentApiKey !== '' }
}

export function writeSettings(db: DB, patch: Partial<Settings>): Settings {
  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  db.transaction(() => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      stmt.run(key, Array.isArray(value) ? JSON.stringify(value) : String(value))
    }
  })()
  // 超时/并发变了，之前缓存的状态可能不对
  clearStatusCache()
  return readSettings(db)
}
