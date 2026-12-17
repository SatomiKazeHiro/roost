import { DEFAULT_SORT_DIR, type Attention, type ProjectSort, type SortDir } from '@git-nest/core'
import { create } from 'zustand'

/** 未归类的项目在界面上归到这个桶 */
export const UNCATEGORIZED = '未分类'

interface Filters {
  q: string
  category: string | null
  tag: string | null
  /**
   * 只看我自己的项目。
   *
   * **和 category / tag 叠加，不互斥**——「我的 tools」是一个合理的查询。
   * 所以 `setOwnOnly` 不去动另外两个条件（只有左栏的分类/标签项会互相取消，
   * 因为它们本来就是同一层的两种分组方式）。
   */
  own: '1' | '0' | null
  /**
   * 行动分类筛选；null = 不筛。
   *
   * 与分类 / 标签**叠加**，各自独立开关。
   */
  attention: Attention | null
  /** 列表排序；null = 用服务端默认（分类分组 → 名称） */
  sort: ProjectSort | null
  /**
   * 排序方向。**只在 `sort` 有值时才有意义**，`sort` 一清它也跟着清
   * ——留一个孤儿方向只会让下一次点表头猜错方向。
   */
  dir: SortDir | null
}

/**
 * 「现在有筛选吗」。
 *
 * **不能用真值判断**：`category === ''` 是一个合法的筛选值（「只看没分类的」）。
 * 真值判断会把它当成没筛选，于是两处同时失灵——工具条上的「清掉筛选」按钮
 * 不出现，空状态也不说「换个条件看看」，用户就被卡在这里了。
 *
 * 它住在 store 里，因为这是**这份状态自己的语义**：工具条与空状态都要问这一句，
 * 各写一遍迟早只改一处（原来它挂在清单页文件里，靠一条注释约束两处不许飘开）。
 */
export function hasFilter(filters: Filters): boolean {
  return Boolean(filters.q || filters.tag || filters.own || filters.attention) || filters.category !== null
}

interface UiState {
  filters: Filters
  /** 打开表单时为 null（新建），否则为正在编辑的项目 id */
  editingId: number | null
  formOpen: boolean
  /** 设置弹窗开着吗（设置只有这一个界面，旧路由已删） */
  settingsOpen: boolean
  /** 命令日志弹窗开着吗。它是排查工具不是设置——入口在左侧导航条，与设置解耦 */
  commandsLogOpen: boolean
  /**
   * 任务中心弹窗开着吗。
   *
   * 它和设置/日志一样是**全局弹窗**：入口在工具条，但任务可能来自行内更新、
   * 批量更新、顶部「检查更新」或关窗前的取消流程，不属于任何一页。所以打开状态
   * 住在 store 里，由组合根（`App.tsx`）唯一渲染一份，不在调用处各挂一个。
   */
  tasksOpen: boolean
  /**
   * 回收站弹窗开着吗。
   *
   * 和设置/任务中心一样是**全局弹窗**：入口有两个——设置 →「数据」里的回收站，
   * 以及清单页移出项目后的撤销条。所以状态住在 store 里，由组合根（`App.tsx`）
   * 唯一渲染一份。
   *
   * 打开它**不顺手关掉设置**：从设置里点进来，关掉回收站之后应该回到设置，
   * 而不是把用户刚看到的那一页也弄丢。两个弹窗叠着时由 `Dialog` 的层级规则
   * 只让最上面那个响应 Escape / Tab。
   */
  trashOpen: boolean
  /** 扫描目录弹窗开着吗。它原来是设置里的一段，现在是独立的一个 */
  scanOpen: boolean
  setQuery: (q: string) => void
  setCategory: (c: string | null) => void
  setTag: (t: string | null) => void
  setOwnOnly: (v: boolean) => void
  setAttention: (a: Attention | null) => void
  /** 「全部仓库」只清这一个维度——分类 / 标签 / 我自己的都不动 */
  clearAttention: () => void
  /**
   * 设排序。`dir` 不传就用**这个键的默认方向**（名称升序、时间/落后降序）——
   * 于是「下拉里选一项」和「第一次点某个表头」得到的是同一个顺序。
   */
  setSort: (s: ProjectSort | null, dir?: SortDir) => void
  clearFilters: () => void
  /**
   * 过滤面板展开着吗（默认展开）。收起它 = 把那一列宽度还给清单——
   * 窄窗口下这一列是实打实的 168px，而清单那一列才是要看的。
   */
  filterPanelOpen: boolean
  toggleFilterPanel: () => void
  /**
   * 「显示归档」：归档项目默认从主列表隐藏；打开这个开关才把它们列出来
   * （可恢复 / 编辑）。它是一项**视图开关**，不进 `filters`、也不算「有筛选」——
   * 否则点「清掉筛选」会把用户刚打开的归档又藏回去。
   */
  showArchived: boolean
  setShowArchived: (v: boolean) => void
  openCreate: () => void
  openEdit: (id: number) => void
  closeForm: () => void
  openSettings: () => void
  closeSettings: () => void
  openCommandsLog: () => void
  closeCommandsLog: () => void
  /** 打开任务中心（入口：工具条的「任务」、顶部「检查更新」后自动打开） */
  openTasks: () => void
  /** 关闭任务中心；任务本身继续在服务端跑，不会被关掉 */
  closeTasks: () => void
  /** 打开回收站（设置 → 数据 / 清单页的撤销条） */
  openTrash: () => void
  closeTrash: () => void
  /** 扫描目录弹窗。它原来住在设置里，现在是独立的一个（工具条那枚按钮直接开它） */
  openScan: () => void
  closeScan: () => void
}

const emptyFilters: Filters = {
  q: '',
  category: null,
  tag: null,
  own: null,
  attention: null,
  sort: null,
  dir: null,
}

export const useUiStore = create<UiState>((set) => ({
  filters: emptyFilters,
  editingId: null,
  formOpen: false,
  settingsOpen: false,
  commandsLogOpen: false,
  tasksOpen: false,
  trashOpen: false,
  scanOpen: false,
  filterPanelOpen: true,
  showArchived: false,

  setQuery: (q) => set((s) => ({ filters: { ...s.filters, q } })),
  setCategory: (category) =>
    set((s) => ({
      filters: { ...s.filters, category: s.filters.category === category ? null : category },
    })),
  setTag: (tag) =>
    set((s) => ({ filters: { ...s.filters, tag: s.filters.tag === tag ? null : tag } })),
  // 点第二下就是取消：只有 true / false 两个取值，不做三态
  setOwnOnly: (v) => set((s) => ({ filters: { ...s.filters, own: v ? '1' : null } })),
  setAttention: (attention) => set((s) => ({ filters: { ...s.filters, attention } })),
  clearAttention: () => set((s) => ({ filters: { ...s.filters, attention: null } })),
  setSort: (sort, dir) =>
    set((s) => ({
      filters: { ...s.filters, sort, dir: sort === null ? null : (dir ?? DEFAULT_SORT_DIR[sort]) },
    })),
  clearFilters: () => set({ filters: emptyFilters }),
  toggleFilterPanel: () => set((s) => ({ filterPanelOpen: !s.filterPanelOpen })),
  setShowArchived: (v) => set({ showArchived: v }),

  openCreate: () => set({ formOpen: true, editingId: null }),
  openEdit: (editingId) => set({ formOpen: true, editingId }),
  closeForm: () => set({ formOpen: false, editingId: null }),
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false }),
  openCommandsLog: () => set({ commandsLogOpen: true }),
  closeCommandsLog: () => set({ commandsLogOpen: false }),
  openTasks: () => set({ tasksOpen: true }),
  closeTasks: () => set({ tasksOpen: false }),
  openTrash: () => set({ trashOpen: true }),
  closeTrash: () => set({ trashOpen: false }),
  openScan: () => set({ scanOpen: true }),
  closeScan: () => set({ scanOpen: false }),
}))
