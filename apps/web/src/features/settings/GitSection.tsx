import { useState } from 'react'
import { Button, ErrorNote } from '@/components/ui'
import { ApiError } from '@/lib/api'
import { NumberField, SettingRow } from './SettingRow'
import { ImageHostsDialog } from './ImageHostsDialog'
import { useSaveSettings, useSettings } from './queries'

/** 一组「会联网」的设置。它们原来住在设置页里，页面删掉后搬到这里。 */
export function GitSection() {
  const { data: settings, isPending, error } = useSettings()
  const save = useSaveSettings()
  const [banner, setBanner] = useState<string | null>(null)
  const [editingHosts, setEditingHosts] = useState(false)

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

  const update = (patch: Parameters<typeof save.mutate>[0]) =>
    save.mutate(patch, {
      onSuccess: () => setBanner(null),
      onError: (e) => setBanner(e instanceof ApiError ? e.message : '保存失败'),
    })

  return (
    <>
      {banner ? (
        <div className="mb-3">
          <ErrorNote message={banner} />
        </div>
      ) : null}

      <SettingRow
        name="自己的项目也参与检查"
        desc="默认只检查你追踪的别人的仓库"
        note="在「编辑资料」里勾了「这是我自己写的项目」的，默认会被跳过"
      >
        <Toggle
          label="参与检查"
          checked={settings.includeOwn}
          disabled={save.isPending}
          onChange={(v) => update({ includeOwn: v })}
        />
      </SettingRow>

      <SettingRow
        name="README 图片"
        desc="查看 README 时，经本机代理加载里面的图片"
        note="只取白名单主机（GitHub / shields 等），无 Cookie 与 Referer，落盘缓存；默认关＝打开仓库不向外部发任何请求"
      >
        <Toggle
          label="加载图片"
          checked={settings.readmeImages}
          disabled={save.isPending}
          onChange={(v) => update({ readmeImages: v })}
        />
      </SettingRow>

      {/*
        附加白名单只在「加载图片」有意义时出现：开关关着，这份清单什么都不影响。
        右侧只放摘要 + 入口——名单编辑在弹窗里（`ImageHostsDialog`），
        十几行的名单塞不进设置行那个固定宽度的控件区。
      */}
      {settings.readmeImages ? (
        <SettingRow
          name="额外图片主机"
          desc="白名单之外还想放行哪些"
          note="每行一个域名；内置清单始终生效，这里只加不减"
        >
          <div className="flex items-center gap-2">
            <span className="text-[12px] text-ink-3">
              {settings.imageHosts.length > 0 ? `已加 ${settings.imageHosts.length} 个` : '未添加'}
            </span>
            <Button size="sm" onClick={() => setEditingHosts(true)}>
              编辑白名单
            </Button>
          </div>
        </SettingRow>
      ) : null}

      {editingHosts ? (
        <ImageHostsDialog
          hosts={settings.imageHosts}
          onSave={(v) => update({ imageHosts: v })}
          onClose={() => setEditingHosts(false)}
        />
      ) : null}

      <SettingRow
        name="git 超时"
        desc="一条 git 命令超过这么久就放弃"
        note="毫秒：1,000–600,000"
      >
        <NumberField
          label="git 超时"
          min={1_000}
          max={600_000}
          value={settings.gitTimeoutMs}
          onCommit={(v) => update({ gitTimeoutMs: v })}
        />
      </SettingRow>

      <SettingRow name="并发上限" desc="同时跑几个仓库" note="1–16，越高越容易撞上远程限流">
        <NumberField
          label="并发上限"
          min={1}
          max={16}
          value={settings.concurrency}
          onCommit={(v) => update({ concurrency: v })}
        />
      </SettingRow>
    </>
  )
}
function Toggle({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string
  checked: boolean
  disabled?: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="list-check"
      />
      <span className="text-[13px] text-ink">{label}</span>
    </label>
  )
}
