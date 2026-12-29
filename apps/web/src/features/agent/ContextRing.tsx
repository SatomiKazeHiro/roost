import { describeAgentContextUsage, type AgentContextUsage } from './contextUsage'

/** 发送按钮左侧的上下文占用圆环：≥80% 警示，达到/超出预算标红，悬停看字符数与省略提示。 */
export function ContextRing({ usage }: { usage: AgentContextUsage }) {
  const radius = 7
  const circumference = 2 * Math.PI * radius
  const dash = (usage.percent / 100) * circumference
  const level =
    usage.overflow || usage.percent >= 100 ? 'danger' : usage.percent >= 80 ? 'warn' : 'normal'
  const label = `上下文占用 ${usage.percent}%${usage.overflow ? '，已超出上限' : ''}`
  const description = describeAgentContextUsage(usage)
  return (
    <span className="agent-context-meta" title={description}>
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
    </span>
  )
}
