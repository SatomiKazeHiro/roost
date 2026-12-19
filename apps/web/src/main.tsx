import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { App } from './App'
import { waitForApiReady } from './lib/api'
import { installGlobalErrorLogging } from './lib/clientLog'
import { notifyAppMounted } from './lib/platform'
import './index.css'

/*
  在渲染之前挂上全局错误监听：渲染期 / 事件里的未捕获异常（没被 ErrorBoundary 接住的）
  会连同 ErrorBoundary / API 失败 / 关窗失败一起写进服务端日志，导出诊断包时一起带上。
  幂等；只在入口调这一次。`pagehide` / `visibilitychange` 的队列刷新也由它一并挂上。
*/
installGlobalErrorLogging()

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      /*
        窗口聚焦时重取：自动检查（auto-fetch）在后台每 30 分钟跑一轮，用户切走
        再切回来时，清单/详情的「上次检查 / 落后数」可能已经变了。

        与 `staleTime: 10_000` 的关系：聚焦重取**只对已经过期的查询**生效
        ——10 秒内刚取过的数据不会因为切一下窗口就再打一遍；超过 10 秒没取的
        才会在聚焦时刷新。短时间来回切窗口不会把本机接口打爆。

        自动检查完成后的**精确失效**不靠聚焦：`useAutoFetchWatch` 只盯自动检查状态接口
        返回的 `last.at` 变化，12 秒轮询一次；两者互补——
        窗口一直开着靠轮询，切回前台靠聚焦 + 轮询立刻补上。
      */
      refetchOnWindowFocus: true,
      retry: 1,
      staleTime: 10_000,
    },
  },
})

/*
  先等后端就绪再挂载：桌面壳里窗口与 sidecar 并行启动，直接挂载会让首屏请求
  偶尔赶在 Node listen 之前失败一次（界面闪错 + 日志里一条假的 api.network）。
  等不到也照常挂载（`waitForApiReady` 有超时），让真实错误照常显示与上报。
*/
void (async () => {
  await waitForApiReady()
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  )

  // 启动壳（index.html）已经先报过一次；这一次是 React 挂载后的兜底。
  // 壳的看门狗收不到任何一声才会把系统标题栏还回来（页面没起来时窗口没有关闭按钮）。
  // 浏览器环境里它是静默 no-op。
  notifyAppMounted()
})()
