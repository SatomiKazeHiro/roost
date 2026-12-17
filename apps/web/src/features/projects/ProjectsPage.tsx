import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useDebounce } from 'ahooks'
import { RotateCcw, X } from 'lucide-react'
import type { ProjectListItem } from '@git-nest/core'
import { Button, ErrorNote } from '@/components/ui'
import { ApiError } from '@/lib/api'
import { useUiStore } from '@/store/ui'
import { useProjects } from './queries'
import {
  mergeWorktreeIntoStatuses,
  useReadyWorktrees,
  useStatuses,
} from '@/features/status/queries'
import { detailPath } from './detailPath'
import { useSync } from '@/features/updates/sync'
import { useAutoFetchWatch } from '@/features/updates/autoFetch'
import { Toolbar } from './ListToolbar'
import { ProjectTable } from './ProjectTable'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { useSettings } from '@/features/settings/queries'
import { useRestoreTrashItem } from '@/features/data/queries'
import { RemoveDialog } from './RemoveDialog'
import { BatchEditDialog } from './BatchEditDialog'

/**
 * 清单页：**取数 + 摆放**。工具条、表格、删除弹窗各自成文件。
 *
 * 这里留着的是它作为页面必须拥有的东西：
 * 1. **取数**：清单与状态的两次查询（状态错误要能在这里说清并重试）；
 * 2. **摆放**：`detail` 那一轨落在哪——见下面 `.list-scroll` 那段；
 * 3. **批量选择的边界**：哪些算当前筛选里的可更新项、选择集怎么跨筛选保留与回收、
 *    更新任务结束后怎么把成功项移出选择集；
 * 4. **移出后的撤销**：移出清单现在是移到回收站（可恢复），条子摆在工具条下方、
 *    表格上方，不遮住任何操作。
 *
 * `detail` 是**路由给的内容**（`Workspace` 把当前子路由元素取出来传进来）。
 * 为什么摆放由这一层决定、而不是由布局决定：详情是**清单区内部的第二轨**，
 * 这件事写在 CSS 里（`.list-scroll` 的两列），只有渲染 `.list-scroll` 的组件
 * 知道它该落在哪。以前这里用 `useOutlet()` 自己去上下文里捞——同样是决定摆放，
 * 但那是一个藏在 hook 里的隐式契约（读的人得先知道布局没渲染 `<Outlet/>`）。
 * 现在它写在 props 上：谁给内容、谁定位置，一眼看得到。
 */
export function ProjectsPage({ detail }: { detail?: ReactNode }) {
  const navigate = useNavigate()
  /*
    「右栏正在看谁」住在 URL 里（`/projects/:id`），不是 store。
    理由是它和「勾选了哪些」是两件不同的事：勾选决定批量动作作用于谁，
    URL 决定详情栏显示谁——一个是工作集，一个是游标。混进同一个 Set 的话，
    点开一个项目就会把它算进「已选」，接着点「联网检查更新」就带上了一个
    用户没勾过的项目。
  */
  const { id } = useParams()
  const currentId = Number(id) || null
  // 没选中项目就没有详情
  const showDetail = currentId !== null
  const filters = useUiStore((s) => s.filters)
  const openScan = useUiStore((s) => s.openScan)
  const openTasks = useUiStore((s) => s.openTasks)
  const openTrash = useUiStore((s) => s.openTrash)
  const showArchived = useUiStore((s) => s.showArchived)
  const [pendingRemoval, setPendingRemoval] = useState<ProjectListItem | null>(null)
  const [batchOpen, setBatchOpen] = useState(false)
  /*
    刚移到回收站的那一条：工具条下方的撤销条。

    只记**最近一次**移出——再移出一个会替换上一条。回收站里随时能恢复，这里只是
    顺手的一步；不做自动隐藏（用户读得慢时 15 秒消失得莫名其妙），关掉或恢复后才消失。
  */
  const [undo, setUndo] = useState<{
    id: number
    trashId: number
    name: string
    error: string | null
  } | null>(null)
  const restoreTrash = useRestoreTrashItem()

  /*
    自动检查结果到达界面：后台每 :00/:30 跑完一轮后，这里失效清单/详情/状态。
    挂在**清单页**而不是详情页：`/` 与 `/projects/:id` 都渲染这一页，
    所以列表可见或详情打开期间都生效；离开工作区（走到兜底页）就自动停。
    轮询与失效政策都在 `features/updates/autoFetch.ts`，这里只负责挂载。
  */
  useAutoFetchWatch()

  const debouncedQuery = useDebounce(filters.q, { wait: 200 })
  /*
    **整个 `filters` 传下去**，只把 `q` 换成防抖后的那个。

    它的形状与 `ListParams` 是同一个（store 里那份就是为这个查询准备的），所以
    以后再加一个筛选 / 排序字段，这里不需要有人记得补一行。

    以前这里是**逐字段手写**的，加 `dir` 时就没人记得补——症状是「箭头翻了、行没动」：
    缓存键里没有 `dir`，于是方向一变**不重发请求**，而箭头是按 store 画的，
    界面在宣称一个并没有生效的排序。逐字段清单就是这种漏的来源。
  */
  const { data: projects, isPending, error } = useProjects({
    ...filters,
    q: debouncedQuery,
    // 归档默认隐藏（「显示归档」开关在过滤面板底部）；它是视图开关、不进 filters
    includeArchived: showArchived ? '1' : undefined,
  })

  /*
    行内「更新」：单个仓库，一次 ff-only。
    状态映射与详情页那颗「联网同步」**共用同一个 hook**（features/updates/sync.ts），
    否则两处迟早会说不一样的话。
  */
  const sync = useSync()

  /*
    批量更新：**勾选 + 底部动作条**。
    勾选状态就放在这一页（它只服务这一屏），换筛选时不清空——用户挑的是一批仓库，
    不是「当前这几行」；所以筛选外还有已选项时要明说（「其中 M 个在当前筛选外」），
    并给一个「清掉筛选外」。更新成功后成功项会被自动移出（见下面的 effect）。
  */
  const [picked, setPicked] = useState<Set<number>>(new Set())
  /*
    「一次更太多」的那道确认：阈值就是设置里那个 confirmThreshold
    （它原来只服务扫描导入；批量更新回来之后，又多了这一个消费者）。
    单仓库更新不经过这里——它只动一个仓库。

    **记的是目标 ids，不是布尔**：弹出来那一刻要更新哪批就已确定；确认后执行的
    必须是这一批（而不是「确认那一刻 `picked` 里有什么」）。`addToPicked` 说明确认
    后要不要把它们并入选择集——「更新全部可更新」要并入，进度与结束清理才都以它
    为选择集。
  */
  const { data: settings } = useSettings()
  const [confirmingBulk, setConfirmingBulk] = useState<{
    ids: number[]
    addToPicked: boolean
  } | null>(null)
  const togglePick = (id: number) =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const {
    data: statuses,
    error: statusesError,
    isFetching: statusesLoading,
    refetch: refetchStatuses,
  } = useStatuses((projects ?? []).map((p) => p.id))

  /*
    ready 行还要再问一次「工作区脏不脏」：列表主状态故意走 lean 档（不读工作区），
    但 ready 行如果有未提交改动，点更新必然被 pull 的 preflight 跳过。这里只对
    `attention=ready` 的行单独查 `/status/worktree`（每仓库 1 条 git status），
    把 dirty 字段合进发给表格的状态里——行上就能提前说「有改动，会跳过」，
    收起勾选与更新按钮；读不出来的（未知）不硬拦，安全闸仍在 pull。
  */
  const readyIds = useMemo(
    () => [...new Set((projects ?? []).filter((p) => p.attention === 'ready').map((p) => p.id))],
    [projects],
  )
  const { data: worktrees } = useReadyWorktrees(readyIds)
  const tableStatuses = useMemo(
    () => mergeWorktreeIntoStatuses(statuses, worktrees),
    [statuses, worktrees],
  )

  /*
    **可更新项**：当前筛选列表里资格符合的那些，顺序即列表顺序（批量 apply 按它发）。
    口径与 `ProjectRow` 的勾选框一致：attention=ready、工作区不脏、没有待确认改写。
    状态还没读回来时按「可更新」算——未知不等于脏，安全闸始终在服务端。
  */
  const updatableIds = useMemo(
    () =>
      (projects ?? [])
        .filter(
          (p) =>
            p.attention === 'ready' &&
            tableStatuses?.get(p.id)?.dirty !== true &&
            !p.rewriteAlert &&
            // 归档不参与批量更新（归档行即便 attention 还是 ready 也不算可更新）
            !p.archived,
        )
        .map((p) => p.id),
    [projects, tableStatuses],
  )
  /** 已选中且在当前筛选里可更新的那些（只用于把「更新选中的」到底包含什么说清楚） */
  const selectedUpdatable = useMemo(
    () => updatableIds.filter((id) => picked.has(id)),
    [updatableIds, picked],
  )
  /*
    选择集跨筛选保留：`picked` 不随筛选清空，所以不在当前 `projects` 里的已选项
    要单独数出来。`projects` 还没回来（切筛选时的加载态）先按 0 处理——此刻
    说「都在筛选外」只会闪一下吓人。
  */
  const hiddenCount = useMemo(() => {
    if (!projects || picked.size === 0) return 0
    const visible = new Set(projects.map((p) => p.id))
    let hidden = 0
    for (const id of picked) if (!visible.has(id)) hidden += 1
    return hidden
  }, [picked, projects])

  /*
    **更新结束自动清理成功项**：`updated` / `already_up_to_date` 已经办完，继续留在
    「已选 N 个」里只会让下一次点击重复带上它们；`skipped` / `failed` 留在选择集里，
    用户可以直接再点「更新选中的」重试。取消的任务同样逐项按结果处理：已跑完且成功
    的移出，没轮到的（没有 result）保留。

    用 ref 记住已处理过的 task id：收尾后 `sync.task` 还会因后续事件/失效而重渲染，
    同一份结果不能处理第二次——否则用户之后重新勾上的项会被旧结果再删一遍。
  */
  const processedApplyTaskRef = useRef<string | null>(null)
  useEffect(() => {
    const task = sync.task
    if (!task || task.kind !== 'apply' || task.status === 'running') return
    if (processedApplyTaskRef.current === task.id) return
    processedApplyTaskRef.current = task.id
    const succeeded = new Set<number>()
    for (const item of task.items) {
      const result = item.result
      if (!result || !('outcome' in result)) continue
      if (result.outcome === 'updated' || result.outcome === 'already_up_to_date') {
        succeeded.add(item.projectId)
      }
    }
    if (succeeded.size === 0) return
    setPicked((prev) => {
      let changed = false
      const next = new Set(prev)
      for (const id of succeeded) {
        if (next.delete(id)) changed = true
      }
      return changed ? next : prev
    })
  }, [sync.task])

  /** 把一批 id 并入选择集（已全在就原样返回，避免无意义的重渲染） */
  const addPicked = (ids: number[]) => {
    setPicked((prev) => {
      const next = new Set(prev)
      let changed = false
      for (const id of ids) {
        if (!next.has(id)) {
          next.add(id)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  /** 单个项目移出清单后回收它的勾选（它现在在回收站里，不该继续留在批量目标里） */
  const removePicked = (id: number) => {
    setPicked((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }

  /**
   * 移出成功：回收勾选，并亮出撤销条。
   *
   * 名称从 `pendingRemoval` 取（回调发生在弹窗关掉之前，此刻它还在）；兜底再去
   * 当前清单里找。撤销条用的是服务端回的 `trashId`——恢复走的就是回收站的那个 id。
   */
  const handleRemoved = (removed: { id: number; trashId: number }) => {
    removePicked(removed.id)
    setUndo({
      ...removed,
      name: pendingRemoval?.name ?? projects?.find((p) => p.id === removed.id)?.name ?? '这个项目',
      error: null,
    })
  }

  /**
   * 撤销 = 让服务端把回收站里那一条恢复回清单。
   *
   * 失败**不收起撤销条**：原因写在条子下面，用户还能再点一次。404 说明它已经不在
   * 回收站里了（可能在别处恢复了/被彻底删了），这时给一句准确的话，而不是「失败」。
   */
  const onUndoRemoval = () => {
    if (!undo || restoreTrash.isPending) return
    const target = undo
    restoreTrash.mutate(target.trashId, {
      onSuccess: () => {
        // 查询失效在 hook 里（清单 / 详情 / 状态 / 标签 / 分类 / 设置 / README + 回收站）
        setUndo((cur) => (cur && cur.trashId === target.trashId ? null : cur))
      },
      onError: (e) => {
        const message =
          e instanceof ApiError && e.status === 404
            ? `回收站里已经没有「${target.name}」了——可能已经恢复或彻底删除。`
            : `撤销失败：${e instanceof ApiError ? e.message : '服务端没应答'}`
        setUndo((cur) =>
          cur && cur.trashId === target.trashId ? { ...cur, error: message } : cur,
        )
      },
    })
  }

  /**
   * 真正发更新任务的那一步。
   * `addToPicked` 只给「更新全部可更新」用：先把目标并进选择集，进度条、结束清理、
   * 结果汇总才会围绕同一批仓库说话；「更新选中的」本来就在选择集里。
   */
  const performUpdate = (ids: number[], addToPicked: boolean) => {
    if (ids.length === 0) return
    if (addToPicked) addPicked(ids)
    sync.updateMany(ids)
  }

  /**
   * 阈值确认只在这一处判：选中数与全部可更新数走同一条路（`ids` 就是目标）。
   * 目标为空或已有更新任务在跑时什么都不做（按钮也同时禁用）。
   */
  const requestUpdate = (ids: number[], addToPicked: boolean) => {
    if (ids.length === 0 || sync.busy) return
    const threshold = settings?.confirmThreshold ?? 20
    if (ids.length > threshold) {
      setConfirmingBulk({ ids, addToPicked })
      return
    }
    performUpdate(ids, addToPicked)
  }

  /** 清掉筛选外的已选项：只保留当前筛选结果里的勾选 */
  const clearHiddenFromPicked = () => {
    if (!projects) return
    const visible = new Set(projects.map((p) => p.id))
    setPicked((prev) => {
      const next = new Set<number>()
      for (const id of prev) if (visible.has(id)) next.add(id)
      return next.size === prev.size ? prev : next
    })
  }

  /**
   * 表头全选 / 取消全选：只动当前筛选里可更新的那些。
   * 已全选时取消它们，**保留**其它已选项（筛选外的、或仍在选择集里的非可更新项）。
   */
  const onSelectAllUpdatable = () => {
    setPicked((prev) => {
      const next = new Set(prev)
      const allSelected = updatableIds.length > 0 && updatableIds.every((id) => next.has(id))
      if (allSelected) {
        for (const id of updatableIds) next.delete(id)
      } else {
        for (const id of updatableIds) next.add(id)
      }
      return next
    })
  }

  /*
    顶部「检查更新」：走任务式检查（有进度、可取消、逐仓结果进任务中心），
    并立刻打开任务中心。失败原因由 `sync.error` 传给工具条摆在按钮旁。
  */
  const onCheckUpdates = () => {
    sync.syncAll()
    openTasks()
  }

  if (error) {
    return (
      <div className="p-6">
        <ErrorNote message="读不到项目清单。后端可能没启动——在仓库根目录跑 pnpm dev，再刷新这个页面。" />
      </div>
    )
  }

  return (
    <div className="pane-list">
      <Toolbar
        total={projects?.length ?? 0}
        onScan={openScan}
        onCheckUpdates={onCheckUpdates}
        checking={sync.checking}
        checkError={sync.error}
        onOpenTasks={openTasks}
        updatableCount={updatableIds.length}
        onUpdateAll={() => requestUpdate(updatableIds, true)}
        busy={sync.busy}
        onBatchEdit={() => setBatchOpen(true)}
        selection={
          picked.size > 0
            ? {
                count: picked.size,
                hiddenCount,
                selectedUpdatableCount: selectedUpdatable.length,
                done: sync.task?.done ?? 0,
                total: sync.task?.total ?? picked.size,
                summary: sync.task?.summary ?? null,
                onRun: () => requestUpdate([...picked], false),
                onClear: () => setPicked(new Set()),
                onClearHidden: clearHiddenFromPicked,
              }
            : null
        }
      />

      {/*
        清单区：**清单表 + 详情并排**，选中项目时右边那一轨才长出来。

        详情的内容是**路由给的**（`Workspace` 用 `<Outlet/>` 取出来当 `detail`
        传进来），落在哪是**这里决定的**——因为「详情是清单区内部的第二轨」
        这件事写在 CSS 里（`.list-scroll` 的两列）。
        **不渲染时是真的不渲染**，不是留一块空壳。
      */}
      <div className={`list-scroll ${showDetail ? 'list-scroll-has-detail' : ''}`}>
        {/*
          清单那一轨。**收列断点的基准是这一层**（`.list-pane` 上的
          `container-type`），不是外面那个 `.list-scroll`——详情打开时整个清单区
          没变窄，变窄的是表格那一轨。基准放错的话，表格已经挤到要收列了、
          断点却还没触发。
        */}
        {/*
          `px-4` 留着：工具条也是 `px-4`，表格的左缘要跟「已选 N 个」那种文字对齐。
          `pb-6` 是滚到底时的一点余量。
          **`h-full` 与 `overflow-auto` 从内联挪走了**：高度现在由 `.pane-list` 的
          `minmax(0, 1fr)` 那一行给，滚动由 `.list-pane` 自己的 CSS 负责——
          两处都写一遍，改一处不改另一处的时候只有一个会生效（内联那个永远赢）。
        */}
        <div className="list-pane pb-6">
          {/*
            撤销条：摆在工具条下方、表格上方，不遮任何操作。
            「打开回收站」打开的是组合根上那个全局弹窗（与设置 → 数据里的入口同一份）。
          */}
          {undo ? (
            <div className="mx-4 mt-3 flex flex-col gap-2">
              <div
                data-testid="undo-removal"
                className="flex flex-wrap items-center gap-2 border border-line bg-panel px-3 py-2 text-[13px] text-ink-2"
              >
                <span className="min-w-0 flex-1" role="status" aria-live="polite">
                  已把 <span className="font-medium text-ink">{undo.name}</span> 移到回收站
                  <span className="text-ink-3">（可恢复；磁盘上的仓库没动）</span>
                </span>
                <Button size="sm" onClick={onUndoRemoval} disabled={restoreTrash.isPending}>
                  <RotateCcw
                    size={12}
                    aria-hidden
                    className={restoreTrash.isPending ? 'animate-spin' : ''}
                  />
                  {restoreTrash.isPending ? '撤销中…' : '撤销'}
                </Button>
                <Button size="sm" onClick={openTrash}>
                  打开回收站
                </Button>
                <button
                  type="button"
                  aria-label="关闭撤销提示"
                  title="关闭"
                  onClick={() => setUndo(null)}
                  className="inline-flex cursor-pointer items-center rounded-[3px] p-1 text-ink-3 hover:bg-accent-wash hover:text-ink"
                >
                  <X size={13} aria-hidden />
                </button>
              </div>
              {undo.error ? <ErrorNote message={undo.error} /> : null}
            </div>
          ) : null}

          {/*
            状态那一列读不出来时必须说出来。原来这个错误被丢掉了（只解构了 data），
            于是超过服务端上限、后端挂了、超时——用户看到的都是每一行「读状态…」，
            永远不恢复，也没有任何解释。清单本身是好的，所以这里只挂一条可重试的
            提示，不把整页变成错误页。
          */}
          {statusesError && projects && projects.length > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-3 border-l-2 border-signal-bad bg-panel px-3 py-2">
              <span className="text-[13px] text-signal-bad">
                读不到仓库状态：{statusesError instanceof ApiError ? statusesError.message : '服务端没应答'}
                <span className="text-ink-3">（清单本身没问题，只有「落后 / 远程更新 / 上次检查」这几列是空的）</span>
              </span>
              <Button onClick={() => void refetchStatuses()} disabled={statusesLoading}>
                {statusesLoading ? '重试中…' : '重试'}
              </Button>
            </div>
          ) : null}

          <ProjectTable
            projects={projects}
            statuses={tableStatuses}
            currentId={currentId}
            isPending={isPending}
            onOpen={(projectId) => navigate(detailPath(currentId, projectId))}
            onRemove={(p) => setPendingRemoval(p)}
            onUpdate={sync.updateOne}
            updateOf={sync.stateOf}
            selectedIds={picked}
            onToggleSelect={togglePick}
            updatableIds={updatableIds}
            onSelectAllUpdatable={onSelectAllUpdatable}
          />
        </div>


        {showDetail ? (
          <aside className="detail detail-pane border-l border-line bg-panel h-full overflow-hidden">
            {detail}
          </aside>
        ) : null}
      </div>

      {confirmingBulk ? (
        <ConfirmDialog
          title={`要更新 ${confirmingBulk.ids.length} 个仓库`}
          description={`这会逐个 fast-forward ${confirmingBulk.ids.length} 个仓库（只动工作区、只快进、不产生 merge commit）。超过确认阈值 ${settings?.confirmThreshold ?? 20} 个，所以先问一句。`}
          confirmText={`更新 ${confirmingBulk.ids.length} 个`}
          danger={false}
          onConfirm={() => {
            // 执行弹出来那一刻记下的目标，而不是「确认这一刻 picked 里有什么」
            const target = confirmingBulk
            setConfirmingBulk(null)
            performUpdate(target.ids, target.addToPicked)
          }}
          onClose={() => setConfirmingBulk(null)}
        />
      ) : null}

      {pendingRemoval ? (
        <RemoveDialog
          project={pendingRemoval}
          onClose={() => setPendingRemoval(null)}
          onRemoved={handleRemoved}
        />
      ) : null}

      {batchOpen && picked.size > 0 ? (
        <BatchEditDialog ids={[...picked]} onClose={() => setBatchOpen(false)} />
      ) : null}
    </div>
  )
}
