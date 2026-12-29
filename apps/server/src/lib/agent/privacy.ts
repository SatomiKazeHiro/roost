import type { Settings } from '../settings.ts'

/**
 * Agent 隐私边界（docs/AGENT.md §2）：发给模型的内容在离开本机前统一在这里处理。
 *
 * 现有 `remote_url` 原样存储在库里；这里只处理「发送给模型的那一份」：
 * - 无论「发送本机路径」开关如何，remote URL 都先剥掉 userinfo 与 query 里的
 *   token/key/secret/... 参数；
 * - 开关关闭时，绝对路径一律省略，remote 只保留 host。
 */

/** 查询参数名命中这些词的，直接删掉（不去改值，避免「打码后仍能看出长度」之外再泄露片段）。 */
const SENSITIVE_QUERY_RE = /(?:token|key|secret|password|passwd|auth|sig|signature|credential)/i

/**
 * 去掉 remote URL 里的凭据：
 * - 标准 URL（https://user:pass@host/x?token=...）→ 清空 username/password、删敏感 query；
 * - SCP 风格（git@github.com:org/repo.git）→ 去掉 `user@`；
 * - 其它字符串 → 去掉 `//user:pass@` 这种内嵌 userinfo。
 */
export function sanitizeRemoteUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const value = raw.trim()
  if (value === '') return null

  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    for (const key of Array.from(url.searchParams.keys())) {
      if (SENSITIVE_QUERY_RE.test(key)) url.searchParams.delete(key)
    }
    return url.toString()
  } catch {
    // 不是标准 URL：先处理 `//user:pass@` 片段，再处理开头的 `user@`
    const withoutEmbedded = value.replace(/\/\/[^/@\s]+@/g, '//')
    return withoutEmbedded.replace(/^[^@/\s]+@/, '')
  }
}

/** 取 remote 的主机部分（隐私开关关闭时只给这个）；取不到返回 null。 */
export function remoteHost(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const value = raw.trim()
  if (value === '') return null
  try {
    const url = new URL(value)
    return url.host || null
  } catch {
    const sanitized = sanitizeRemoteUrl(value)
    if (sanitized === null) return null
    // SCP 风格：github.com:org/repo.git
    const scp = /^([^/:]+):/
    const match = scp.exec(sanitized)
    return match?.[1] ?? null
  }
}

/** 发给模型的 remote：开 = 去凭据的 URL；关 = 只留 host。 */
export function remoteForModel(raw: string | null | undefined, sharePaths: boolean): string | null {
  if (!sharePaths) return remoteHost(raw)
  return sanitizeRemoteUrl(raw)
}

/** 发给模型的路径：开关关闭时一律省略（返回 null）。 */
export function pathForModel(path: string | null | undefined, sharePaths: boolean): string | null {
  if (!sharePaths) return null
  if (path === null || path === undefined) return null
  return path
}

/** 是否允许把本机路径发给模型（读取设置中的开关，默认允许）。 */
export function sharePathsEnabled(settings: Pick<Settings, 'agentSharePaths'>): boolean {
  return settings.agentSharePaths !== false
}
