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
]

export const server = setupServer(...handlers)
