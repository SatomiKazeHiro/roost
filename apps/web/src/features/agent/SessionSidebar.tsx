import { useMemo, useState } from 'react'
import { Check, Loader2, Pencil, Plus, Search, Trash2, X } from 'lucide-react'
import type { AgentSessionListItem } from '@roost/core'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Button, ErrorNote } from '@/components/ui'
import { useProjects } from '@/features/projects/queries'
import { ApiError } from '@/lib/api'
import { useUiStore } from '@/store/ui'
import {
  deleteAgentSessionAction,
  loadAgentSessions,
  renameAgentSessionAction,
  useAgentStore,
} from './store'

/**
 * 会话列表栏：搜索 / 新建 / 切换 / 重命名 / 删除（永久，需确认）。
 * 列表按最近更新倒序（服务端排序，store 保持顺序）；按「今天 / 更早」分组；
 * 运行中的会话有指示；底部的仓库计数复用清单页同一份查询缓存。
 */
export function SessionSidebar({
  activeId,
  onSelect,
  onNewChat,
}: {
  activeId: number | null
  onSelect: (id: number) => void
  onNewChat: () => void
}) {
  const sessions = useAgentStore((s) => s.sessions)
  const status = useAgentStore((s) => s.sessionsStatus)
  const loadError = useAgentStore((s) => s.sessionsError)
  const activeRuns = useAgentStore((s) => s.activeRuns)
  const showArchived = useUiStore((s) => s.showArchived)
  const { data: projects } = useProjects({
    category: null,
    tag: null,
    q: '',
    includeArchived: showArchived ? '1' : undefined,
  })
  const [query, setQuery] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [savingRename, setSavingRename] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<AgentSessionListItem | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const filteredSessions = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (keyword === '') return sessions
    return sessions.filter((session) => session.title.toLowerCase().includes(keyword))
  }, [sessions, query])
  const groups = useMemo(() => groupSessionsByDay(filteredSessions), [filteredSessions])
  const readyCount = projects?.filter((project) => project.attention === 'ready').length ?? 0

  const startRename = (session: AgentSessionListItem) => {
    setEditingId(session.id)
    setEditTitle(session.title)
    setError(null)
  }

  const cancelRename = () => {
    setEditingId(null)
    setEditTitle('')
  }

  const commitRename = async () => {
    if (editingId === null || savingRename) return
    const title = editTitle.trim()
    if (title === '') {
      setError('标题不能为空')
      return
    }
    setSavingRename(true)
    setError(null)
    try {
      await renameAgentSessionAction(editingId, title)
      cancelRename()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '重命名失败')
    } finally {
      setSavingRename(false)
    }
  }

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      const id = pendingDelete.id
      await deleteAgentSessionAction(id)
      setPendingDelete(null)
      if (activeId === id) onSelect(-1)
    } catch (e) {
      setDeleteError(e instanceof ApiError ? e.message : '删除失败')
    } finally {
      setDeleting(false)
    }
  }

  const renderSession = (session: AgentSessionListItem) => {
    const active = session.id === activeId
    const running = activeRuns[session.id] !== undefined ? activeRuns[session.id] !== null : session.running
    if (editingId === session.id) {
      return (
        <div key={session.id} className="agent-session-edit">
          <input
            aria-label="会话标题"
            className="min-w-0 flex-1 rounded-[3px] border border-line bg-panel px-1.5 py-1 text-[12.5px] text-ink focus:border-accent focus:outline-none"
            value={editTitle}
            disabled={savingRename}
            autoFocus
            maxLength={100}
            onChange={(e) => setEditTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void commitRename()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                cancelRename()
              }
            }}
          />
          <button
            type="button"
            aria-label="保存重命名"
            title="保存"
            disabled={savingRename}
            onClick={() => void commitRename()}
            className="agent-icon-btn"
          >
            <Check size={14} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="取消重命名"
            title="取消"
            disabled={savingRename}
            onClick={cancelRename}
            className="agent-icon-btn"
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      )
    }
    return (
      <div
        key={session.id}
        className={`agent-session ${active ? 'agent-session-active' : ''}`}
      >
        <button
          type="button"
          className="agent-session-open"
          aria-current={active ? 'page' : undefined}
          onClick={() => onSelect(session.id)}
        >
          {running ? (
            <Loader2
              size={13}
              className="shrink-0 animate-spin text-accent"
              aria-label="运行中"
            />
          ) : null}
          <span className="truncate">{session.title}</span>
        </button>
        <div className="agent-session-actions">
          <button
            type="button"
            aria-label={`重命名会话 ${session.title}`}
            title="重命名"
            onClick={() => startRename(session)}
            className="agent-icon-btn"
          >
            <Pencil size={13} aria-hidden />
          </button>
          <button
            type="button"
            aria-label={`删除会话 ${session.title}`}
            title="删除"
            onClick={() => {
              setDeleteError(null)
              setPendingDelete(session)
            }}
            className="agent-icon-btn"
          >
            <Trash2 size={13} aria-hidden />
          </button>
        </div>
      </div>
    )
  }

  return (
    <aside className="agent-sidebar" aria-label="会话列表">
      <div className="agent-sidebar-head">
        <span className="agent-sidebar-title">
          对话<span className="agent-sidebar-count">{sessions.length}</span>
        </span>
        <button
          type="button"
          aria-label="新对话"
          title="新对话"
          onClick={onNewChat}
          className="agent-icon-btn"
        >
          <Plus size={15} aria-hidden />
        </button>
      </div>

      <div className="agent-session-search">
        <Search size={13} aria-hidden />
        <input
          aria-label="搜索会话"
          placeholder="搜索会话"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('')
          }}
        />
      </div>

      {error ? (
        <div className="px-3 pb-2">
          <ErrorNote message={error} />
        </div>
      ) : null}

      {status === 'error' && sessions.length === 0 ? (
        <div className="flex flex-col items-start gap-2 p-3">
          <ErrorNote message={loadError ?? '读不到会话列表'} />
          <Button size="sm" onClick={() => void loadAgentSessions()}>
            重试
          </Button>
        </div>
      ) : null}

      <div className="agent-sessions">
        {sessions.length === 0 && (status === 'loading' || status === 'idle') ? (
          <p className="px-3 py-2 text-[12.5px] text-ink-3">加载中…</p>
        ) : null}
        {sessions.length > 0 && filteredSessions.length === 0 ? (
          <p className="px-3 py-2 text-[12.5px] text-ink-3">没有匹配的会话</p>
        ) : null}
        {groups.map((group) => (
          <div key={group.label} className="agent-session-group">
            <div className="agent-session-group-label">{group.label}</div>
            {group.items.map(renderSession)}
          </div>
        ))}
      </div>

      {projects && projects.length > 0 ? (
        <div className="agent-sidebar-foot">
          <span>
            本地仓库 <span className="font-mono">{projects.length}</span>
          </span>
          <span className="agent-sidebar-foot-ok">
            可更新 <span className="font-mono">{readyCount}</span>
          </span>
        </div>
      ) : null}

      {pendingDelete ? (
        <ConfirmDialog
          title="删除会话"
          description={`「${pendingDelete.title}」和其中的全部消息会被永久删除，无法恢复。`}
          confirmText="删除"
          danger
          loading={deleting}
          onConfirm={() => void confirmDelete()}
          onClose={() => {
            if (!deleting) {
              setPendingDelete(null)
              setDeleteError(null)
            }
          }}
        >
          {deleteError ? <ErrorNote message={deleteError} /> : null}
        </ConfirmDialog>
      ) : null}
    </aside>
  )
}

function dayKey(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

function groupSessionsByDay(
  sessions: AgentSessionListItem[],
): { label: string; items: AgentSessionListItem[] }[] {
  const today = dayKey(new Date().toISOString())
  const todayItems: AgentSessionListItem[] = []
  const earlierItems: AgentSessionListItem[] = []
  for (const session of sessions) {
    if (dayKey(session.updatedAt) === today) todayItems.push(session)
    else earlierItems.push(session)
  }
  const groups: { label: string; items: AgentSessionListItem[] }[] = []
  if (todayItems.length > 0) groups.push({ label: '今天', items: todayItems })
  if (earlierItems.length > 0) groups.push({ label: '更早', items: earlierItems })
  return groups
}
