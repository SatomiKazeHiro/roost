import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { ExternalLink } from '@/components/ExternalLink'

/**
 * 远程那一行：**有 remote 就占一行**，但只有网页地址才是链接。
 *
 * - `https://…` 的 remote 是网页地址 → 一行链接 + 尾随外链图标；点哪个都先弹确认，
 *   确认后交给系统默认浏览器打开（`components/ExternalLink.tsx`）。
 * - `git@github.com:owner/repo.git` 这种 SSH 形式**不是 URL**：浏览器当相对路径，
 *   拼成 `<当前页面的来源>/projects/git@github.com:…`，点一下跳进本应用里一个
 *   不存在的地址（用户报过的 bug）。所以它**绝不做成链接**。
 *   但「这是哪一份、从哪来」必须看得出——用户 4/5 的仓库是 SSH，把整行藏掉等于
 *   让人没法核对来源。现在它作为只读等宽文本占一行，旁边给「复制」。
 * - 其它形式（`file://`、本地路径、`ssh://`）同理：只读文本 + 复制，不猜网页地址。
 * - 没有 remote → 不占行：「git 状态」那边会写「这个仓库没有配置 origin」。
 *
 * 没做「从 SSH 推算出 `https://host/owner/repo`」：自建 host、非标准端口、嵌套路径
 * 都推不准，猜出来的链接比没有链接更坏。
 */
export function RemoteRow({ url }: { url: string | null }) {
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  if (!url) return null

  if (isWebUrl(url)) {
    return (
      <div className="flex items-baseline gap-2">
        <span className="shrink-0 text-[11px] text-ink-3">远程</span>
        <ExternalLink
          href={url}
          className="min-w-0 font-mono text-[12px] text-accent hover:underline [overflow-wrap:anywhere]"
        />
      </div>
    )
  }

  const copy = () => {
    const clipboard = globalThis.navigator?.clipboard
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      setCopied('fail')
      return
    }
    clipboard.writeText(url).then(
      () => {
        setCopied('ok')
        setTimeout(() => setCopied(null), 1500)
      },
      () => setCopied('fail'),
    )
  }

  return (
    <div className="flex items-baseline gap-2">
      <span className="shrink-0 text-[11px] text-ink-3">
        远程{isSshUrl(url) ? '（SSH）' : ''}
      </span>
      <span
        className="min-w-0 font-mono text-[12px] text-ink-2 [overflow-wrap:anywhere]"
        title="这是只读文本：SSH / 本地形式的远程地址不是网页，不会也不能在浏览器里打开。"
        data-testid="remote-readonly"
      >
        {url}
      </span>
      <button
        type="button"
        onClick={copy}
        title="复制远程地址"
        aria-label="复制远程地址"
        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[3px] p-0.5 text-ink-3 hover:bg-paper hover:text-ink"
      >
        {copied === 'ok' ? (
          <>
            <Check size={11} aria-hidden />
            <span className="text-[11px] text-signal-good">已复制</span>
          </>
        ) : copied === 'fail' ? (
          <span className="text-[11px] text-signal-bad">复制失败，请手动选中</span>
        ) : (
          <Copy size={11} aria-hidden />
        )}
      </button>
    </div>
  )
}

/** http(s) 才算网页地址；其余（SSH / file / 本地路径）一律不给链接 */
function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** SSH 的两种写法：scp 风格 `git@host:owner/repo.git` 与 `ssh://…`。 */
function isSshUrl(url: string): boolean {
  return /^ssh:\/\//i.test(url) || /^[^@\s/]+@[^:\s/]+:/.test(url)
}
