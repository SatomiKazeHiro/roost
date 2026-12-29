import { Route, Routes } from 'react-router'
import { AppShell } from '@/layouts/AppShell'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Workspace } from '@/features/projects/Workspace'
import { ProjectDetailPage } from '@/pages/ProjectDetailPage'
import { AgentPage } from '@/features/agent/AgentPage'
import { EmptyState } from '@/components/ui'
import { ProjectFormDialog } from '@/features/projects/ProjectFormDialog'
import { ScanDialog } from '@/features/scan/ScanDialog'
import { SettingsDialog } from '@/features/settings/SettingsDialog'
import { CommandsLogDialog } from '@/features/diagnostics/CommandsLogDialog'
import { TaskCenter } from '@/features/updates/TaskCenter'
import { TrashDialog } from '@/features/data/TrashDialog'
import { StatusBar } from '@/layouts/StatusBar'

export function App() {
  /*
    组合根：外壳 + 那个「整个应用只有一份」的弹窗。

    「编辑资料」弹窗原来挂在外壳（`layouts/AppShell.tsx`）里，而它以前还被
    清单页与详情页各渲染过一次——宽窗口下两处同时可见，于是出现两个实例。
    挂一份是对的，**挂在哪一层才是问题**：`components/` 是通用层，一挂上去
    这一层就认识了 `features/projects`，而「通用层不认识业务」正是它之所以
    通用的原因。挂到组合根上，唯一性一点没变，方向正回来了。
  */
  return (
    <>
      <AppShell statusBar={<StatusBar />}>
        {/* 兜住页面渲染期的异常：只炸内容区，外壳（标题栏）还能用，
            所以用户仍然点得回清单，而不是白屏。 */}
        <ErrorBoundary>
          <Routes>
            {/*
              清单工作区是**一个布局路由**：`/` 与 `/projects/:id` 渲染同一个界面，
              区别只在右边那栏有没有内容。这样深链（书签、外部跳转、浏览器前进后退）
              照旧有效——打开 `/projects/5` 就是「清单 + 5 号项目的详情」，
              而不是另一个页面。
            */}
            <Route element={<Workspace />}>
              {/*
                `/` 没有子路由元素：**没选中项目时清单下面就是什么都不渲染**。
                原来的「还没选中项目」占位说的是右边那一栏，而那一栏已经没有了。
              */}
              <Route path="/" element={null} />
              <Route path="/projects/:id" element={<ProjectDetailPage />} />
            </Route>
            {/*
              Agent 是全宽对话视图：不挤占清单工作区，也不参与清单的布局路由。
              流由 store 的模块级管理持有，切到清单页时继续在后台收事件。
            */}
            <Route path="/agent" element={<AgentPage />} />
            <Route path="/agent/:sessionId" element={<AgentPage />} />
            {/*
              `/preview`（开发用图标预览页）已经删掉：它无条件挂在路由上，打包产物里
              也走得到，却不是产品功能。图标规格改由 `assets/types/README.md` 与
              图标测试盯住。
            */}
            <Route
              path="*"
              element={
                <div className="p-6">
                  <EmptyState title="没有这个页面" body="地址栏里的路径不对。回清单看看。" />
                </div>
              }
            />
          </Routes>
        </ErrorBoundary>
      </AppShell>
      {/* 「整个应用只有一份」的弹窗。命令日志是排查工具，与设置解耦。 */}
      <ProjectFormDialog />
      <ScanDialog />
      <SettingsDialog />
      {/*
        回收站也是全局弹窗：设置 →「数据」的入口与清单页移出后的撤销条都会打开它，
        所以和其余全局弹窗一样挂在组合根上、只此一份。排在设置后面：两个都开着时
        它盖在设置上面，关掉之后回到设置。
      */}
      <TrashDialog />
      <CommandsLogDialog />
      {/* 任务中心同样全应用只有这一份：入口在工具条，但任务可能来自任意页面 / 入口。 */}
      <TaskCenter />
    </>
  )
}
