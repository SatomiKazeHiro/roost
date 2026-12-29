import { useEffect, useId, useRef, useState } from 'react'
import { AGENT_CONTEXT_COMPRESS_PERCENT } from '@roost/core'
import { describeAgentContextUsage, type AgentContextUsage } from './contextUsage'

const WARN_PERCENT = 80

/** 发送按钮左侧的上下文占用圆环：点击展开详情面板，悬停也能看到省略提示。 */
export function ContextRing({ usage }: { usage: AgentContextUsage }) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLSpanElement>(null)
  const panelId = useId()
  const radius = 7
  const circumference = 2 * Math.PI * radius
  const dash = (usage.percent / 100) * circumference
  const level =
    usage.overflow || usage.percent >= AGENT_CONTEXT_COMPRESS_PERCENT
      ? 'danger'
      : usage.percent >= WARN_PERCENT
        ? 'warn'
        : 'normal'
  const label = `上下文占用 ${usage.percent}%${usage.overflow ? '，已超出上限' : ''}`
  const description = describeAgentContextUsage(usage)
  const remaining = Math.max(0, usage.compressThresholdChars - usage.totalChars)
  const stateText = usage.overflow
    ? usage.omittedMessages > 0
      ? `下一轮会省略最早的 ${usage.omittedMessages} 条消息，预计实际装入约 ${formatCount(usage.usedChars)} 字符。`
      : `最新一轮已超过压缩阈值，仍会保留；预计实际装入约 ${formatCount(usage.usedChars)} 字符。`
    : usage.percent >= WARN_PERCENT
      ? `已接近压缩阈值，还有 ${formatCount(remaining)} 字符；达到 ${AGENT_CONTEXT_COMPRESS_PERCENT}% 后会从最早一轮开始省略。`
      : `距离压缩阈值还有 ${formatCount(remaining)} 字符；达到后会从最早一轮开始省略。`

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <span className="agent-context-anchor" ref={anchorRef}>
      <button
        type="button"
        className="agent-context-trigger"
        aria-label={`查看上下文占用（${usage.percent}%）`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={description}
        onClick={() => setOpen((value) => !value)}
      >
        <span role="img" aria-label={label} title={description} className="agent-context-ring">
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
            <circle
              cx="10"
              cy="10"
              r={radius}
              fill="none"
              strokeWidth="2.5"
              className="agent-context-ring-track"
            />
            <circle
              cx="10"
              cy="10"
              r={radius}
              fill="none"
              strokeWidth="2.5"
              strokeLinecap="round"
              className={`agent-context-ring-value agent-context-ring-${level}`}
              strokeDasharray={circumference}
              strokeDashoffset={circumference - dash}
              transform="rotate(-90 10 10)"
            />
          </svg>
        </span>
        <span className="agent-context-percent" aria-hidden="true">
          {usage.percent}%
        </span>
      </button>

      {open ? (
        <div className="agent-context-panel" id={panelId} role="dialog" aria-label="上下文占用详情">
          <div className="agent-context-panel-head">
            <span className="agent-context-panel-title">上下文占用</span>
            <span className={`agent-context-panel-percent agent-context-panel-percent-${level}`}>
              {usage.percent}%
            </span>
          </div>

          <div className="agent-context-bar" aria-hidden="true">
            <span
              className={`agent-context-bar-fill agent-context-bar-fill-${level}`}
              style={{ width: `${usage.percent}%` }}
            />
            <span className="agent-context-bar-mark" style={{ left: `${WARN_PERCENT}%` }} />
            <span
              className="agent-context-bar-mark agent-context-bar-mark-danger"
              style={{ left: `${AGENT_CONTEXT_COMPRESS_PERCENT}%` }}
            />
          </div>
          <div className="agent-context-panel-legend">
            <span>
              <i className="agent-context-legend-dot agent-context-legend-dot-warn" />
              {WARN_PERCENT}% 警示
            </span>
            <span>
              <i className="agent-context-legend-dot agent-context-legend-dot-danger" />
              {AGENT_CONTEXT_COMPRESS_PERCENT}% 压缩阈值
            </span>
          </div>

          <div className="agent-context-panel-stats">
            <div className="agent-context-panel-stat">
              <span>历史消息</span>
              <span className="font-mono">
                {formatCount(usage.totalChars)} / {formatCount(usage.budgetChars)} 字符
              </span>
            </div>
            <div className="agent-context-panel-stat">
              <span>压缩阈值</span>
              <span className="font-mono">
                {AGENT_CONTEXT_COMPRESS_PERCENT}% · {formatCount(usage.compressThresholdChars)} 字符
              </span>
            </div>
          </div>

          <p
            className={`agent-context-panel-state ${usage.overflow ? 'agent-context-panel-state-overflow' : ''}`}
          >
            {stateText}
          </p>
          <p className="agent-context-panel-foot">
            仅统计历史对话；最新一轮始终保留。不含系统提示与仓库总表，不调用模型做摘要。
          </p>
        </div>
      ) : null}
    </span>
  )
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}
