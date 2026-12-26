import { useState } from 'react'
import { LoaderCircle, RotateCcw, Trash2 } from 'lucide-react'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Dialog } from '@/components/Dialog'
import { Button, ErrorNote } from '@/components/ui'
import { categoryLabelOf } from '@/features/categories/label'
import { useCategories } from '@/features/categories/queries'
import { ApiError } from '@/lib/api'
import { formatRelative } from '@/lib/format'
import { useUiStore } from '@/store/ui'
import {
  usePurgeTrashItem,
  useRestoreTrashItem,
  useTrash,
  type TrashItem,
} from './queries'

/**
 * 回收站弹窗：移出清单的项目先落在这里，可以恢复，也可以彻底删除。
 *
 * 它是**全局弹窗**（组合根 `App.tsx` 只挂一份）：入口有两个——设置 →「数据」里的
 * 「回收站（N）」，以及清单页移出项目后的撤销条「打开回收站」。所以打开状态住在
 * store（`trashOpen`），不归哪一页所有。
 *
 * 三条边界写在这里，因为用户最担心的就是这三件事：
 * 1. **移出清单不再硬删**：项目先在回收站里等一会儿，磁盘上的仓库与 git 历史从头到尾
 *    都不动；
 * 2. **恢复是整条恢复**：记录、标签、分类、暂停 / 归档、检查状态，连「待确认改写」
 *    告警一起带回来（服务端事务里做，这里只负责说清楚并失效相关查询）；
 * 3. **彻底删除不可恢复**：删的是回收站里这条快照；磁盘仓库仍然不动。服务端会在
 *    彻底删除前自动留一份数据库备份（保留策略自动裁剪），所以这里在文案里明说，
 *    但**不提供应用内一键恢复**——恢复要在应用关闭后手动替换数据库文件。
 *
 * 实现上分成两层：外层只在打开时挂内容。关着时**一个请求都不发**（连分类名单都不
 * 提前取），关闭时状态自然清掉——不会把上一次的报错留到下一次打开。
 */
export function TrashDialog() {
  const open = useUiStore((s) => s.trashOpen)
  if (!open) return null
  return <TrashDialogContent />
}

/** 记录预览最多显示这么多字；超过就截断，完整内容放 `title`（以及恢复后的记录里）。 */
const RECORD_PREVIEW_LIMIT = 120

function recordPreview(record: string): string {
  const text = record.trim()
  if (text.length <= RECORD_PREVIEW_LIMIT) return text
  return `${text.slice(0, RECORD_PREVIEW_LIMIT)}…`
}

function TrashDialogContent() {
  const close = useUiStore((s) => s.closeTrash)
  const { data: items, isPending, error, isFetching, refetch } = useTrash()
  const categories = useCategories()
  const restore = useRestoreTrashItem()
  const purge = usePurgeTrashItem()
  const [banner, setBanner] = useState<string | null>(null)
  /** 等着二次确认彻底删除的那一条。删回收站行不可恢复，必须先问一句。 */
  const [confirmingPurge, setConfirmingPurge] = useState<TrashItem | null>(null)

  const readFailed = error instanceof ApiError ? error.message : error ? '服务端没应答' : null
  const busy = restore.isPending || purge.isPending

  const onRestore = (item: TrashItem) => {
    setBanner(null)
    restore.mutate(item.id, {
      onError: (e) => {
        if (e instanceof ApiError && e.status === 404) {
          /*
            404 说明这条已经不在回收站里了（可能另一个入口刚恢复/删掉，或列表是旧的）。
            光说「失败」没用：把列表重取一遍，并明确告诉用户「已刷新」。
          */
          setBanner(
            `回收站里已经没有「${item.name}」了——可能已经在别处恢复或删除。列表已刷新，请再看一眼。`,
          )
          void refetch()
          return
        }
        setBanner(
          `恢复「${item.name}」失败：${e instanceof ApiError ? e.message : '服务端没应答'}`,
        )
      },
    })
  }

  const onConfirmPurge = () => {
    const target = confirmingPurge
    if (!target) return
    setBanner(null)
    purge.mutate(target.id, {
      onError: (e) =>
        setBanner(
          `彻底删除「${target.name}」失败：${e instanceof ApiError ? e.message : '服务端没应答'}`,
        ),
      // 成败都关掉确认框：失败时让外面的横幅露出来，别被这一层盖住
      onSettled: () => setConfirmingPurge(null),
    })
  }

  return (
    <>
      {confirmingPurge ? (
        <ConfirmDialog
          title={`彻底删除「${confirmingPurge.name}」？`}
          description={
            <>
              把「{confirmingPurge.name}」从回收站里彻底删掉，<strong>不可恢复</strong>：它的
              记录、标签关联与检查状态都没了。磁盘上的{' '}
              <span className="font-mono text-[12px]">{confirmingPurge.path}</span> 和它的 git
              历史始终不动。
            </>
          }
          confirmText="彻底删除"
          confirmIcon={<Trash2 size={14} aria-hidden />}
          danger
          loading={purge.isPending}
          onConfirm={onConfirmPurge}
          onClose={() => setConfirmingPurge(null)}
        />
      ) : null}

      <Dialog
        title="回收站"
        description="移出清单的项目先放在这里，可以恢复。恢复会把记录、标签、分类、暂停/归档、检查状态与待确认改写告警一并带回来；彻底删除前会自动做一次数据库备份，彻底删除不可恢复（磁盘上的仓库始终不动）。"
        size="wide"
        /* 列表管理页：关掉不丢东西；彻底删除另有阻断型确认框盖在上面 */
        tier="light"
        onClose={close}
      >
        {banner ? (
          <div className="mb-3">
            <ErrorNote message={banner} />
          </div>
        ) : null}

        {isPending ? (
          <p className="font-mono text-[12px] text-ink-3">读取中…</p>
        ) : readFailed ? (
          <div className="flex flex-col items-start gap-2">
            <ErrorNote message={`读不到回收站：${readFailed}`} />
            <Button onClick={() => void refetch()} disabled={isFetching}>
              {isFetching ? '重试中…' : '重试'}
            </Button>
          </div>
        ) : !items || items.length === 0 ? (
          <div className="border border-dashed border-line px-5 py-10">
            <p className="text-[14px] font-semibold text-ink">回收站是空的</p>
            <p className="mt-1 max-w-prose text-[13px] text-ink-2">
              在清单里把项目移到回收站之后，会先出现在这里——之后可以恢复，也可以彻底删除。
            </p>
          </div>
        ) : (
          <>
            <p className="mb-2 font-mono text-[11px] text-ink-3">
              共 {items.length} 条（新移出的在前）
            </p>
            <ul className="flex flex-col gap-2">
              {items.map((item) => (
                <TrashRow
                  key={item.id}
                  item={item}
                  categoryLabel={
                    item.category ? categoryLabelOf(categories, item.category) : '未分类'
                  }
                  restoring={restore.isPending && restore.variables === item.id}
                  busy={busy}
                  onRestore={() => onRestore(item)}
                  onPurge={() => setConfirmingPurge(item)}
                />
              ))}
            </ul>
          </>
        )}
      </Dialog>
    </>
  )
}

function TrashRow({
  item,
  categoryLabel,
  restoring,
  busy,
  onRestore,
  onPurge,
}: {
  item: TrashItem
  categoryLabel: string
  restoring: boolean
  busy: boolean
  onRestore: () => void
  onPurge: () => void
}) {
  const record = item.record.trim()
  const truncated = record.length > RECORD_PREVIEW_LIMIT

  return (
    <li className="rounded-[4px] border border-line px-3 py-2.5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 truncate text-[13.5px] font-semibold text-ink">
              {item.name}
            </span>
            <span
              className="rounded-[2px] border border-line-soft bg-panel px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2"
              title="恢复后回到这个分类"
            >
              {categoryLabel}
            </span>
            {item.archived ? (
              <span
                className="shrink-0 rounded-[2px] border border-line px-1 py-px font-mono text-[10.5px] text-ink-3"
                title="归档：恢复后仍然归档，默认隐藏"
              >
                已归档
              </span>
            ) : null}
            {item.paused ? (
              <span
                className="shrink-0 rounded-[2px] border border-line px-1 py-px font-mono text-[10.5px] text-ink-3"
                title="暂停自动检查：恢复后仍然暂停"
              >
                已暂停
              </span>
            ) : null}
          </div>

          <p className="mt-0.5 truncate font-mono text-[11.5px] text-ink-3" title={item.path}>
            {item.path}
          </p>

          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {item.tags.map((tag) => (
              <span
                key={tag.name}
                className="inline-flex items-center gap-1 rounded-[3px] border border-line bg-panel px-1.5 py-0.5 font-mono text-[11px] text-ink-2"
              >
                {tag.color ? (
                  <span
                    className="size-2 shrink-0 rounded-full border border-line"
                    style={{ background: tag.color }}
                    aria-hidden
                  />
                ) : null}
                {tag.name}
              </span>
            ))}
            <span className="text-[11.5px] text-ink-3" title={item.deletedAt}>
              删除于 {formatRelative(item.deletedAt)}
            </span>
          </div>

          {record ? (
            <p
              className="mt-1.5 line-clamp-2 break-words text-[12.5px] leading-[1.55] text-ink-2"
              title={truncated ? item.record : undefined}
            >
              {recordPreview(item.record)}
            </p>
          ) : (
            <p className="mt-1.5 text-[12.5px] text-ink-3">没有记录</p>
          )}
        </div>

        <div className="flex shrink-0 flex-col items-stretch gap-1.5">
          <Button
            size="sm"
            onClick={onRestore}
            disabled={busy}
            aria-label={`恢复 ${item.name}`}
            title={`把 ${item.name} 恢复到清单（记录、标签与检查状态一起回来）`}
          >
            {restoring ? (
              <LoaderCircle size={12} aria-hidden className="animate-spin" />
            ) : (
              <RotateCcw size={12} aria-hidden />
            )}
            {restoring ? '恢复中…' : '恢复'}
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={onPurge}
            disabled={busy}
            aria-label={`彻底删除 ${item.name}`}
            title={`把 ${item.name} 从回收站彻底删掉（不可恢复；磁盘上的仓库不动）`}
          >
            <Trash2 size={12} aria-hidden />
            彻底删除
          </Button>
        </div>
      </div>
    </li>
  )
}
