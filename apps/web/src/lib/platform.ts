/**
 * 平台能力：**web 与桌面壳的差异只允许出现在这个文件里**。
 *
 * 同一个界面要跑在两个环境里：
 *
 * | | 浏览器（`pnpm dev` 里那个页面） | 桌面壳（Tauri 窗口） |
 * |---|---|---|
 * | 窗口控件 | 没有真窗口可控制 → 不画 | 最小化 / 最大化 / 关闭 |
 * | 选目录 | 只能**手输**路径 | 能开系统目录选择框 |
 * | 打开外链 | 交给新标签页 | 交给系统默认浏览器（shell 插件） |
 * | 打开目录 | 没有文件管理器 → 不画 | 系统文件管理器（自定义命令） |
 * | 关窗 | 没有真窗口可关（也不画按钮） | 监听原生关窗事件 `onCloseRequested` |
 *
 * 这些差异如果散在组件里（每个调用点各写一次 `if (window.__TAURI__)`），结果一定
 * 是**某处漏了**：漏在浏览器里只是少一个按钮（没人发现），漏在桌面壳里就是点了
 * 没反应——而它只在打包形态下现形，正是最难查的那一类。所以收成这一个模块，
 * 并由 `platform.guard.test.ts` 在测试里钉住「别处不许碰 `__TAURI__`」。
 *
 * ## 三条规矩
 *
 * 1. **只有这个文件能碰 `window.__TAURI__`**（`apps/web/src/lib/platform.guard.test.ts`
 *    会扫 `src` 源码，别处出现就红）。唯一例外是 `apps/web/index.html` 的启动壳：
 *    那一刻业务包还没下载，import 不了模块；它只负责窗口按钮接线和一次存活上报，
 *    别把业务判断搬过去。
 * 2. **刻意不引 `@tauri-apps/api`**：那会把 Tauri 那套打进浏览器开发包，换壳时整块重写。
 *    这里只依赖「注入了一个带这些方法的全局对象」这一件事，谁来注入都认。
 *    全局对象由壳在**页面任何脚本之前**注入（`src-tauri/tauri.conf.json` 的
 *    `withGlobalTauri: true`）。
 * 3. **不静默兜底**：能力缺了就是缺了——`capabilities()` 说 false，界面不画那个控件；
 *    真被调用到而不可用，**抛 `PlatformError`**。返回值里的 `null` 只有一个含义：
 *    **用户点了取消**。把「不可用」也做成 `null`，等于把故障伪装成正常操作。
 *
 *    （唯一的例外是 `onWindowCloseRequested`：原生关窗监听是「有则更好」的保护，
 *    旧壳没有它时返回 `null`，让自绘关闭按钮仍能工作；见该函数说明。）
 */

import { clientLog } from './clientLog'

/** 哪一项能力。错误里带着它，界面才知道该说哪句话。 */
export type PlatformCapability = 'window-controls' | 'native-folder-picker' | 'open-external' | 'open-directory'

/**
 * 平台操作失败。**用途是给排查留线索**，所以两件事必须都有：
 * `capability`（缺的是哪一项）与 `cause`（底层原来抛了什么）。
 */
export class PlatformError extends Error {
  constructor(
    readonly capability: PlatformCapability,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'PlatformError'
  }
}

/**
 * 原生关窗事件（Tauri v2 的 `tauri://close-requested`，Alt+F4 / 任务栏关闭 / 系统菜单
 * 都会触发）。调 `preventDefault()` 即取消这次关闭——窗口不会消失，等调用方决定
 * 什么时候真正关。
 */
export type CloseRequestEvent = { preventDefault(): void }

/**
 * 原生关窗回调。可以同步也可以异步（Tauri 的 `onCloseRequested` 会等它返回）；
 * 但**想拦截就必须在第一个 `await` 之前同步调 `preventDefault()`**——那之后
 * Tauri 已经根据事件的 preventDefault 状态决定要不要销毁窗口了。
 */
export type CloseRequestHandler = (event: CloseRequestEvent) => void | Promise<void>

/**
 * `onCloseRequested` 的返回值。Tauri v2 是 `Promise<取消监听函数>`；旧壳/其他实现
 * 可能直接回一个函数。兼容这两种，调用方拿到的一定是「可调用的取消函数」或 `null`。
 */
type CloseRequestRegistration = (() => void) | Promise<(() => void) | void> | void

/** 桌面窗口能做的三件事。**方法而不是布尔量**：见下面 `currentWindow()` 的说明。 */
export interface DesktopWindow {
  minimize: () => Promise<void>
  toggleMaximize: () => Promise<void>
  close: () => Promise<void>
  startDragging: () => Promise<void>
  /**
   * 拦截原生关窗。**可选**：旧壳没有它，`currentWindow()` 不能把它当成必备项，
   * 否则整个标题栏（最小化 / 最大化 / 关闭三枚按钮）在旧壳里会直接消失。
   */
  onCloseRequested?: (handler: CloseRequestHandler) => CloseRequestRegistration
}

/** 当前环境能做什么。每一项都可以单独缺，界面按它决定画不画。 */
export interface Capabilities {
  /** 有真窗口可控制（桌面壳）→ 标题栏右侧的三个按钮 */
  windowControls: boolean
  /** 能开系统目录选择框（桌面壳 + dialog 插件）→ 路径输入框旁边的「选择目录…」 */
  nativeFolderPicker: boolean
}

interface TauriWindowModule {
  /**
   * v2 的形态：`__TAURI__.window` 是**模块命名空间**，窗口实例从 getCurrentWindow() 拿。
   * 老代码直接读 `__TAURI__.window.minimize`，那在 v2 里永远是 undefined
   * ——于是标题栏那三个按钮在打包形态里根本画不出来（只在浏览器里"看不见"，不报错）。
   */
  getCurrentWindow?: () => Partial<DesktopWindow> | null
  minimize?: () => Promise<void>
  toggleMaximize?: () => Promise<void>
  close?: () => Promise<void>
  startDragging?: () => Promise<void>
  /** 兼容「方法直接挂在模块对象上」的旧形态；v2 的窗口实例从 getCurrentWindow() 拿。 */
  onCloseRequested?: (handler: CloseRequestHandler) => CloseRequestRegistration
}

interface OpenDialogOptions {
  directory?: boolean
  multiple?: boolean
  title?: string
}

interface TauriDialogModule {
  open?: (options: OpenDialogOptions) => Promise<string | string[] | null>
}

interface TauriCoreModule {
  /** 所有插件命令的底层通道（`invoke('plugin:dialog|open', …)`） */
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

interface TauriGlobal {
  window?: TauriWindowModule
  dialog?: TauriDialogModule
  core?: TauriCoreModule
}

function tauri(): TauriGlobal | null {
  return (globalThis as { __TAURI__?: TauriGlobal }).__TAURI__ ?? null
}

/**
 * 打开目录选择框的那条路，返回 `null` = 这个环境没有这项能力。
 *
 * 两条路，**优先用插件自己的 JS API**：
 * 1. `__TAURI__.dialog.open(...)`：插件 JS 也在全局里时（更直接，参数就是插件的参数）；
 * 2. `__TAURI__.core.invoke('plugin:dialog|open', { options })`：`withGlobalTauri`
 *    只保证**核心** API 在全局里，插件 JS 不一定被一起注入。这个应用刻意不引
 *    `@tauri-apps/plugin-dialog`（见文件头第 2 条），所以这条兜底是实际会走到的路。
 *    它要求 Rust 侧注册了 dialog 插件 + capability 给了 `dialog:allow-open`；
 *    没给的话命令不存在，**点下去会如实报错**（而不是让按钮消失、让人以为没做）。
 */
function openDirectoryVia(): ((options: OpenDialogOptions) => Promise<unknown>) | null {
  const t = tauri()
  const direct = t?.dialog?.open
  if (typeof direct === 'function') return (options) => direct(options)
  const invoke = t?.core?.invoke
  if (typeof invoke === 'function') return (options) => invoke('plugin:dialog|open', { options })
  return null
}

/**
 * 当前窗口对象本身（不校验它有哪些方法）。
 *
 * 拆出来是为了让 `onWindowCloseRequested` 只关心 `onCloseRequested` 在不在：
 * 原生关窗保护和窗口控件是两件事，不该因为某个控件方法缺失就一起失效。
 * 两种形态都认（v2 的 `getCurrentWindow()` 与「对象上直接挂方法」）。
 */
function currentWindowObject(): Partial<DesktopWindow> | null {
  const w = tauri()?.window
  if (!w) return null
  const win = typeof w.getCurrentWindow === 'function' ? w.getCurrentWindow() : w
  return win ?? null
}

/**
 * 「现在是不是跑在桌面窗口里」→ 返回那三枚方法。
 *
 * 返回的是**方法**而不是布尔量：窗口还没初始化好时全局对象可能已经在，但方法还没挂上，
 * 只判断「有没有这个对象」会得到一个假的肯定。
 *
 * 只要求 minimize / toggleMaximize / close 三枚（标题栏真的会画的那些）；
 * `onCloseRequested` 是后来加的可选项，**不能**进这个必需清单。
 */
function currentWindow(): DesktopWindow | null {
  const win = currentWindowObject()
  if (!win) return null
  const needed = ['minimize', 'toggleMaximize', 'close'] as const
  return needed.every((k) => typeof win[k] === 'function') ? (win as DesktopWindow) : null
}

/** 窗口控件能不能显示。没有真窗口可控制时返回 null，调用方自己决定画不画。 */
export function desktopWindow(): DesktopWindow | null {
  return currentWindow()
}

/**
 * 订阅原生关窗事件（Alt+F4 / 任务栏关闭 / 系统菜单）。返回取消监听函数。
 *
 * 三种「没有」都返回 `null`，让调用方退回到「只保护自绘关闭按钮」：
 * 1. 浏览器里开发（没有 `__TAURI__`）；
 * 2. 旧壳没有 `onCloseRequested`（能力是后加的，不能假设它一定在，否则旧壳整条
 *    标题栏会消失）；
 * 3. 订阅失败（例如 capability 漏了 `core:event:default`）——**不能把界面搞挂**：
 *    自绘关闭按钮仍走 `appClose` 守卫，原生关窗退化为 Tauri 默认关闭行为。
 *
 * 兼容 `onCloseRequested` 返回 Promise（Tauri v2）或直接返回取消函数（旧实现）。
 * 注意：Tauri v2 的 `onCloseRequested` 在回调**没有** `preventDefault()` 时会自己
 * 调 `window.destroy()` 收尾（需要 capability 里的 `core:window:allow-destroy`）；
 * 这不是我们的责任，但写 capability 时必须知道这一条。
 */
export async function onWindowCloseRequested(
  handler: CloseRequestHandler,
): Promise<(() => void) | null> {
  const win = currentWindowObject()
  const register = win?.onCloseRequested
  if (!win || typeof register !== 'function') return null
  try {
    const result = await register.call(win, handler)
    if (typeof result === 'function') return result
    // 订阅成功但没给取消函数（极旧的壳）：给一个空操作，卸载时照常调用即可
    return () => {}
  } catch (cause) {
    // 不抛：注册监听失败的最坏结果是 Alt+F4 不经过确认；不能因此让标题栏/界面崩溃
    // 同时留一条客户端日志：旧壳少了 capability 时，这条就是诊断包里唯一的线索
    const detail = cause instanceof Error ? cause.message : String(cause)
    const message = `监听原生关窗事件失败，Alt+F4 不会经过关窗保护：${detail}`
    console.warn(`[platform] ${message}`, cause)
    clientLog('warn', 'close.native_listen_failed', message, { cause: detail })
    return null
  }
}

/**
 * 告诉壳「窗口已经有可用的控件」。
 *
 * 壳的窗口是 `decorations(false)` 建的，窗口控件是前端画的——**页面起不来时
 * 那个窗口连关闭按钮都没有**（实测踩过：只能从任务栏右键关）。所以壳建窗后
 * 等这一声上报，宽限内等不到就把系统标题栏还回来（`src-tauri/src/lib.rs` 的
 * `watch_title_bar`）。这里发出去就算完成使命，不读回执。
 *
 * **这一声不是唯一的来源**：`apps/web/index.html` 的启动壳在 HTML 解析时就先
 * 报过一次（慢网下 React 还没下载完，但标题栏已经画出来了）。这次调用是 React
 * 挂载后的兜底，重复上报无害（壳侧只有一个 bool）。
 *
 * 浏览器里没有壳，静默跳过；壳侧命令还没就绪（老壳）也静默——
 * 这条上报失败的最坏结果只是壳多等几秒再把标题栏还回来，不影响界面本身。
 */
export function notifyAppMounted(): void {
  const invoke = tauri()?.core?.invoke
  if (typeof invoke !== 'function') return
  invoke('app_mounted').catch(() => {})
}

/** 当前环境的能力清单。**每次现算**：窗口/插件可能在挂载之后才就绪，缓存会缓存一个假的「没有」。 */
export function capabilities(): Capabilities {
  return {
    windowControls: currentWindow() !== null,
    nativeFolderPicker: openDirectoryVia() !== null,
  }
}

/** 能不能开系统目录选择框。界面用它决定「选择目录…」那枚按钮画不画。 */
export function canPickDirectory(): boolean {
  return capabilities().nativeFolderPicker
}

/**
 * 开系统目录选择框，返回选中的绝对路径。
 *
 * - **`null` = 用户取消**（关掉对话框 / 按 Esc）；
 * - **抛 `PlatformError` = 这项能力不可用或失败**。两种不可用要说清是哪一种，
 *   因为排查方向完全不同：浏览器里根本没有这个能力（正常，手输就行），
 *   而桌面壳里缺 dialog 插件是**配置漏了**（`src-tauri` 的 Cargo 依赖 + capability）。
 *
 * 路径**原样返回**，不转斜杠：归一化是服务端的事（`apps/server/src/lib/paths.ts`
 * 的 `toAbsolutePath`），前端再转一份就是第二套规则——UNC 路径那种
 * `\\server\share` 正是两边各转一次会转坏的东西。
 */
export async function pickDirectory(title?: string): Promise<string | null> {
  const open = openDirectoryVia()
  if (!open) {
    throw new PlatformError(
      'native-folder-picker',
      tauri()
        ? '桌面壳里没有 dialog 插件，打不开目录选择框（src-tauri 的 Cargo 依赖与 capability 要一起加）'
        : '浏览器里没有系统目录选择框，只能手输路径',
    )
  }

  let picked: unknown
  try {
    picked = await open({ directory: true, multiple: false, ...(title ? { title } : {}) })
  } catch (cause) {
    throw new PlatformError(
      'native-folder-picker',
      `打开目录选择框失败：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }

  if (picked === null || picked === undefined) return null
  // multiple: false 时正常回一个字符串；回了数组也不当错误，取第一个
  if (typeof picked === 'string') return picked
  if (Array.isArray(picked)) return typeof picked[0] === 'string' ? picked[0] : null
  // 回来的值读不懂：不猜，报出来（排查时这句 message 是唯一线索）
  throw new PlatformError(
    'native-folder-picker',
    `目录选择框返回了读不懂的值：${JSON.stringify(picked).slice(0, 120)}`,
  )
}

/**
 * 把外部地址交给**系统默认程序**打开，不在 webview 里导航。
 *
 * ## 为什么不让 `<a target="_blank">` 自己跳
 *
 * 桌面壳里那一下的去向由 WebView2 决定：可能开一个新窗口、可能什么都不发生，
 * 也可能把当前界面导航走。三种都不是「打开电脑上的浏览器」。所以链接组件
 * （`components/ExternalLink.tsx`）先拦掉点击、弹确认，再走到这里。
 *
 * ## 两条路
 *
 * - **浏览器**：`window.open(..., '_blank', 'noopener,noreferrer')`。带 `noopener`
 *   时返回值恒为 `null`，所以**不能**用它判断是否被弹窗拦截；这是 dev 形态，
 *   不额外兜底。
 * - **桌面壳**：`tauri-plugin-shell` 的 `plugin:shell|open`。它调系统默认浏览器
 *   （`mailto:` 是邮件客户端），并且 shell 插件的默认 open scope 只放行
 *   `http(s)://` / `mailto:` / `tel:`。capability 里必须放行 `shell:allow-open`，
 *   否则命令不存在——这里会如实抛 `PlatformError`，不静默吞掉。
 *
 * 只放行 `http(s)://` 与 `mailto:`：和 `features/readme/urlPolicy.ts` 的链接白名单
 * 同一档。`file:`、`javascript:`、`data:` 一律不碰（最后一道防线在平台层，
 * 不指望每个调用点自己记得）。
 */
export function openExternal(url: string): Promise<void> {
  const value = url.trim()
  if (!/^(https?:\/\/|mailto:)/i.test(value)) {
    return Promise.reject(
      new PlatformError('open-external', `只允许打开 http(s):// 或 mailto: 地址：${value}`),
    )
  }

  const t = tauri()
  if (!t) {
    // 必须在任何 await 之前调用：弹窗拦截看的是「这一下点击还在不在手势里」
    window.open(value, '_blank', 'noopener,noreferrer')
    return Promise.resolve()
  }

  const invoke = t.core?.invoke
  if (typeof invoke !== 'function') {
    return Promise.reject(
      new PlatformError('open-external', '桌面壳没有 IPC 通道，打不开外部链接'),
    )
  }

  return invoke('plugin:shell|open', { path: value }).then(
    () => undefined,
    (cause) => {
      throw new PlatformError(
        'open-external',
        `打开外部链接失败：${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      )
    },
  )
}

/** 能不能打开本地目录。浏览器里没有系统文件管理器，返回 false；桌面壳里 true。 */
export function canOpenDirectory(): boolean {
  return typeof tauri()?.core?.invoke === 'function'
}

/**
 * 在系统文件管理器里打开一个本地目录。
 *
 * 只对桌面壳有意义。走的是**自定义命令** `open_directory`（`src-tauri/src/lib.rs`），
 * 不是 shell 插件的 `open`：插件的 open scope 只放行 URL，本地路径会被它拒；
 * 把 scope 放宽到本地路径等于把「打开任意文件」的权限交给页面。Rust 侧只接受
 * 绝对路径 + `is_dir()`，两条件都不满足就报错，由界面显示原因。
 */
export function openDirectory(path: string): Promise<void> {
  const value = path.trim()
  if (!value) {
    return Promise.reject(new PlatformError('open-directory', '目录路径是空的'))
  }

  const invoke = tauri()?.core?.invoke
  if (typeof invoke !== 'function') {
    return Promise.reject(
      new PlatformError('open-directory', '浏览器里没有系统文件管理器，打不开本地目录'),
    )
  }

  return invoke('open_directory', { path: value }).then(
    () => undefined,
    (cause) => {
      throw new PlatformError(
        'open-directory',
        `打开目录失败：${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      )
    },
  )
}
