import type { ApiErrorBody } from '@git-nest/core'

/*
  ============================================================================
  API 基地址：**这是全应用唯一的收口**，所有 `/api` 拼接都必须走 `apiUrl()`。
  ============================================================================

  ## 为什么需要它

  浏览器里开发时，界面与 API 的关系由 vite 代理维持：页面自己发 `/api/…`（同源，
  **相对路径**），vite 把它转到 `http://127.0.0.1:36379`。代理是 dev server 的功能。

  打包成桌面应用之后**没有 dev server、也就没有代理**：页面的来源变成 Tauri 的
  自定义协议（Windows 上是 `http://tauri.localhost`），于是相对路径 `/api/…`
  会打到 **webview 自己身上**，一个请求都到不了服务端。表现是
  「dev 下一路正常，装出来整个界面是空的」——最难查的那一类。

  所以打包形态下地址必须由壳给：壳在**页面加载前**注入
  `globalThis.__GIT_NEST_API_BASE__`（见 `src-tauri/src/lib.rs` 里
  `WebviewWindowBuilder::initialization_script` 的用法），这里把它读出来。

  ## 为什么是「壳注入」而不是构建期钉死

  端口可被 `GIT_NEST_PORT` 覆盖（见 README）。构建期用 Vite `define` 把 `36379`
  写死，会制造一个很难查的组合故障：用户改了端口 → 服务端监听新端口、前端还在
  打旧端口 → 报「连不上后端」，而那条报错**不会告诉你是端口没跟上**。
  这与 `src-tauri/tauri.conf.json` 里 CSP 的 `connect-src` **只写 host、不写端口**
  是同一个道理：地址是运行期事实，就不该在构建期定稿。

  ## 拿不到就退回相对路径

  空串是**正常状态**，不是错误：浏览器里开发、以及所有现有测试都没有这个全局量，
  此时行为必须与从前**一模一样**（`/api/…`，走 vite 代理）。
*/

/** 壳注入的全局变量名。与 `src-tauri/src/lib.rs` 里那串字符串必须一致。 */
const BASE_GLOBAL = '__GIT_NEST_API_BASE__'

/**
 * 把注入值规范化成可用的基地址；不可用就返回空串（= 用相对路径）。
 *
 * 为什么要校验而不是拿起来就用：这是**跨进程传进来的字符串**，写错了（少个协议头、
 * 值是 `undefined` 的字面量、根本不是字符串）会静默产生一个谁也不认识的地址，
 * 而表现和「服务没起来」一模一样——又是一个要查很久的故障。
 * 这里只做两件事：认不出就退回相对路径（旧行为一定是对的），
 * 认得出就把结尾的斜杠去掉（好拼）。
 */
function normalizeBase(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const value = raw.trim()
  if (value === '') return ''
  try {
    // 只有完整 URL 才算数；相对路径在这里会抛，正好落回空串
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return value.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * API 基地址（**不含**结尾斜杠）。空串 = 用相对路径走 vite 代理。
 *
 * 刻意是**函数**而不是模块级常量：模块级常量会把第一次读到的值固化下来，
 * 于是「注入之后」那条用例永远测不到（同一个模块实例换不掉）。
 */
export function apiBase(): string {
  return normalizeBase((globalThis as Record<string, unknown>)[BASE_GLOBAL])
}

/**
 * 拼一个 API 地址。`path` 是 `/api` **之后**的那一段（`/projects`、`/projects/7/logo`…）。
 *
 * **所有** `/api` 拼接都必须经过它，目前的四个调用点：
 * - `fetch`（本文件）
 * - `EventSource`（`features/updates/taskStream.ts`）
 * - `<img src>`（`features/projects/ProjectLogo.tsx`）
 * - 客户端错误上报（`lib/clientLog.ts` 的 `POST /client-log`；本文件把 `apiUrl` 交给它）
 *
 * 各写一份的后果不是报错，而是**悄悄漏掉一处**——而漏掉的那一处只在打包后现形，
 * dev 下永远正常。所以这个函数是这个文件存在的理由。
 */
export function apiUrl(path: string): string {
  // 归一化成「恰好一个前导斜杠」，免得拼出 `//projects` 或 `api/projects`
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `${apiBase()}/api${normalized}`
}

/**
 * 进界面之前等后端就绪。
 *
 * 桌面壳建窗与 sidecar 启动是并行的：首屏比 Node 的 listen 早几百毫秒是常态。
 * 不等的话，第一个 `GET /projects` 会先失败一次、由 React Query 重试才成功——
 * 界面可能闪一下错误，日志里还会留下一条假的「连不上后端」。这里在挂载 React
 * 之前用 `/api/health` 轻量轮询；超时（例如 sidecar 真没起来）就照常挂载，让
 * 正常的错误界面与错误上报去说明问题，不把人永远挡在门外。
 */
export async function waitForApiReady(
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 5_000
  const intervalMs = options.intervalMs ?? 150
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const res = await fetch(apiUrl('/health'), { cache: 'no-store' })
      if (res.ok) return true
    } catch {
      // 还连不上——接着等；这里不触发 api.network 上报（启动竞态不是故障）
    }
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message)
  }
}

/*
  ============================================================================
  错误上报：API 失败时把线索送给 `clientLog`（最终写进服务端 `logs/app.log`）。
  ============================================================================

  为什么这里是**动态** import：`clientLog.ts` 需要 `apiUrl()`（全应用唯一的 `/api`
  收口，就在本文件），所以它静态依赖本文件；本文件若再静态 import 回去，两个模块
  在初始化期就形成静态环。动态 import 把这条反向边拆到运行时，`clientLog.ts` 可以
  在模块顶层定义时安全地拿到已初始化的 `apiUrl`。

  为什么还要在模块加载时预热：常规路径里 `main.tsx` 早就 import 了 `clientLog`，
  第一次出错时函数已经在手里，上报是**同步入队**的；只有极早期（预取还没完成）才
  退化成等 import 完成后补报。两条路都不改下面原本要抛的 `ApiError`。
*/
type ClientLogger = (level: 'error', event: string, message: string, detail?: unknown) => void

let clientLogger: ClientLogger | null = null
let clientLoggerLoading: Promise<void> | null = null

function loadClientLogger(): Promise<void> {
  if (clientLogger) return Promise.resolve()
  clientLoggerLoading ??= import('./clientLog')
    .then((module) => {
      clientLogger = module.clientLog
    })
    .catch(() => {
      // 上报模块加载失败不能拖累 API：清掉在途记录，下一次错误再试
      clientLoggerLoading = null
    })
  return clientLoggerLoading
}

// 启动即预热（不阻塞任何事）：正常情况下第一次错误发生时它已经就绪
void loadClientLogger()

/** 尽力上报 API 错误。**任何失败都吞掉**——绝不能让上报替换掉原本要抛的 ApiError。 */
function reportClientError(event: string, message: string, detail: unknown): void {
  try {
    if (clientLogger) {
      clientLogger('error', event, message, detail)
      return
    }
    void loadClientLogger()
      .then(() => {
        try {
          clientLogger?.('error', event, message, detail)
        } catch {
          // 上报失败不影响已经发生的业务错误
        }
      })
      .catch(() => {})
  } catch {
    // 同上：上报是旁路
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase()
  /*
    上报自身走裸 fetch（见 clientLog.ts），正常情况下不会经过这里；但若有人用
    api.post('/client-log')，这里的失败也不能再上报一次——否则就是递归。
  */
  const selfLog = path.replace(/^\/+/, '').split('?')[0] === 'client-log'

  let res: Response
  try {
    res = await fetch(apiUrl(path), {
      ...init,
      headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    })
  } catch {
    const message = '连不上后端，确认 apps/server 还在跑'
    if (!selfLog) reportClientError('api.network', message, { method, path })
    throw new ApiError(0, 'network', message)
  }

  const text = await res.text()
  /*
    响应不一定是 JSON：dev server 正在重启、代理出错、vite 直接回了 index.html
    都会给出 HTML。裸 `JSON.parse` 抛的是 SyntaxError，而调用方到处都在判
    `e instanceof ApiError` —— 这种失败在界面上会**完全静默**（连错误提示都没有）。
    统一包成 ApiError，让它走到正常的错误展示路径上。
  */
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      const message = `后端返回的不是 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`
      // 非 JSON 是「代理 / dev server / 壳回了 HTML」这类坏响应，不分状态码都值得报
      if (!selfLog) {
        reportClientError('api.response', message, {
          method,
          path,
          status: res.status,
          code: 'bad_response',
        })
      }
      throw new ApiError(res.status, 'bad_response', message)
    }
  }

  if (!res.ok) {
    const body = (data ?? {}) as Partial<ApiErrorBody>
    const code = body.code ?? 'unknown'
    const message = body.message ?? `请求失败（${res.status}）`
    /*
      只上报 5xx（服务端自己坏了）。4xx 是用户输入 / 业务拒绝，服务端处理时已经
      记过一条；再从前端报一遍只会把同一件事写两次。坏响应在上面单独处理。
    */
    if (!selfLog && res.status >= 500) {
      reportClientError('api.response', message, { method, path, status: res.status, code })
    }
    throw new ApiError(res.status, code, message, body.issues ?? [])
  }
  return data as T
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'PUT', body: JSON.stringify(body) }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
}
