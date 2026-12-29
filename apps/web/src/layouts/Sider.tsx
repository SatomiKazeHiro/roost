import { useLocation, useNavigate } from 'react-router'
import { Bot, FolderGit2, Settings, Terminal } from 'lucide-react'
import { useUiStore } from '@/store/ui'

/**
 * 左侧窄导航条（Sider）：上面是**页面菜单**，下面是**全局动作**。
 *
 * 它不属于任何页面——仓库页自己的控件（过滤面板）住在 `Workspace` 的
 * `split` 里，和这里没有任何关系。这条边界是刻意守住的：将来加新页面，
 * 往 `pages` 数组里添一项即可，页面的内部布局一概不过问这里。
 *
 * 为什么用窄条：导航只有「这是哪个页面」一个职责，图标就够说清了；
 * 需要文字的场合（首次使用、读屏）交给 `title` 与 `aria-label`——
 * 纯图标控件的可访问名规矩和工具条那排按钮一致。
 *
 * 底部只有两个完整的入口：命令日志（在弹窗里看软件自己跑过的 git 命令）与设置。
 * 原来这里还有一枚禁用的「主题切换」占位按钮；没做完的东西不放一个点了没反应的
 * 按钮，已经删掉——等真做主题时再把它加回来。
 */
const pages = [
  {
    key: 'repos',
    label: '仓库',
    Icon: FolderGit2,
    match: /^\/(projects(\/|$)|$)/,
    to: '/',
    title: '仓库：本地仓库清单',
  },
  {
    key: 'agent',
    label: 'Agent',
    Icon: Bot,
    match: /^\/agent(\/|$)/,
    to: '/agent',
    title: 'Agent：对话式仓库助手',
  },
]

export function Sider() {
  const location = useLocation()
  const navigate = useNavigate()
  const openSettings = useUiStore((s) => s.openSettings)
  const openCommandsLog = useUiStore((s) => s.openCommandsLog)

  return (
    <nav aria-label="主导航" className="sider">
      <div className="sider-top">
        {pages.map(({ key, label, Icon, match, to, title }) => {
          const active = match.test(location.pathname)
          return (
            <button
              key={key}
              type="button"
              aria-label={label}
              aria-current={active ? 'page' : undefined}
              title={title}
              onClick={() => navigate(to)}
              className={`sider-item ${active ? 'sider-item-active' : ''}`}
            >
              <Icon size={18} aria-hidden />
            </button>
          )
        })}
      </div>

      <div className="sider-bottom">
        <button
          type="button"
          aria-label="命令日志"
          title="命令日志：这个软件自己跑了哪些 git 命令"
          onClick={openCommandsLog}
          className="sider-item"
        >
          <Terminal size={18} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="设置"
          title="设置：清单、数据（导出/导入/回收站）与联网检查的参数"
          onClick={openSettings}
          className="sider-item"
        >
          <Settings size={18} aria-hidden />
        </button>
      </div>
    </nav>
  )
}
