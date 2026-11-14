import { useEffect, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { canOpenDirectory, openDirectory } from '@/lib/platform'

/**
 * 「在系统文件管理器里打开这个目录」。
 *
 * 只画一枚图标，放在路径后面：路径本身要保持**可选中/可复制**，所以不把整行做成
 * 按钮。浏览器里没有系统文件管理器，`canOpenDirectory()` 为 false，这里直接不画
 * （和标题栏三枚按钮同一套判断）。
 *
 * 打开是**直接动作**，不弹确认：它不动任何数据，也不离开这个应用；失败时错误留在
 * 原地（`role="alert"`），不静默吞掉。
 */
export function OpenDirectoryButton({
  path,
  disabled = false,
}: {
  path: string
  /** 目录已经不存在（`status.status === 'missing'`）时禁用，别让用户点了才看到错误 */
  disabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 换一个项目/路径时，上一条错误不该跟着新路径继续显示
  useEffect(() => {
    setError(null)
  }, [path])

  async function open() {
    setBusy(true)
    setError(null)
    try {
      await openDirectory(path)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  if (!canOpenDirectory()) return null

  const label = disabled ? '目录不在了，打不开' : '在文件资源管理器中打开'

  return (
    <>
      <button
        type="button"
        onClick={() => void open()}
        disabled={disabled || busy}
        aria-label={label}
        title={label}
        className="ml-1 inline-flex shrink-0 cursor-pointer items-center rounded-[2px] p-0.5 align-[-0.125em] text-ink-3 hover:bg-accent-wash hover:text-accent-ink disabled:cursor-not-allowed disabled:text-hint disabled:hover:bg-transparent"
      >
        <FolderOpen size={12} aria-hidden />
      </button>
      {error ? (
        <span role="alert" className="ml-1 font-sans text-[11px] text-signal-bad">
          {error}
        </span>
      ) : null}
    </>
  )
}
