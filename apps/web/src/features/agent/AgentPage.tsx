import { useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { Bot, X } from 'lucide-react'
import { Button, ErrorNote } from '@/components/ui'
import { useSettings } from '@/features/settings/queries'
import { useUiStore } from '@/store/ui'
import { AgentComposer, Conversation } from './Conversation'
import { SessionSidebar } from './SessionSidebar'
import {
  clearAgentNotice,
  loadAgentSessionDetail,
  loadAgentSessions,
  readLastAgentSessionId,
  rememberAgentSession,
  setAgentNotice,
  startAgentConversationAction,
  useAgentStore,
} from './store'

/**
 * Agent 页面（/agent 与 /agent/:sessionId）。
 *
 * - 未配置（Base URL 或模型名为空）：只显示引导页 + 「去设置」，不能发消息；
 * - 已配置：左会话列表 + 右消息区/输入区；切换到清单页不中断后台流
 *   （SSE 流由 store 的模块级管理持有，不随组件卸载关闭）；
 * - 进入 /agent 自动打开上次的会话；没有会话时直接显示新对话输入区，
 *   发出首条消息后才创建会话并出现在左侧列表；
 * - /agent?new=1 表示显式新建对话，不自动跳回旧会话。
 */
export function AgentPage() {
  const { data: settings, isPending, error } = useSettings()
  const openSettings = useUiStore((s) => s.openSettings)

  if (isPending) {
    return <p className="p-5 font-mono text-[12px] text-ink-3">…</p>
  }
  if (error) {
    return (
      <div className="p-5">
        <ErrorNote message="读不到设置。" />
      </div>
    )
  }
  const configured =
    settings !== undefined &&
    settings.agentBaseUrl.trim() !== '' &&
    settings.agentModel.trim() !== ''

  if (!configured) {
    return <AgentGuide onOpenSettings={openSettings} />
  }
  return <AgentWorkspace contextBudget={settings.agentContextChars} />
}

function AgentGuide({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <div className="agent-guide">
      <div className="agent-guide-card">
        <div className="flex items-center gap-2">
          <Bot size={20} className="text-accent" aria-hidden />
          <h1 className="text-[17px] font-semibold text-ink">Roost Agent</h1>
        </div>
        <p className="mt-3 text-[13px] leading-[1.7] text-ink-2">
          用对话的方式查看本机仓库状态、解释更新建议、按备注找项目。
          它不会改判决，也不会绕过确认直接更新仓库。
        </p>
        <div className="mt-4 rounded-[4px] border border-line bg-panel px-4 py-3 text-[13px] leading-[1.7] text-ink-2">
          <p className="font-medium text-ink">使用前需要先配置模型（BYOK）</p>
          <ul className="mt-1.5 list-disc pl-5">
            <li>
              在「设置 → Agent 对话」里填写 <span className="font-mono text-ink">Base URL</span>、
              <span className="font-mono text-ink"> API Key</span> 和{' '}
              <span className="font-mono text-ink">模型名</span>（OpenAI 兼容，需支持 tool calling），
              可以先点「测试连接」。
            </li>
            <li>
              只有你在 Agent 里发送消息时才会调用模型服务；不做后台自动巡检、不主动推送。
            </li>
            <li>
              发送给模型的是你的问题、相关仓库信息与工具结果；不会发送设置、API Key 或扫描目录。
              remote 里的账号与 token 会先被剥掉。
            </li>
          </ul>
        </div>
        <div className="mt-5">
          <Button variant="primary" onClick={onOpenSettings}>
            去设置
          </Button>
        </div>
      </div>
    </div>
  )
}

function AgentWorkspace({ contextBudget }: { contextBudget?: number }) {
  const { sessionId: rawSessionId } = useParams<{ sessionId?: string }>()
  const [searchParams] = useSearchParams()
  const isNewDraft = searchParams.get('new') === '1'
  const navigate = useNavigate()
  const parsed = rawSessionId === undefined ? null : Number(rawSessionId)
  const validId = parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null
  const invalidId = rawSessionId !== undefined && validId === null

  const sessions = useAgentStore((s) => s.sessions)
  const sessionsStatus = useAgentStore((s) => s.sessionsStatus)
  const sessionsError = useAgentStore((s) => s.sessionsError)
  const notice = useAgentStore((s) => s.notice)
  const missing = useAgentStore((s) =>
    validId !== null ? s.missingSessions[validId] === true : false,
  )

  useEffect(() => {
    void loadAgentSessions()
  }, [])

  useEffect(() => {
    if (validId === null) return
    rememberAgentSession(validId)
    void loadAgentSessionDetail(validId)
  }, [validId])

  // 进入 /agent：优先打开上次的会话；记录不在了就提示并回退到最近的会话
  useEffect(() => {
    if (sessionsStatus !== 'ready' || rawSessionId !== undefined || isNewDraft) return
    const remembered = readLastAgentSessionId()
    const latest = sessions[0]
    if (remembered !== null) {
      if (sessions.some((s) => s.id === remembered)) {
        navigate(`/agent/${remembered}`, { replace: true })
        return
      }
      rememberAgentSession(null)
      setAgentNotice('上次打开的会话已经不在了（可能已被删除）。')
      if (latest) navigate(`/agent/${latest.id}`, { replace: true })
      return
    }
    if (latest) navigate(`/agent/${latest.id}`, { replace: true })
  }, [sessionsStatus, sessions, rawSessionId, isNewDraft, navigate])

  // 地址里的会话已不存在（404）：store 已提示，回到 /agent 重新选择
  useEffect(() => {
    if (missing && validId !== null) navigate('/agent', { replace: true })
  }, [missing, validId, navigate])

  // 地址里的会话编号不合法
  useEffect(() => {
    if (!invalidId) return
    setAgentNotice('地址里的会话编号不对。')
    navigate('/agent', { replace: true })
  }, [invalidId, navigate])

  const fullLanding =
    validId === null && sessionsStatus === 'ready' && sessions.length === 0
  const showLanding =
    validId === null &&
    (isNewDraft || (sessionsStatus === 'ready' && sessions.length === 0))
  const openNewChat = () => navigate('/agent?new=1')
  const openSession = (sessionId: number) => navigate(`/agent/${sessionId}`, { replace: true })

  const main =
    validId !== null ? (
      <Conversation sessionId={validId} contextBudget={contextBudget} />
    ) : sessionsStatus === 'error' ? (
      <div className="flex h-full items-center justify-center p-6">
        <div className="flex flex-col items-center gap-2">
          <ErrorNote message={sessionsError ?? '读不到会话列表'} />
          <Button size="sm" onClick={() => void loadAgentSessions()}>
            重试
          </Button>
        </div>
      </div>
    ) : showLanding ? (
      <NewChatLanding onStarted={openSession} />
    ) : (
      <div className="agent-main">
        <p className="p-5 font-mono text-[12px] text-ink-3">…</p>
      </div>
    )

  return (
    <div className="agent-page">
      {notice ? (
        <div className="agent-notice" role="status">
          <span>{notice}</span>
          <button
            type="button"
            aria-label="关闭提示"
            title="关闭"
            onClick={clearAgentNotice}
            className="agent-icon-btn"
          >
            <X size={13} aria-hidden />
          </button>
        </div>
      ) : null}
      {fullLanding ? (
        <NewChatLanding onStarted={openSession} />
      ) : (
        <div className="agent">
          <SessionSidebar
            activeId={validId}
            onSelect={(id) => navigate(id <= 0 ? '/agent' : `/agent/${id}`)}
            onNewChat={openNewChat}
          />
          {main}
        </div>
      )}
    </div>
  )
}

function NewChatLanding({ onStarted }: { onStarted: (sessionId: number) => void }) {
  const [error, setError] = useState<string | null>(null)

  const send = async (content: string): Promise<boolean> => {
    setError(null)
    const result = await startAgentConversationAction(content)
    if (!result.ok) {
      setError(result.error)
      return false
    }
    onStarted(result.sessionId)
    return true
  }

  return (
    <div className="agent-landing">
      <div className="agent-landing-inner">
        <div className="agent-landing-head">
          <Bot size={22} className="text-accent" aria-hidden />
          <h1>有什么可以帮你？</h1>
          <p>可以问仓库状态、找相关项目，或让我检查更新。</p>
        </div>
        {error ? <ErrorNote message={error} /> : null}
        <div className="agent-landing-composer">
          <AgentComposer
            running={false}
            onSend={send}
            placeholder="问点什么，比如：哪些仓库推荐更新？"
          />
        </div>
      </div>
    </div>
  )
}
