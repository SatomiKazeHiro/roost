import type { ReactNode } from 'react'
import { CloseGuard } from '@/components/CloseGuard'
import { TitleBar } from '@/components/TitleBar'
import { Sider } from './Sider'

/**
 * 窗口外壳：标题栏 / 主体。
 *
 * **根节点不滚。** 原来这里是 `min-h-screen flex-col` + 粘性顶栏，也就是一个
 * 会滚的网页文档：页面自己滚、顶栏浮在上面、选中提示浮在底部。
 * 桌面软件的窗口是固定的一屏，纵向空间由两条带（标题 / 主体）占掉，
 * 滚动只发生在「主体」里面——所以真正要滚的是哪一栏，取决于它有多长，
 * 而不是取决于谁加了 `sticky`。
 *
 * 布局规则都写在 `index.css` 的「窗口骨架」一节里，这里只负责把带拼起来。
 *
 * **为什么这个文件在 `layouts/` 而不是 `components/`**：`components/` 是通用层
 * （按钮、弹窗、图标），它必须能不认识任何 feature——否则「通用层 → 业务」这条
 * 反向依赖就会出现，而这个仓库已经踩过一次（「编辑资料」弹窗曾挂在这个文件里，
 * 于是通用层认识了 `features/projects`）。外壳不是通用组件：它是这一屏的骨架，
 * 将来也可能要拼装业务组件。所以它在布局这一层。
 * 分开放，是为了让那条规矩**一眼看得出来**，而不是靠人记着。
 */
export function AppShell({
  children,
  statusBar,
}: {
  children: ReactNode
  /**
   * 底部状态栏（`StatusBar`）。由组合根 `App.tsx` 传入而不是在这里直接渲染：
   * 它要读业务查询（自动检查状态、项目计数），而 `AppShell` 在测试里会被
   * 单独渲染（没有 QueryClient）；外壳本身保持「不认识数据」。
   */
  statusBar?: ReactNode
}) {
  return (
    <div className="app">
      <TitleBar />
      {/*
        关窗保护只挂这一份：注册守卫并监听原生关窗（Alt+F4），确认框也由它渲染。
        不订阅 store、平时渲染 null，所以放在外壳里不会影响布局或数据请求。
      */}
      <CloseGuard />
      <div className="body">
        <Sider />
        <main className="content">
          {/*
            路由内容与底部状态栏是 `.content` 的两行（`minmax(0, 1fr)` + `auto`）：
            状态栏固定占底部一行，不随列表 / 详情滚动；没有 `statusBar` 时第二行高 0。
          */}
          <div className="content-body">{children}</div>
          {statusBar ?? null}
        </main>
      </div>
    </div>
  )
}
