import { useEffect, useState } from 'react'
import {
  AGENT_CONTEXT_CHAR_BUDGET,
  AGENT_CONTEXT_CHAR_BUDGET_MAX,
  AGENT_CONTEXT_CHAR_BUDGET_MIN,
} from '@roost/core'
import { Button, ErrorNote, Input } from '@/components/ui'
import { ApiError } from '@/lib/api'
import { SettingRow } from './SettingRow'
import {
  testAgentConnection,
  useSaveSettings,
  useSettings,
  type AgentConnectionTestResult,
  type SettingsPatch,
} from './queries'

/**
 * Agent 设置：一份激活配置（OpenAI 兼容 /chat/completions + tool calling）。
 *
 * 只在用户发消息时联网；API Key 存在本机设置表里，GET /api/settings 只回
 * 「已配置」标记，本界面也永不回显明文 Key（输入框默认为空，留空不改）。
 */
export function AgentSection() {
  const { data: settings, isPending, error } = useSettings()
  const save = useSaveSettings()
  const [banner, setBanner] = useState<string | null>(null)
  const [baseUrlDraft, setBaseUrlDraft] = useState('')
  const [modelDraft, setModelDraft] = useState('')
  const [contextDraft, setContextDraft] = useState('')
  const [keyDraft, setKeyDraft] = useState('')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<AgentConnectionTestResult | null>(null)

  const savedBaseUrl = settings?.agentBaseUrl ?? ''
  const savedModel = settings?.agentModel ?? ''
  const savedContext = settings?.agentContextChars ?? AGENT_CONTEXT_CHAR_BUDGET
  const keyConfigured = settings?.agentApiKeyConfigured === true
  const sharePaths = settings?.agentSharePaths ?? true

  // 服务端值变化（首次加载 / 保存成功 / 别处修改）时同步草稿
  useEffect(() => {
    setBaseUrlDraft(savedBaseUrl)
  }, [savedBaseUrl])
  useEffect(() => {
    setModelDraft(savedModel)
  }, [savedModel])
  useEffect(() => {
    setContextDraft(String(savedContext))
  }, [savedContext])

  if (error) {
    return (
      <div className="mt-3">
        <ErrorNote message="读不到设置。" />
      </div>
    )
  }
  if (isPending || !settings) {
    return <p className="font-mono text-[12px] text-ink-3">…</p>
  }

  const commit = async (patch: SettingsPatch, onSuccess?: () => void) => {
    setBanner(null)
    try {
      await save.mutateAsync(patch)
      onSuccess?.()
    } catch (e) {
      setBanner(e instanceof ApiError ? e.message : '保存失败')
    }
  }

  const commitBaseUrl = () => {
    const next = baseUrlDraft.trim()
    if (next === savedBaseUrl) return
    void commit({ agentBaseUrl: next })
  }

  const commitModel = () => {
    const next = modelDraft.trim()
    if (next === savedModel) return
    void commit({ agentModel: next })
  }

  const commitContext = () => {
    const raw = contextDraft.trim()
    if (raw === '') {
      setContextDraft(String(savedContext))
      return
    }
    const next = Number(raw)
    if (!Number.isInteger(next)) {
      setBanner('上下文预算需要填写整数（字符）')
      return
    }
    if (next < AGENT_CONTEXT_CHAR_BUDGET_MIN || next > AGENT_CONTEXT_CHAR_BUDGET_MAX) {
      setBanner(
        `上下文预算需在 ${AGENT_CONTEXT_CHAR_BUDGET_MIN}–${AGENT_CONTEXT_CHAR_BUDGET_MAX} 字符之间`,
      )
      return
    }
    if (next === savedContext) return
    void commit({ agentContextChars: next })
  }

  const commitKey = () => {
    const next = keyDraft.trim()
    if (next === '') return
    void commit({ agentApiKey: next }, () => setKeyDraft(''))
  }

  const clearKey = () => {
    void commit({ agentApiKey: '' }, () => setKeyDraft(''))
  }

  const runTest = async () => {
    setBanner(null)
    setTestResult(null)
    setTesting(true)
    try {
      const result = await testAgentConnection({
        ...(baseUrlDraft.trim() === '' ? {} : { agentBaseUrl: baseUrlDraft.trim() }),
        ...(modelDraft.trim() === '' ? {} : { agentModel: modelDraft.trim() }),
        ...(keyDraft.trim() === '' ? {} : { agentApiKey: keyDraft.trim() }),
      })
      setTestResult(result)
    } catch (e) {
      setTestResult({ ok: false, code: 'network', message: e instanceof ApiError ? e.message : '测试失败' })
    } finally {
      setTesting(false)
    }
  }

  return (
    <>
      {banner ? (
        <div className="px-4 pt-3">
          <ErrorNote message={banner} />
        </div>
      ) : null}
      {testResult ? (
        <div className="px-4 pt-3">
          {testResult.ok ? (
            <p role="status" className="border-l-2 border-signal-ok bg-panel px-3 py-2 text-[13px] text-signal-ok">
              连接成功：模型 {testResult.model ?? savedModel} 可用。
            </p>
          ) : (
            <ErrorNote message={testResult.message ?? '连接失败'} />
          )}
        </div>
      ) : null}

      <SettingRow
        name="Base URL"
        desc="OpenAI 兼容接口地址（会拼接 /chat/completions）"
        note="如 https://your-provider.example/v1"
      >
        <Input
          aria-label="Base URL"
          className="w-64"
          placeholder="https://your-provider.example/v1"
          value={baseUrlDraft}
          disabled={save.isPending}
          onChange={(e) => setBaseUrlDraft(e.target.value)}
          onBlur={commitBaseUrl}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitBaseUrl()
            }
          }}
        />
      </SettingRow>

      <SettingRow
        name="API Key"
        desc="只保存在本机；GET 不回显明文，留空不修改"
        note={keyConfigured ? '已配置' : '未配置'}
      >
        <div className="flex items-center gap-2">
          <Input
            aria-label="API Key"
            type="password"
            autoComplete="off"
            className="w-40"
            placeholder={keyConfigured ? '输入新值以替换' : '本地服务可留空'}
            value={keyDraft}
            disabled={save.isPending}
            onChange={(e) => setKeyDraft(e.target.value)}
            onBlur={commitKey}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitKey()
              }
            }}
          />
          {keyConfigured ? (
            <Button size="sm" disabled={save.isPending} onClick={clearKey}>
              清除
            </Button>
          ) : null}
        </div>
      </SettingRow>

      <SettingRow name="模型名" desc="填写支持 tool calling 的模型" note="如 gpt-4o-mini">
        <Input
          aria-label="模型名"
          className="w-64"
          placeholder="gpt-4o-mini"
          value={modelDraft}
          disabled={save.isPending}
          onChange={(e) => setModelDraft(e.target.value)}
          onBlur={commitModel}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitModel()
            }
          }}
        />
      </SettingRow>

      <SettingRow
        name="上下文预算"
        desc="发给模型的历史消息字符预算；达到 90% 时开始丢弃最旧整轮并在系统提示注明省略"
        note={`默认 ${AGENT_CONTEXT_CHAR_BUDGET} 字符；32K 模型建议 ≤80000，128K 模型建议 ≤160000–200000，最大 ${AGENT_CONTEXT_CHAR_BUDGET_MAX}`}
      >
        <Input
          aria-label="上下文预算（字符）"
          type="number"
          min={AGENT_CONTEXT_CHAR_BUDGET_MIN}
          max={AGENT_CONTEXT_CHAR_BUDGET_MAX}
          step={10000}
          className="w-40"
          placeholder={String(AGENT_CONTEXT_CHAR_BUDGET)}
          value={contextDraft}
          disabled={save.isPending}
          onChange={(e) => setContextDraft(e.target.value)}
          onBlur={commitContext}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitContext()
            }
          }}
        />
      </SettingRow>

      <SettingRow
        name="发送本机路径"
        desc="关闭后工具结果只发 id / 名称 / 分类 / 标签 / 状态 / 记录与 remote 的 host 部分"
        note="默认开；remote 里的账号与 token 无论开关都会剥掉"
      >
        <label className="inline-flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            aria-label="发送本机路径"
            checked={sharePaths}
            disabled={save.isPending}
            onChange={(e) =>
              void commit(
                { agentSharePaths: e.target.checked },
                () => setTestResult(null),
              )
            }
            className="list-check"
          />
          <span className="text-[13px] text-ink">{sharePaths ? '发送' : '不发送'}</span>
        </label>
      </SettingRow>

      <SettingRow
        name="测试连接"
        desc="发一次最小请求，只回报连通 / 鉴权 / 模型名等结果；不重试"
      >
        <Button size="sm" disabled={testing || save.isPending} onClick={() => void runTest()}>
          {testing ? '测试中…' : '测试连接'}
        </Button>
      </SettingRow>
    </>
  )
}
