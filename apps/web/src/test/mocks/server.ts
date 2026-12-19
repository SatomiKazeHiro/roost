import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { builtinCategoryList } from '@git-nest/core'

/** 清单页与更新面板用到的接口 */
export const handlers = [
  http.get('/api/settings', () =>
    HttpResponse.json({
      settings: {
        gitTimeoutMs: 120_000,
        concurrency: 4,
        confirmThreshold: 20,
        readmeImages: false,
        scanDirs: [],
        imageHosts: [],
      },
    }),
  ),
  /*
    分类：默认就返回内置四个。

    必须有一条兜底：左栏 / 添加项目的表单 / 详情页 / 设置**都会读它**，而这里
    `server.listen({ onUnhandledFrame: 'error' })`（见 `test/setup.ts`）——没 mock 的
    请求会让用例直接失败。少了这条，上面那四处每加一个用例都得自己补一遍。
  */
  http.get('/api/categories', () => HttpResponse.json({ categories: builtinCategoryList() })),
  /*
    数据库备份列表：设置 →「数据」组一挂载就会读它（`GET /api/data/backups`）。
    这里给一条「有备份目录、还没有备份」的默认兜底，免得每个渲染设置 / 数据组的
    用例都要自己补一遍；要具体备份条目、读失败或 `dir: null` 的用例再 `server.use`
    覆盖即可。
  */
  http.get('/api/data/backups', () =>
    HttpResponse.json({
      dir: 'D:/data/git-nest/backups',
      items: [],
      retention: { manual: 10, 'pre-migration': 5, 'pre-import': 5, 'pre-purge': 3 },
    }),
  ),
  /*
    排查与日志：设置 →「数据」组一挂载就会读日志目录（`GET /api/data/logs`），
    导出诊断包（`POST /api/data/diagnostics`）也归这一块。这里给一条有目录、暂无
    日志文件的默认兜底；要具体文件、读失败、`dir: null` 或导出成功 / 失败的用例
    自己 `server.use` 覆盖。
  */
  http.get('/api/data/logs', () =>
    HttpResponse.json({
      dir: 'D:/data/git-nest/logs',
      appLog: 'D:/data/git-nest/logs/app.log',
      shellLog: 'D:/data/git-nest/logs/git-nest.log',
      diagnosticsDir: 'D:/data/git-nest/diagnostics',
      files: [],
      // 与服务端默认一致：单文件 2,000,000 字节、保留 5 份（界面读响应里的 limits，不写死）
      limits: { maxBytes: 2_000_000, keepFiles: 5 },
    }),
  ),
  http.post('/api/data/diagnostics', () =>
    HttpResponse.json({
      path: 'D:/data/git-nest/diagnostics/git-nest-diag-20261219-120000.json',
      dir: 'D:/data/git-nest/diagnostics',
      bytes: 16_384,
      generatedAt: '2026-12-19T12:00:00.000Z',
    }),
  ),
  /*
    客户端错误上报：前端任何 API 网络 / 5xx 失败、渲染错误、关窗失败都会在短延迟后
    `POST /api/client-log`。默认回 `{ok:true}` 只为了**不打断**那些专门测试失败路径
    的用例——不能因为「上报接口没 mock」让原本的失败路径变成 unhandled 错误。
  */
  http.post('/api/client-log', () => HttpResponse.json({ ok: true })),
]

export const server = setupServer(...handlers)
