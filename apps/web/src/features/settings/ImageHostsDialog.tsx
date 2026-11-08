import { useId, useState } from 'react'
import { Dialog } from '@/components/Dialog'

/**
 * 编辑 README 图片的**附加白名单**：一行一个域名，保存才提交。
 *
 * 为什么是一枚弹窗而不是塞进设置行的右侧：这是一份**名单**，可能十几行——
 * 塞进行右那个固定宽度的控件区，不是截断就是缩成两三行高的缝隙；名单编辑器
 * 需要自己的空间，弹窗给得起。
 *
 * 校验规则与服务端 `settings.ts` 的 HOST_ENTRY 是同一条（不含协议 / 路径 / 空白）：
 * 两处各写一遍是刻意的——服务端那条是闸，这条只是提前给用户一句人话，
 * 两处放宽收紧都该一起去想。
 */
export function ImageHostsDialog({
  hosts,
  onSave,
  onClose,
}: {
  hosts: string[]
  onSave: (hosts: string[]) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState(hosts.join('\n'))
  const [error, setError] = useState<string | null>(null)
  const describedBy = useId()

  const save = () => {
    const lines = draft
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '')
    const bad = lines.find((l) => /[\/:\s]/.test(l))
    if (bad) {
      setError(`「${bad}」不是域名——不要协议（https://）、路径或空格，每行一个`)
      return
    }
    onSave([...new Set(lines)])
    onClose()
  }

  return (
    <Dialog
      title="额外图片主机"
      description="每行一个域名；内置清单（GitHub / shields 等）始终生效，这里只加不减"
      onClose={onClose}
      lightDismiss={false}
      cancel={{ text: '取消' }}
      confirm={{ text: '保存', onClick: save }}
    >
      <textarea
        aria-label="主机清单"
        aria-describedby={error ? describedBy : undefined}
        aria-invalid={error ? true : undefined}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={8}
        spellCheck={false}
        placeholder={'img.example.com\nassets.foo.dev'}
        className="w-full resize-y rounded-[3px] border border-line bg-sunken px-2 py-1.5 font-mono text-[12.5px] text-ink focus:border-accent focus:outline-none"
      />
      {error ? (
        <p id={describedBy} className="mt-1.5 text-[12px] text-signal-bad">
          {error}
        </p>
      ) : null}
    </Dialog>
  )
}
