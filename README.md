# git-nest

把散在本机各处的 git 仓库收进一张表：每个仓库**现在什么状态、落后远程多少、推不推荐更新**，
一目了然；选好之后**批量更新**。这是一个个人本机工具，当前以 Windows 桌面为主（Tauri 2，已验证；
macOS / Linux 需在对应平台自行构建验证）；开发时也可以在本机浏览器里用（需要 Node ≥22 与 pnpm）。

- **本地优先**：扫描目录、读状态、渲染 README 全在本机做，清单存在本机 SQLite。
- **数据便携**：数据库、WebView2 数据与日志都在 exe 旁的 `git-nest-data/`；整个目录拷走即用
  （请正常退出后连同 WAL 等全部文件一起复制）。
- **联网只做一件事**：fetch 远程引用（你按「检查更新」，或服务端定时一轮；
  只动 `refs/remotes/*`，绝不碰工作区；跑过的 git 命令可在命令日志里查）。
  **自动检查的结果完成后会自动更新已打开的界面**（工具条常驻上次/下次/正在检查），不用手动点刷新。
  私有 HTTPS 仓库使用你已配置的 Git 凭据助手（GCM / `gh auth setup-git`），git-nest 不弹交互输入；
  没有可用凭据时会快速失败并给出原因。
  **例外一处**：桌面启动时会加载 Google Fonts 的 IBM Plex 字体（加载不到自动回退系统字体）；
  不想外发可按 [`src-tauri/README.md`](src-tauri/README.md) 的说明删掉它。
- **更新永远由你勾选触发**，且只做 fast-forward——不产生 merge commit；fetch 绝不碰工作区，
  更新只在你触发后 fast-forward 工作区。
- **更新结果如实回报**：已更新 / 已是最新 / 已跳过 / 更新失败 四类直接显示在行内与详情，
  跳过与失败带可见原因；工作区有改动时提前标「有改动，会跳过」，不再给一个必被跳过的更新按钮。
- **不拉被改写/被替换的历史**：检查抓的是当前分支真正跟踪的上游（fork 的 upstream 也行），
  基线按 `{remote, upstreamRef, sha}` 作用域保存，切分支/换 remote 不误报。`rewritten` /
  `unrelated` 告警**不会自己消失**，确认前更新闸关闭；只有你在详情里点「我已确认，继续」才解除。
- **批量工作流**：表头一键全选当前可更新的仓库，工具条「更新全部可更新（N）」直接处理一整屏；
  选择集跨筛选保留并提示「其中 M 个在当前筛选外」；更新完自动移出成功项，跳过/失败留下可重试。
  「检查更新」和更新都进**任务中心**：逐仓进度、取消（排队项立即作废、正在跑的收尾）、
  重试未成功项、四类结果与原因都看得到。关窗时若还有任务，只问一次；确认后取消任务、
  等服务端先关 DB 再停 HTTP，再关窗（不硬杀）。
- **检查范围**：默认检查所有有 remote 的仓库（自己写的也算）；每仓可「暂停自动检查」
  （仍可手动同步/更新）或「归档」（默认隐藏、不参与自动/批量，记录保留、可恢复）。
  候选由仓库实际的 git remote 决定，不靠导入时的 URL 快照。
- **导入与归类**：扫描导入时可显式选分类/标签，导入成功立刻自动检查这 N 个仓库并打开任务中心；
  勾选后可「批量设置」分类/标签（标签整体替换）/暂停/归档，不按目录名猜分类。
- **看得见的来源**：SSH / 本地 remote 以只读文本 + 复制展示（不冒充可点链接）；详情页新增
  「提交」页，可看当前分支最近 200 个提交。
- **记录有备份与撤销**：设置 → 数据可**导出 JSON / Markdown**（写到数据目录的 `exports/`）与
  **导入 JSON**（合并不覆盖；目录暂缺也能先恢复记录）；「移出清单」先**移到回收站**，
  清单页会亮出「撤销」，回收站里可恢复或彻底删除（记录、标签、分类、暂停/归档、检查状态与待确认改写告警一起带回）。
  导出不含检查结论/回收站等派生状态。
- **数据库备份（轻量版）**：设置 → 数据可**立即备份数据库**——用 SQLite 一致性快照（`VACUUM INTO`）
  在运行中也能得到一份不依赖 WAL 文件的整库 `.db` 备份（写到 `git-nest-data/backups/`）。
  **启动时待应用迁移前、导入 JSON 前、彻底删除回收站项目前会自动留一份**；按原因保留最近若干份
  （手动 10 / 迁移前 5 / 导入前 5 / 清空回收站前 3）。恢复步骤：**先关闭应用 → 用备份文件替换
  `git-nest.db`（同时删 `git-nest.db-wal` / `-shm`）→ 重新打开**；不做应用内一键恢复，也不做定时备份。
  手工备份仍可正常退出后连同 WAL/SHM 一起复制整个 `git-nest-data/`。
- **数据库结构有指纹**：启动时核对迁移内容与已应用记录，旧程序打开新库或迁移被改过会明确中止，不按错结构读写；
  `GET /api/schema` 与导出 JSON 都带同一指纹。
- **单实例**：重复启动只把已有窗口还原并聚焦，不会再起第二个调度器/sidecar 抢端口与数据目录。
- 分类、标签、记录、README 预览，都是为了让这张表几年后还看得懂；分类与标签由你手动维护，不按目录猜。

![git-nest 主界面](docs/screenshots/main.png)

## 快速开始

需要 **Node ≥ 22**、**pnpm**（pnpm workspace）与 Rust 工具链（桌面开发）。当前以**桌面形态**为主，
一条命令起 API + 界面 + 桌面窗口：

```bash
pnpm install
pnpm desktop:dev    # Tauri 托管：自动拉起 API（36379）与 Vite（36378），再打开桌面窗口
```

浏览器调试仍可 `pnpm dev`（同时起 API + Vite，打开 http://localhost:36378），但**不作为主要开发方式**；
桌面开发态走的也是同一套 `pnpm dev`，只是由 Tauri 自动拉起并在退出时收掉。
不要在 `desktop:dev` 运行时另开一个 `pnpm dev`——两者会抢 36378/36379（`strictPort` 会直接报错）。

| | 地址 | 能不能改 |
|---|---|---|
| 界面（Vite） | http://localhost:36378 | `GIT_NEST_API`（Vite 代理指向哪） |
| 本机 API（Fastify） | http://127.0.0.1:36379 | `GIT_NEST_PORT`；跨站白名单用 `GIT_NEST_CORS` |

端口默认值只在 `packages/core/src/types.ts` 的 `DEFAULT_PORTS` 里写一次，两端都读它——
改端口只改那一处。开发数据存在 `data/git-nest.db`（不进版本库）。

## 桌面应用（Tauri 2）

壳在 `src-tauri/`。**当前发布形态是便携版**（安装版/NSIS 结构保留，后续启用）：

```bash
pnpm desktop:dev       # 开发：一条命令起 API + Vite + Tauri 窗口
pnpm desktop:portable  # 发布：构建并装配便携目录 → dist/git-nest-portable/
```

便携目录里直接双击 `git-nest.exe` 即用；不需要 Node、pnpm 或终端。数据（数据库 + WebView 数据 + 日志）
放在 **exe 旁边的 `git-nest-data/`**——整个目录拷走即迁移（正常退出后连同 WAL 等全部文件一起复制）。
导出的 JSON/Markdown 默认写到 `git-nest-data/exports/`。同一个应用标识只允许一个实例：
再次双击 exe 会把已有窗口还原并聚焦后退出，不会重复拉 sidecar。
数据库备份默认写到 `git-nest-data/backups/`（`GIT_NEST_BACKUPS_DIR` 可覆盖）；迁移/导入/彻底删除回收站前会自动留一份。
`pnpm desktop:release` 只出 release 构建（不装配便携目录，不作为交付物）；`pnpm desktop:build` 保留给未来安装版，
当前不启用（MSI 默认 Program Files 与 exe 旁数据冲突，需要单独的数据根方案）。实现细节、CSP、权限模型见
[`src-tauri/README.md`](src-tauri/README.md)；Node 服务怎么随包分发见
[`src-tauri/SIDECAR.md`](src-tauri/SIDECAR.md)。

## 常用脚本

```bash
pnpm dev:server     # 只起 API
pnpm dev:web        # 只起界面
pnpm desktop:dev    # 桌面开发（一条命令）
pnpm desktop:portable # 构建便携版目录
pnpm typecheck      # 三个包各跑一遍
pnpm test           # 全量测试
pnpm build          # 构建
pnpm bench:status   # 掐一次「读状态」的耗时（见 docs/LIST-SCALE.md）
pnpm check:encoding # 检查编码（有几个刻意的 fixture 会被报出来，属正常）
```

## 技术栈与源码结构

```
apps/server    Fastify + better-sqlite3；算状态、存清单、跑 git（本机 HTTP 服务）
apps/web       React + Vite；只渲染服务端算好的结论
packages/core  两端共用的类型、schema、常量（浏览器安全那份在这里）
src-tauri      Tauri 2 桌面壳（Rust）；dev 经 Vite 连 API，打包时负责拉起 Node 服务
```

## 文档

- [`docs/软件定位.md`](docs/软件定位.md)——**是什么、不是什么**（这份是定位的正本）
- [`docs/DESIGN.md`](docs/DESIGN.md)——设计原则与界面约定（"为什么这么做"的正本）
- [`docs/TAURI-PITFALLS.md`](docs/TAURI-PITFALLS.md)——**桌面壳避坑指南**（事故清单，与具体项目解耦；做同类结构的项目前扫一遍）
- [`docs/ARCHITECTURE-REVIEW.md`](docs/ARCHITECTURE-REVIEW.md)——架构评审（解耦 / 边界 / 语义的候选清单）
- [`docs/BUSINESS-REVIEW.md`](docs/BUSINESS-REVIEW.md)——业务评审（承诺兑现 / 核心闭环 / 替代方案 / 路线图）
- [`docs/DETAIL-OVERLAY.md`](docs/DETAIL-OVERLAY.md)——详情浮层的方案备案
- [`docs/LIST-SCALE.md`](docs/LIST-SCALE.md)——列表规模（分页 / 虚拟化）的方案备案
- [`src-tauri/README.md`](src-tauri/README.md)——桌面壳的现状正本（命令、CSP、数据目录、安装位置）
- [`src-tauri/SIDECAR.md`](src-tauri/SIDECAR.md)——Node 服务随包分发的实现与验证记录
