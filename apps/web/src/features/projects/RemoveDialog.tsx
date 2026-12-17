import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { ProjectListItem } from '@git-nest/core'
import { ErrorNote } from '@/components/ui'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ApiError } from '@/lib/api'
import { useRemoveProject } from './queries'

/**
 * 「移到回收站」的确认弹窗（原来的「移出清单」）。
 *
 * 第 3 批起，移出清单不再是硬删：服务端把这一条快照进回收站（记录、标签、分类、
 * 暂停 / 归档、检查状态与待确认改写告警都在），之后可以在设置 → 回收站里恢复。
 * 磁盘上的仓库与 git 历史**从头到尾都不动**——这句话必须写在弹窗里，因为用户最怕的
 * 正是「它会不会把我的仓库删了」；同时也要说「能恢复」，否则会以为记录就此没了。
 *
 * 形状交给 `ConfirmDialog`：标题措辞、`留下`/`移到回收站` 的文案、危险色、忙碌态
 * 都只有一份（扫描结果里的移除确认是 `ScanSection` 自己的那一份，用的是同一个组件）。
 */
export function RemoveDialog({
  project,
  onClose,
  onRemoved,
}: {
  project: ProjectListItem
  onClose: () => void
  /**
   * 移除成功之后的通知（打开清单页的批量选择集时要靠它回收已选项）。
   * 可选：扫描结果页那个调用点没有选择集，不需要传。
   *
   * 参数是 `{ id, trashId }`：`id` 用来回收勾选，`trashId` 给撤销条调
   * `POST /trash/:id/restore`。
   */
  onRemoved?: (removed: { id: number; trashId: number }) => void
}) {
  const remove = useRemoveProject()
  const [banner, setBanner] = useState<string | null>(null)

  return (
    <ConfirmDialog
      title={`把 ${project.name} 移到回收站？`}
      description={
        <>
          把清单里这一条移到回收站。磁盘上的{' '}
          <span className="font-mono text-[12px]">{project.path}</span>{' '}
          和它的 git 历史都不动；你写的记录、标签关联与检查状态会一起带过去，之后可以在
          设置 → 回收站里恢复。
        </>
      }
      confirmText="移到回收站"
      cancelText="留下"
      confirmIcon={<Trash2 size={14} aria-hidden />}
      danger
      loading={remove.isPending}
      onConfirm={() =>
        remove.mutate(project.id, {
          onSuccess: (res) => {
            // 先回收选择集再关门：失败/取消时绝不能动选择集，成功才通知
            onRemoved?.({ id: project.id, trashId: res.trashId })
            onClose()
          },
          onError: (e) => setBanner(e instanceof ApiError ? e.message : '移除失败'),
        })
      }
      onClose={onClose}
    >
      {/* 删除失败不能一声不响地关门：用户会以为删掉了 */}
      {banner ? (
        <div className="mt-3">
          <ErrorNote message={banner} />
        </div>
      ) : null}
    </ConfirmDialog>
  )
}
