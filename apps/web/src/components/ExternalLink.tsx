import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ExternalLink as ExternalLinkIcon } from 'lucide-react'
import { openExternal } from '@/lib/platform'
import { ConfirmDialog } from './ConfirmDialog'
import { ErrorNote } from './ui'

/**
 * 外部链接：**先确认，再交给系统默认程序**。
 *
 * 为什么不用裸的 `<a target="_blank">`：
 *
 * - 桌面壳里那一下的去向由 WebView2 决定——可能开第二个 webview 窗口、可能什么都不
 *   发生，也可能把当前界面导航走。这个应用要的是「打开电脑上的浏览器」；
 * - README 与 remote 都是**不可信内容**，点一下就把当前应用交出去，不该没有提示。
 *   所以这里对齐各大站点对出站链接的处理：先弹一句「你要离开 git-nest」，
 *   确认后才调 `openExternal`（`lib/platform.ts`，桌面壳走 shell 插件）。
 *
 * 文字和后面的图标是**同一个入口**：点哪个都弹同一个确认。图标只是让「这是外链」
 * 在视觉上更快被认出来。
 *
 * `withIcon={false}` 给正文里的行内链接用：一段 README 里每个链接都挂一枚图标，
 * 图标会比字还多；确认与系统浏览器那两件事不变。
 *
 * 弹窗走 `createPortal` 到 `document.body`：这个组件会被放进 `<p>`（Markdown 链接）
 * 里，而 Dialog 的根是 `div`——直接嵌进去会造出非法的 `<p><div>`，也会被祖先的
 * `overflow` 裁掉。portal 把这两件事一起解决。
 */
export function ExternalLink({
  href,
  children,
  className = '',
  withIcon = true,
  iconLabel = '打开外部链接',
}: {
  href: string
  /** 链接文字；不给就显示地址本身 */
  children?: ReactNode
  /** 透传给 `<a>` 的类（字号、颜色、换行由调用方定） */
  className?: string
  /** 是否在链接后画那枚小图标；正文行内链接建议关掉 */
  withIcon?: boolean
  /** 图标的可访问名 / 悬浮提示 */
  iconLabel?: string
}) {
  const [asking, setAsking] = useState(false)
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function ask() {
    setError(null)
    setAsking(true)
  }

  async function open() {
    setOpening(true)
    setError(null)
    try {
      await openExternal(href)
      setAsking(false)
    } catch (cause) {
      // 不关弹窗：失败要说出来，让用户能重试或复制地址
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setOpening(false)
    }
  }

  return (
    <>
      <span className="min-w-0">
        <a
          href={href}
          target="_blank"
          rel="noreferrer noopener"
          aria-haspopup="dialog"
          onClick={(event) => {
            // 不拦的话 webview 会按 target=_blank 自己处理——那正是要避免的分叉
            event.preventDefault()
            ask()
          }}
          onAuxClick={(event) => {
            // 中键也是「打开链接」的一条路；不拦就会绕过确认去开新窗口
            if (event.button !== 1) return
            event.preventDefault()
            ask()
          }}
          className={className}
        >
          {children ?? href}
        </a>
        {withIcon ? (
          <button
            type="button"
            onClick={ask}
            aria-label={`${iconLabel}：${href}`}
            aria-haspopup="dialog"
            title={iconLabel}
            className="ml-1 inline-flex cursor-pointer items-center border-0 bg-transparent p-0 align-[-0.125em] text-ink-3 hover:text-accent-ink"
          >
            <ExternalLinkIcon size={12} aria-hidden />
          </button>
        ) : null}
      </span>

      {asking
        ? createPortal(
            <ConfirmDialog
              title="打开外部链接？"
              icon={<ExternalLinkIcon size={16} aria-hidden />}
              description={
                <>
                  即将离开 git-nest，用系统默认程序打开这个地址：
                  <span className="mt-1 block break-all font-mono text-[12px] text-ink-2">
                    {href}
                  </span>
                </>
              }
              confirmText="继续访问"
              confirmIcon={<ExternalLinkIcon size={14} aria-hidden />}
              danger={false}
              loading={opening}
              onConfirm={() => void open()}
              onClose={() => setAsking(false)}
            >
              {error ? <ErrorNote message={error} /> : null}
            </ConfirmDialog>,
            document.body,
          )
        : null}
    </>
  )
}
