/**
 * 设置这个资源的数据访问。
 *
 * `queryKeys.settings` 而不是字面量 `['settings']`：这个字面量以前在本文件出现
 * 两次、在 `ScanSection.tsx` 出现一次，而它的**根**又被项目那边的键表声明过
 * ——同一串名字四个来源，改一处其余静默失效。现在只有 `lib/queryKeys.ts` 一份。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { queryKeys } from '@/lib/queryKeys'

export interface Settings {
  gitTimeoutMs: number
  concurrency: number
  confirmThreshold: number
  readmeImages: boolean
  scanDirs: string[]
  /** README 图片白名单的用户附加清单（只加不减；内置清单始终在） */
  imageHosts: string[]
  /** Agent：OpenAI 兼容 Base URL（空串 = 未配置） */
  agentBaseUrl: string
  /** Agent API Key 是否已保存在服务端；GET 永不返回明文 Key */
  agentApiKeyConfigured: boolean
  /** Agent 模型名（空串 = 未配置） */
  agentModel: string
  /** 历史上下文预算（字符）；超出后丢弃最旧轮次 */
  agentContextChars: number
  /** 工具结果是否把本机绝对路径发给模型（默认开） */
  agentSharePaths: boolean
}

/** PATCH 允许的字段：Key 只在写入时出现（空串清除、非空替换、不传保留） */
export type SettingsPatch = Partial<Omit<Settings, 'agentApiKeyConfigured'>> & {
  agentApiKey?: string
}

export interface AgentConnectionTestResult {
  ok: boolean
  model?: string
  code?: string
  message?: string
}

export function useSettings() {
  return useQuery({
    queryKey: queryKeys.settings,
    queryFn: () => api.get<{ settings: Settings }>('/settings').then((r) => r.settings),
    staleTime: 60_000,
  })
}

export function useSaveSettings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (patch: SettingsPatch) =>
      api.patch<{ settings: Settings }>('/settings', patch).then((r) => r.settings),
    onSuccess: (settings) => {
      qc.setQueryData(queryKeys.settings, settings)
    },
  })
}

/** 测试连接：把当前草稿（或已保存配置）发给服务端做一次最小请求，不重试 */
export function testAgentConnection(input: {
  agentBaseUrl?: string
  agentApiKey?: string
  agentModel?: string
}): Promise<AgentConnectionTestResult> {
  return api.post<AgentConnectionTestResult>('/agent/test-connection', input)
}
