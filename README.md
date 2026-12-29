# Roost（栖栈）

> 散落的本机仓库，各归其位。英文品牌 **Roost**，中文名 **栖栈**。

把散在本机各处的 git 仓库收进一张表：每个仓库**现在什么状态、落后远程多少、推不推荐更新**一目了然，选好之后**批量更新**。
个人本机工具，当前以 Windows 桌面为主（Tauri 2，已验证）；macOS / Linux 需自行构建验证。开发时可在本机浏览器调试（需要 Node ≥ 22 与 pnpm）。

- **本地优先**：扫描、读状态、渲染 README 都在本机做，清单存 SQLite；数据都在 exe 旁的 `roost-data/`，整个目录拷走即迁移。
- **联网有边界**：git 只做 fetch（只动 `refs/remotes/*`，绝不碰工作区）；更新永远由你勾选触发，且只做 fast-forward——不产生 merge commit。
  此外只有启动加载的 Google Fonts（失败回退系统字体）、按需的 README 图片代理（默认不加载，白名单），以及**用户主动使用 Agent 对话时**调用你在设置里配置的 OpenAI 兼容模型 API（BYOK，不做后台自动巡检/调用；工具结果中的 remote 凭据先剥掉，本机路径可关闭发送）。
  私有 HTTPS 用你已配置的 Git 凭据助手（GCM / `gh auth setup-git`），不弹交互输入；没有凭据时快速失败并说明原因。
- **判决可信**：按 `@{u}` 抓真实上游，基线按 `{remote, upstreamRef, sha}` 作用域保存；`rewritten` / `unrelated` 告警不会自清，
  确认前更新闸关闭；只有点「我已确认，继续」才解除。更新结果如实分四类（已更新 / 已是最新 / 已跳过 / 更新失败）并带原因。
- **批量与任务**：全选当前可更新、一键更新全部可更新、选择集跨筛选保留；检查/更新进任务中心（逐仓进度、取消、重试未成功项）。
  关窗时若还有任务只问一次，确认后取消任务、先关 DB 再停 HTTP，再关窗。
- **范围可控**：默认检查所有有 remote 的仓库（自己的也查）；每仓可暂停自动检查或归档（默认隐藏、保留记录）；候选由实际 git remote 决定。
  分类/标签只手动维护，不按目录猜；扫描导入可带分类/标签，勾选后可批量设置、暂停、归档。
- **用户资产有安全网**：记录、标签、分类可**导出 JSON/Markdown**（`exports/`）并**导入 JSON**（只合并不覆盖，目录暂缺也能先恢复记录）；
  移出清单 = **回收站**，可撤销/恢复/彻底删除（记录、标签、分类、暂停归档、检查状态与待确认告警一起带回）；导出不含检查结论/回收站等派生状态。
- **数据库备份（轻量版）**：设置 → 数据可**立即备份数据库**（`VACUUM INTO` 整库一致快照，运行中也能用，`backups/`）；
  启动时待应用迁移前、导入 JSON 前、彻底删除回收站项目前自动留一份；按原因保留（手动 10 / 迁移前 5 / 导入前 5 / 清空回收站前 3）。
  恢复：**关闭应用 → 用备份替换 `roost.db` 并删 `-wal` / `-shm` → 重开**。不做定时备份、应用内一键恢复；正常退出后整目录复制仍是兜底。
- **结构有指纹**：启动先校对迁移内容与已应用记录，旧程序开新库或迁移被改过会中止启动，不按错结构读写；`/api/schema` 与导出 JSON 带同一指纹。
- **单实例**：重复启动只把已有窗口还原并聚焦，不会再起第二个 sidecar 抢占端口与数据目录。
- **出了问题能查**：`roost-data/logs/` 有壳/服务日志 `roost.log` 与服务端结构化事件 `app.log`（都有界轮转）；
  设置 → 数据可填一句现象后**导出诊断包**（环境、结构指纹、设置、任务摘要、命令日志、日志尾部、说明；URL 凭据/token 脱敏），把文件发来即可定位。详见 [`DESIGN.md`](docs/DESIGN.md) §14。

![Roost 主界面](docs/screenshots/main.png)

## 快速开始

需要 **Node ≥ 22**、**pnpm** 与 Rust 工具链（桌面开发）。一条命令起 API + 界面 + 桌面窗口：

```bash
pnpm install
pnpm desktop:dev    # Tauri 托管：自动拉起 API（36379）与 Vite（36378），再打开桌面窗口
```

浏览器调试可 `pnpm dev`（同时起 API + Vite，打开 http://localhost:36378），**不作为主要开发方式**；
不要在 `desktop:dev` 运行时另开一个 `pnpm dev`——两者会抢 36378/36379。
端口默认值只在 `packages/core/src/types.ts` 的 `DEFAULT_PORTS` 写一次；开发数据在 `data/roost.db`（不进版本库）。
`ROOST_PORT` / `ROOST_API` / `ROOST_CORS` 可改端口与跨站白名单，完整环境变量见 [`src-tauri/README.md`](src-tauri/README.md)。

## 桌面应用（便携版）

当前发布形态是**便携版**（安装版/NSIS 结构保留、暂不启用，MSI 不交付）：

```bash
pnpm desktop:dev       # 开发：一条命令起 API + Vite + Tauri 窗口
pnpm desktop:portable  # 发布：构建并装配便携目录 → dist/roost-portable/
```

便携目录里直接双击 `roost.exe` 即用；不需要 Node、pnpm 或终端。数据放在 **exe 旁边的 `roost-data/`**：

| 目录 | 内容 |
|---|---|
| `roost.db`（及运行时的 `-wal` / `-shm`） | 清单、记录、分类、标签、检查状态、告警、回收站、schema 元数据 |
| `exports/` | 导出的 JSON / Markdown |
| `backups/` | 手动与迁移前/导入前/清空回收站前的整库快照（`.db`） |
| `logs/` | `app.log`（服务端结构化事件）、`roost.log`（壳/服务输出），均有界轮转 |
| `diagnostics/` | 一键导出的诊断包（最近 10 份） |
| `EBWebView/`、`image-cache/` | WebView2 用户数据、README 图片缓存（可重建） |

`pnpm desktop:release` 只出 release 构建；`pnpm desktop:build` 留给未来安装版，当前不启用。
壳、运行时布局、单实例、关窗停服、sidecar 与避坑见 [`src-tauri/README.md`](src-tauri/README.md)。

> 构建产物在 `dist/roost-portable/`，但**建议把整个目录复制到普通可写位置再运行**（例如 `D:\Software\roost-portable`），不要长期直接从开发工作区里的 `dist/` 运行：在带沙箱/受限 ACL 的开发环境里，工作区内启动的进程会继承限制，子进程 git 能读仓库却写不了 `.git/FETCH_HEAD`，于是所有检查都报 `Permission denied`（见下文第 5 条）。

> **从旧版 `git-nest` 升级**：把新版文件直接放进旧的便携目录即可。首次启动会自动把旧数据目录 `git-nest-data/` 改名为 `roost-data/`、把里面的 `git-nest.db` 改名为 `roost.db`；旧的备份、诊断包与导出 JSON 仍可识别。环境变量前缀统一改为 `ROOST_*`。

## 出问题时怎么排查

1. **不需要先翻日志**：设置 → 数据 → 「排查与日志」→ 写一句当时在做什么 → **导出诊断包**；把生成的
   `roost-data/diagnostics/roost-diag-*.json` 发来即可。包里已有环境、版本、结构指纹、设置摘要、计数、
   最近任务、命令日志、两份日志尾部和你的说明。只写在本机，不会自动上传。
2. **想自己看**：同区块可打开日志目录。`logs/app.log` 是 JSONL（一行一个事件：启动/关闭、任务、导入导出、备份、回收站、HTTP 错误、前端错误等）；
   `logs/roost.log` 是壳与 sidecar 输出。两者都有上限、自动轮转，无需手动清理。想看更细的 git 命令可设 `ROOST_LOG_LEVEL=debug`。
3. **数据坏了/删错了**：先看 `backups/`（按时间与原因命名）——**关闭应用 → 用备份替换 `roost.db`（同时删 `-wal`/`-shm`）→ 重开**；
   旧项目可到回收站恢复；记录可导入之前的 JSON。
4. **启动失败**：看日志里的「启动失败：…」；结构不兼容（旧程序开新库/迁移被改）或迁移前自动备份失败都会明确中止，不会按错结构读写。
5. **所有仓库都瞬间报 `cannot open '.git/FETCH_HEAD': Permission denied`**：通常不是仓库坏了，而是应用所在目录/运行环境受限（子进程 git 能读不能写；常见于把便携版放在代码工作区或沙箱目录里跑）。把整个便携目录移到普通可写位置（例如 `D:\Software\roost-portable`）再运行；用终端 `git fetch` 能写、应用不能写即可确认。日志里 `sync.error` 会留下这条原因。

## 常用脚本

```bash
pnpm dev:server       # 只起 API
pnpm dev:web          # 只起界面
pnpm desktop:dev      # 桌面开发（一条命令）
pnpm desktop:portable # 构建便携版目录
pnpm typecheck        # 三个包各跑一遍
pnpm test             # 全量测试
pnpm build            # 构建
pnpm bench:status     # 掐一次「读状态」的耗时
pnpm check:encoding   # 编码检查
```

版本号当前为 `0.1.0`，在 `packages/core/src/version.ts`、各 `package.json`、`src-tauri/Cargo.toml` 与 `tauri.conf.json` 保持一致（`version.test.ts` 会校验）；升级版本时这几处一起改。

## 技术栈与源码结构

```
apps/server    Fastify + better-sqlite3；算状态、存清单、跑 git（本机 HTTP 服务）
apps/web       React + Vite；只渲染服务端算好的结论
packages/core  两端共用的类型、schema、常量、纯函数（浏览器安全那份在这里）
src-tauri      Tauri 2 桌面壳（Rust）；开发经 Vite 连 API，打包时负责拉起 Node 服务
```

## 文档

- [`docs/软件定位.md`](docs/软件定位.md)——**是什么、不是什么**（定位正本；含已拍板产品行为）
- [`docs/DESIGN.md`](docs/DESIGN.md)——设计原则、界面与交互约定、数据区与日志排查（"为什么这么做"的正本）
- [`docs/REVIEW.md`](docs/REVIEW.md)——评审合订：已验证失败/放弃的方向、各批落地、仍开放项、验证边界、代码索引
- [`src-tauri/README.md`](src-tauri/README.md)——桌面壳与 sidecar：运行时布局、构建、单实例、关停、CSP/权限、避坑清单
