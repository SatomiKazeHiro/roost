import { useState } from 'react'
import { Dialog } from '@/components/Dialog'
import { ErrorNote } from '@/components/ui'
import { Select } from '@/components/Select'
import { useCategories } from '@/features/categories/queries'
import { categoryLabelOf } from '@/features/categories/label'
import { useTags } from '@/features/tags/queries'
import { ApiError } from '@/lib/api'
import { TagPicker } from './TagPicker'
import { useBatchProjects } from './queries'

/**
 * 批量设置（第 2 批）：给勾选的一批仓库**显式**设置分类、标签、暂停、归档。
 *
 * 为什么需要它：30–200 个仓库的清单如果只能逐个「编辑资料」，把 100 个仓库归到
 * 一个分类就是 100 次打开-选择-保存。这里一次改完；分类与标签都必须由用户
 * 亲手选/填，**不做任何按目录名猜分类**（已拍板）。
 *
 * 三个「不修改」默认值很重要：批量弹窗最容易犯的错是「只想设分类，却顺手把
 * 标签/归档状态全覆盖了」。所以每一项都先保持原值，只有用户显式动了才提交。
 * 标签的语义是**整体替换**（与 PUT /projects/:id/tags 一致），文案明确写出来，
 * 不做「越设越多」的增量。
 */
const KEEP = '__keep__'

export function BatchEditDialog({
  ids,
  onClose,
}: {
  ids: number[]
  onClose: () => void
}) {
  const categories = useCategories()
  const { data: tags = [] } = useTags()
  const batch = useBatchProjects()
  const [error, setError] = useState<string | null>(null)

  const [category, setCategory] = useState(KEEP)
  const [editTags, setEditTags] = useState(false)
  const [tagNames, setTagNames] = useState<string[]>([])
  const [pauseMode, setPauseMode] = useState<'keep' | 'pause' | 'resume'>('keep')
  const [archiveMode, setArchiveMode] = useState<'keep' | 'archive' | 'restore'>('keep')

  const categoryOptions = [
    { value: KEEP, label: '不修改分类' },
    { value: '', label: '未分类' },
    ...categories.map((c) => ({ value: c.key, label: categoryLabelOf(categories, c.key) })),
  ]

  const nothingChanged = category === KEEP && !editTags && pauseMode === 'keep' && archiveMode === 'keep'

  const submit = () => {
    if (nothingChanged || batch.isPending) return
    setError(null)
    batch.mutate(
      {
        ids,
        ...(category !== KEEP ? { category } : {}),
        ...(editTags ? { tagNames } : {}),
        ...(pauseMode !== 'keep' ? { paused: pauseMode === 'pause' } : {}),
        ...(archiveMode !== 'keep' ? { archived: archiveMode === 'archive' } : {}),
      },
      {
        onSuccess: () => onClose(),
        onError: (e) => setError(e instanceof ApiError ? e.message : '批量设置失败，请重试。'),
      },
    )
  }

  return (
    <Dialog
      title={`批量设置 ${ids.length} 个仓库`}
      description="只改你在这里显式选择的项；其余保持各仓库原值。分类与标签只按你选/填的值设置，不会按目录名自动猜。"
      onClose={onClose}
      lightDismiss={false}
      confirm={{
        text: batch.isPending ? '正在应用…' : `应用到 ${ids.length} 个仓库`,
        onClick: submit,
        disabled: nothingChanged || batch.isPending,
      }}
      cancel={{ text: '取消', disabled: batch.isPending }}
    >
      {error ? (
        <div className="mb-3">
          <ErrorNote message={error} />
        </div>
      ) : null}

      <div className="flex flex-col gap-4">
        <div>
          <p className="mb-1.5 text-[12.5px] font-medium text-ink">分类</p>
          <Select
            aria-label="批量分类"
            options={categoryOptions}
            value={category}
            onChange={setCategory}
          />
          <p className="mt-1 text-[11.5px] text-ink-3">
            「不修改分类」= 保持每个仓库现有的分类。
          </p>
        </div>

        <div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-ink">
            <input
              type="checkbox"
              className="list-check"
              checked={editTags}
              onChange={(e) => setEditTags(e.target.checked)}
            />
            同时设置标签
          </label>
          <p className="mt-1 text-[11.5px] text-ink-3">
            勾选后，下面选中的标签会<strong className="font-semibold">整体替换</strong>
            这批仓库现有的标签（不勾选 = 标签不动；勾选但不选任何标签 = 清空标签）。
          </p>
          {editTags ? (
            <div className="mt-2">
              <TagPicker tags={tags} value={tagNames} onChange={setTagNames} />
            </div>
          ) : null}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <p className="mb-1.5 text-[12.5px] font-medium text-ink">自动检查</p>
            <Select
              aria-label="自动检查设置"
              options={[
                { value: 'keep', label: '不修改' },
                { value: 'pause', label: '暂停自动检查' },
                { value: 'resume', label: '恢复自动检查' },
              ]}
              value={pauseMode}
              onChange={(v) => setPauseMode(v as 'keep' | 'pause' | 'resume')}
            />
            <p className="mt-1 text-[11.5px] text-ink-3">暂停后仍可手动同步/更新。</p>
          </div>
          <div>
            <p className="mb-1.5 text-[12.5px] font-medium text-ink">归档</p>
            <Select
              aria-label="归档设置"
              options={[
                { value: 'keep', label: '不修改' },
                { value: 'archive', label: '归档（隐藏）' },
                { value: 'restore', label: '恢复到清单' },
              ]}
              value={archiveMode}
              onChange={(v) => setArchiveMode(v as 'keep' | 'archive' | 'restore')}
            />
            <p className="mt-1 text-[11.5px] text-ink-3">归档不参与自动/批量，记录保留。</p>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
