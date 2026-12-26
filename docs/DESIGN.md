# Git Nest — 设计参考

> Git Nest 把本机 Git 仓库收进一张表：有哪些、哪些值得关注、选中的仓库发生了什么。
> 本文记「为什么这么做」（原则、约定、被否掉的路）；类名/色值/列宽在代码里（`apps/web/src/index.css`、`components/`、`features/`），只指向、不复制。
>
> 分工：定位与产品约定以 [`软件定位.md`](./软件定位.md) 为准；现状差异与评审见 [`REVIEW.md`](./REVIEW.md)；桌面壳、数据根、CSP 与关窗停服见 [`src-tauri/README.md`](../src-tauri/README.md)；日志与排查见 §14。

## 1. 设计原则

- **桌面优先**：固定一屏、栏内滚动，不做网页文档流；面向 30–200 个仓库的紧凑列表，不做卡片墙。
- **清单与详情并排、不跳页**：详情是清单区第二轨，不丢筛选与滚动（§6.2）。
- **状态优先**：行动分类、检查过程、Git 同步关系分开（§8）；低干扰——蓝只给可点/选中，四色只给 git 事实，状态不只靠颜色。
- **诚实与可恢复**：加载/空/失败/截断都有交代；更新结果如实回报。
- **本地优先、安全默认**：数据在 exe 旁、本机回环；README 与记录是不可信内容；外链、图片、路径与目录打开受控（§9）。

## 2. 窗口与页面结构

- 标题栏 + 主体（`AppShell.tsx`）：标题栏只放品牌与窗口控件；导航在 `Sider.tsx` 窄条（仓库 + 命令日志 + 设置），不承载页面内筛选；主内容区底部是固定一行的状态栏（`StatusBar.tsx`，`main.content` 的第二行，高 24px），只放自动检查状态、项目计数与版本号，不放动作按钮。
- 清单页 = 过滤面板 + 清单区（`.split`，`Workspace.tsx`）；清单区内部 = 表 + 详情（`.list-scroll`，`ProjectsPage.tsx`）。`/` 与 `/projects/:id` 同一工作区，无 id 不渲染详情；深链与前进后退有效。
- 设置/扫描/编辑资料/回收站/任务中心/命令日志都是全局弹窗（`App.tsx`，每份只挂一次）；设置分三组：清单（分类/标签/确认阈值）、联网检查与更新（README 图片与附加主机、git 超时/并发、自动 fetch 上一轮）、数据（导出导入、备份、回收站、schema 指纹、排查与日志）。栏宽只在 `index.css` 定义 `--w-filter`、`--w-detail`；**拖拽调宽明确不做**（§6.2）。

## 3. 视觉语言

- 克制、偏开发者工具：白底 + 蓝主色，层次靠明度与发丝线。
- 不变量：**蓝 = 可点/选中；绿/琥珀/红/平灰 = git 事实**；蓝色不进状态与差异列（`index.css` 顶部、`features/status/badges.tsx`）。
- 令牌在 `index.css` 的 `@theme`（旧名保留别名）；控件高 `h-7`、圆角 `3px`、药丸 `11.5px`、元信息 `11–12px`（对比度实测在文件顶部）；数据位等宽；仅浅色。

## 4. 过滤面板（不是导航）

- 只在清单页、只筛这一页（`FilterPanel.tsx`）：**我自己的**（叠加开关）→ **仓库状态**（全部/可更新/已同步/不推荐/需要确认/待检查）→ **分类**（含未分类）→ **标签**；底部「显示归档」是视图开关，不进筛选。
- 状态项与 `Attention` 五值一一对应；`需要确认`（diverged）单列、不并入「不推荐」（下一步不同）；少一项则桶筛不出来、计数加不回「全部」。计数全量口径；状态图标保留状态色；面板自己滚；设置不在这里。

## 5. 工具条、批量与任务

- 一行（`ListToolbar.tsx`）：过滤开关 → 添加 → 扫描 → 检查更新 → 任务中心 → 勾选后的批量区 → 清筛选 → 搜索（覆盖名称/路径/远程，200ms 防抖；只有搜索框可压缩）。常驻信息（自动检查状态、项目计数「显示 M / 共 N」、版本号）在底部状态栏。
- **批量**：只有可更新、工作区干净、无待确认改写、未归档的行可勾选；表头全选只选当前筛选里可更新项（三态）；选择集跨筛选保留，提示筛选外 M 个并可清掉；更新成功项移出选择集，跳过/失败留下可重试；超过确认阈值（默认 20）先确认一次。同时给「更新选中的 N 个」与「更新全部可更新（N）」。
- **任务中心**（`TaskCenter.tsx`）：检查/更新唯一总览（`GET /api/tasks` 轮询，最多 20 条；当前任务另有 SSE），显示四类结果与取消数；运行中可取消，结束后可重试未成功项。取消是协作式：排队项作废、正在跑的一项跑完、已完成的不回滚。
- **自动检查**：启动约 30 秒后首轮、之后对齐每 :00 / :30（休眠醒来补跑）；只 fetch `refs/remotes/*`、不碰工作区，跑完自动刷新。底部状态栏常驻状态（明细在 `title`）；无全局关闭开关，逐仓用暂停/归档排除。

## 6. 清单表与详情栏

### 6.1 列、排序与规模

- 紧凑行 40–48px（实现 44px，`--row-h`/`--row-pad-y`）。列（`ProjectTable.tsx`/`ProjectRow.tsx`）：勾选 | 仓库（logo/类型角标、名称、路径）| 当前分支 | 状态（服务端 `Attention`）| 差异（↑/↓、无依据说法、可展开待拉提交）| 上次检查（最近合格检查 + 失败归因）| 操作（更新/编辑/移出）。无「记录」列、无「同步状态」列（并入差异）、无分区行。
- 排序仅名称/状态/上次检查/差异（落后数）；表头三态：默认方向→反向→复位；默认方向在 `DEFAULT_SORT_DIR`（服务端缺省也读它）；分支/操作无排序键；默认序按分类分组。首列钉住；窄时按重要性收列（差异先走、状态最后）；断点按清单栏自身宽度的 `@container`，不是窗口宽度。
- 更新结果如实回报：行内显示 已更新/已是最新/已跳过/更新失败；跳过/失败在下一行给可见原因；ready 但工作区脏 →「有改动，会跳过」且不给更新/勾选；待确认改写未解除同样不给。
- **规模**：暂不做分页/虚拟化，30–200 行用普通列表。触发：项目≥100、首屏>2s、「读状态」>10s 任一；先量数据量并用 `pnpm bench:status` 掐状态读取。瓶颈是逐仓读 git 而非渲染：优先「只给可见行读状态」，更大再补分页；纯虚拟化不减少 git 读取。分页/虚拟化目前未实现。

### 6.2 详情栏与窄窗浮层

- 第二轨 `--w-detail: min(30rem, 45%)`（宽窗 480px，窄窗按比例缩），打开时清单让位但筛选/滚动保留；关闭只有抬头「关闭」与再点当前行（反选），不加点击外部关闭、不加 Esc。
- **窄窗浮层**（已落地）：判据是 `.pane-list` 的容器宽度；阈值 **70rem**（清单下限 40rem + 详情 30rem，约窗口 1288px）：≥70rem 并排挤压，<70rem 详情绝对定位浮在清单右侧、清单拿回全宽；不透明底、自身滚动、无遮罩、非模态、无宽度动画（清单不抖）；代价是遮住右侧列。
- 三标签：概览/README/提交（默认概览；切换不改 URL；换项目回概览）；头部/标签栏固定，内容区独立滚动。
- 抬头：logo/名称 + 编辑/关闭；完整路径（不截断、可换行；「哪一份」的唯一凭据）+ 加入时间 + 远程（优先实时 origin；仅 http(s) 可点，SSH/本地只读+复制）+ 文件夹图标（仅桌面壳，目录不在则禁用）；状态卡紧接抬头。
- 概览：身份 chip（我自己的/已暂停/已归档）→ 分类/标签 → 记录（正文级只读 Markdown）。
- **明确不做**：拖拽调宽（要持久化、与容器查询打架）；底部抽屉（遮罩吃掉第一次点击）；窄窗全屏钻入（失去清单上下文、与反选冲突）。

## 7. 记录与 README：同一套 Markdown

- 记录存 Markdown 原文；详情只读、编辑「编辑/预览」、README 共用 `MarkdownBody.tsx`——渲染器与 URL 白名单唯一一处（写与看同一套；策略散两处必漏）。老记录里的 `*`/`#`/`_`/`- ` 现按 Markdown 解释（有意）。
- README：抬头只文件名+大小；首屏 64KB、完整 256KB（`limits.ts`），截断给渐变+「加载完整文档」，超上限直说大小；无 TOC、无原文切换。
- 安全（`urlPolicy.ts`、`MarkdownBody.tsx`、`image-proxy.ts`）：原始 HTML 丢弃（`skipHtml`）；图片默认不联网、只放行 `data:image/*`，开启「README 图片」后 https 图走本机代理 `/api/img?u=…`（仅 https、白名单、逐跳重验、限时/大小/MIME、缓存），`http:` 与相对路径不放行；链接只放行 http/https/mailto，经 `ExternalLink` 先确认再交系统默认程序，被拦成普通文字；失败图降级占位/alt。

## 8. 核心模型与三种事实

- **核心模型**：一个仓库一行——`projects`（路径/记录/分类/isOwn/排序等元数据）+ `project_flags`（暂停/归档）+ `repo_state`（behind/ahead/verdict/待拉提交/上游 SHA/checked_at/错误）+ 作用域基线 `{remote, upstreamRef, sha}` + 改写告警；`tags`/`project_tags` 多对多；自定义分类在 `categories`；命令日志是旁路（内存，清空即丢）；分支、脏、游离 HEAD、目录在否等本地事实现场读。
- **检查过程**：最近尝试成败与归因（`LastUpdateAttempt`）与「最近合格检查」分开；失败不刷新新鲜度（否则断网后一次检查会显示“刚确认已是最新”）；失败不等于不推荐。
- **Git 同步关系**：`UpdateStatus` 十三种（已是最新/落后/领先/分叉/脏/无上游/上游被删/游离 HEAD/无远程/无提交/目录不在/非仓库/读不出），core 纯函数 `deriveStatus` 判定。
- **产品建议**：判决 `UpdateVerdict` 与行动分类 `Attention`；判决在检查时算出并落库（现算会拿旧 refs 当依据），`Attention` 服务端一次算好、前端不重算。结论带原因与时间；超过 12 小时的远程结论降级为「上次看是…」并转灰；绿只给安全快进、别拉给红、其余不着色。判据/文案来源：`packages/core/src/types.ts`、`features/status/text.ts`。

## 9. 安全与隐私默认

- **回环 + 写闸**：API 默认只听 `127.0.0.1`；本机单用户、无鉴权。带 `Origin` 且不在白名单的写请求（POST/PUT/PATCH/DELETE）一律 403；CORS `methods` 显式列全，SSE 手写响应头用同一份白名单（`app.ts`、`origins.ts`）。
- **CSP**：`script-src 'self'`（启动壳内联脚本由构建算 sha256）；`style-src` 需 `'unsafe-inline'`；`img-src` 只放 self/data/本机 API（不放 `https:`，绕开代理直连图床在 CSP 层失败）；`connect-src` 放行 IPC、本机 API（端口通配）与 dev `ws://localhost:*`。逐条见 `src-tauri/README.md`。
- 唯一第三方请求是启动时 Google Fonts（非阻塞、失败回退系统字体，可删）；字体切回 `all` 走启动脚本，不用内联 `onload`（CSP 会挡）。
- 外链先确认再交系统默认程序；「在文件管理器中打开」只接受绝对路径且 `is_dir()`，不放宽 shell open scope。
- 路径不出本机：`/api/health` 不回 DB 路径；logo 服务端读后按字节返回，前端只拿 `hasLogo`；README/记录不通过 `file://` 或任意路径读。
- 更新红线：只 fetch `refs/remotes/*`；动工作区只在用户触发后 `--ff-only`；绝不 merge/rebase/reset --hard/clean/push；服务端闸不依赖前端（详见 [`软件定位.md`](./软件定位.md)）。数据根在 exe 旁、写不进大声失败、不悄悄迁 AppData（见 `src-tauri/README.md`）。

## 10. 数据区

- **导出**（设置→数据，`routes/data.ts`）：JSON（恢复用）/ Markdown（阅读），写 `git-nest-data/exports/`，同名不覆盖（`-2`…`-1000`）。JSON 含用户资产（项目/记录/标签含颜色/自定义分类/暂停归档/加入时间等），不含派生状态与回收站，带 `schemaFingerprint`。
- **导入**：JSON 只合并不覆盖——按归一路径匹配已有则跳过并说明；幂等；不要求目录存在；分类按 key→同 label→新建映射，标签保留颜色。导入前自动备份，失败则取消整次导入。
- **回收站/撤销**：移出清单=移到回收站（快照项目、标签色、分类、暂停/归档、`repo_state`、基线、改写告警）；磁盘仓库与 git 历史不动。清单撤销条 + 回收站弹窗；恢复沿用空闲原 id 或新 id，路径已在清单则 409；彻底删除不可恢复、删前自动备份（同批复用最近 `pre-purge`）。归档≠回收站。
- **备份**（`backups.ts`）：`VACUUM INTO` 运行期一致快照（自包含、不依赖 WAL），`backups/git-nest-<reason>-YYYYMMDD-HHmmss(-N).db`；触发：手动/迁移前（仅旧库升级）/导入前/彻底删除前；按原因留 10/5/5/3；失败取消对应操作；恢复手工（关应用→替换 `git-nest.db` 并删 `-wal/-shm`→重开）。不做一键恢复/定时/每次写操作备份；整目录复制仍是兜底。
- **schema 指纹**（`schema.ts`）：每条迁移 `sha256(id+"\n"+sql)` 汇总存 `schema_meta`；启动先验后迁；未知迁移或已应用迁移被改 → `SchemaCompatibilityError` 中止；旧库首次升级以当前为基线；`GET /api/schema` 与导出 JSON 带同一指纹；已发布迁移只追加不改。
- **单实例**：按应用 identifier 只允许一个实例；重复启动聚焦已有窗口后退出。

## 11. 交互与可访问性

- 控件有 hover/focus/active/disabled；焦点与选中行区分；图标按钮有 `aria-label` + tooltip；状态带文本。`Dialog.tsx` 统一焦点、Tab 圈定、Escape、归还（嵌套只关最上层）；下拉/图标选择器捕获阶段拦 Escape；表单弹窗 `lightDismiss={false}`；动画轻量、不做宽度过渡。
- **明确没有**：清单上下键选行、`Ctrl/Cmd+F` 聚焦搜索、全局命令面板、拖拽调宽、窄窗详情 Esc/点击外部关闭。表头全选、任务中心取消/重试已落地。

## 12. 边界与代码位置

- 四块：`apps/web`（只渲染结论）、`apps/server`（Fastify + better-sqlite3 + git 子进程）、`packages/core`（共用类型/schema/常量）、`src-tauri`（窗口、sidecar、两条壳能力：`app_mounted`、`open_directory`；无业务命令）。
- 文件系统与 git 全在 Node，前端只走 `/api`；不拼 shell 字符串、用参数数组；受控并发（默认 4）；不开放任意文件/命令。前端不直接依赖 Tauri API：平台差异只在 `lib/platform.ts`；打包形态 API 地址由壳注入 `__GIT_NEST_API_BASE__`，拼接走 `lib/api.ts` 的 `apiUrl()`（有源码闸门）；端口单一来源 `DEFAULT_PORTS`，Rust 由 `build.rs` 生成。
- **代码位置**：`apps/web/src/index.css`、`features/{projects,status,updates,data,settings,readme}/`、`components/ExternalLink.tsx`、`pages/ProjectDetailPage.tsx`；`apps/server/src/{routes,db,lib}/`（`lifecycle.ts`、`backups.ts`）；`packages/core/src/`；日志见 §14。

## 13. 已拍板的交互约定

> 产品层决定见 [`软件定位.md`](./软件定位.md) §11；实现记录与差异见 [`REVIEW.md`](./REVIEW.md)。

### 13.1 改写历史告警：必须人工确认

- 有待确认告警：列表药丸「待确认改写」（红，不随时效降级），筛选桶仍在 `blocked`；确认前不给「更新」（行内/批量/详情都不给），服务端也拒绝。状态卡主操作「**我已确认，继续**」，点击即确认（不叠弹窗）；按钮上方写明旧基线、当前上游、暂停原因与确认后果。
- 确认后服务端用告警观察到的上游重查，成功才解除并推进基线：`rewritten` 确认后若落后则恢复更新（仍 ff-only）；`unrelated` 确认后告警解除、基线推进，但无共同祖先、不能 ff-only，更新仍不可用。auto-fetch、重读、切分支、换 remote、关开窗口都不解除；再次改写重新待确认；告警优先于可更新与脏门禁。

### 13.2 检查范围与每仓控制

- 默认检查**所有有 remote 的仓库**（自己的也查）；`isOwn` 只作展示/筛选。每仓可**暂停自动检查**（仍可手动同步/更新）或**归档**（默认隐藏、不自动/不批量、保留记录/标签/分类、可恢复），均标徽标并可在编辑资料/批量设置里改/恢复。
- 归档行即使 attention=ready 也不给勾选/更新；暂停行仍可手动；候选由实际 git remote 决定，不用导入快照。

### 13.3 分类与标签：只手动

导入与批量设置里显式选；不按目录/扫描根/路径推断；保留自定义分类、标签颜色与图标；内置四分类不可改名/不可删，用户分类可改可删；key 由服务端生成并唯一。

### 13.4 关闭窗口：一次确认，取消任务后关闭

- 有活动任务（检查/更新/扫描/自动 fetch/确认改写）：只弹一次确认「还有 N 个任务在运行，关闭会取消它们」（仍要关闭/取消），不展开逐项；无任务直接优雅关闭。
- 确认后：取消活动任务（排队项作废、正在跑的一项收尾）→ 等活动归零（服务端上限 8s）→ **先关 DB 再停 HTTP** → sidecar 退出 → 关窗；不硬杀，超时由壳兜底；未完成不冒充成功。
- 读不到活动、关停失败、等待超时都放行关窗（不困住用户），由 Rust 退出兜底。自绘关闭与原生关窗走同一守卫（`appClose.ts`、`CloseGuard.tsx`、`platform.ts`）；原生监听需 `core:event:default`，收尾需 `core:window:allow-destroy`；服务端顺序在 `lifecycle.ts`；活动视图 `/api/activity`。强杀/断电不在保证内；验收以发布形态为准，开发态 `desktop:dev` 不算。

### 13.5 数据与便携

- 数据永远在 exe 旁 `git-nest-data/`，不迁 AppData；当前只正式支持 Windows 便携版，安装版（NSIS currentUser）保留入口不启用、MSI 不交付；不做跨平台安装包、签名、自动更新与浏览器产品化。

## 14. 日志与排查

- **三个来源，两个文件 + 一个包**：
  - `git-nest-data/logs/git-nest.log`：Rust 壳日志 + sidecar stdout/stderr 转存（`tauri-plugin-log`，2MB × 当前 + 4 份历史）；看启动、sidecar、单实例、关窗等壳层事件。
  - `git-nest-data/logs/app.log`：服务端结构化 JSONL（一行一个 `{ts, level, event, …}`；单文件 2MB、`app.log` + `app.1.log`…`app.4.log` 共 5 份）；`GIT_NEST_LOG_LEVEL=debug` 可把每次 git 命令也落盘（默认只落 warn/error 级命令）。
  - 前端错误（渲染崩溃、未捕获异常、网络/5xx、关窗异常）经 `POST /api/client-log` 进 `app.log`（批量、5s 去重、100 条/分钟上限；上报失败静默，不影响业务；4xx 用户错误由服务端 `http.error` 记，不重复报）。
- **app.log 记什么**：启动/关闭（版本、端口、数据根、schema 指纹、设置摘要）；HTTP 4xx/5xx（含 code/message、5xx 调用栈、422 字段问题）与慢请求；任务创建/取消/完成/失败与逐项失败/跳过；sync 失败；自动 fetch 轮次；备份创建/失败；导入导出；回收站移动/恢复/彻底删除；项目/设置/扫描/改写确认等写操作；前端日志。**不记**记录正文、README、请求 body；URL userinfo / token 参数 / Authorization / 敏感字段在写盘与打包时脱敏。
- **诊断包**（设置 → 数据 → 排查与日志 → 填一句现象 → 导出）：`diagnostics/git-nest-diag-YYYYMMDD-HHmmss.json`，保留最近 10 份；含 `app`（版本/进程/环境）、`paths`、`schema`、`settings`、`counts`、`activity`（最近 300 条事件，含 debug 级）、`tasks`（最近任务的精简项，去掉报告/提交列表）、`backups`、`commands`（最近 1000 条 git 命令，已脱敏）、`logs`（`app.log` 尾 300 行、`git-nest.log` 尾 200 行）与 `note`；超过约 1.5MB 时从最旧内容裁剪并标 `truncated`。生成/写入失败明确报错，不假装成功。日志只写本机，不会自动上传；有上限、自动轮转，不保证永久保留。
- **排查顺序**：先看诊断包与 `app.log` 末尾的 `http.error` → 任务问题看 `task.*`（含逐项失败/跳过）→ 数据问题看 `backup.*` / `data.*` / `trash.*` → 具体 git 命令看诊断包 `commands` 或临时开 `GIT_NEST_LOG_LEVEL=debug`；启动/关窗/端口看 `git-nest.log` 与「启动失败：…」。
- **代码位置**：`apps/server/src/lib/app-log.ts`（轮转/脱敏/限流/环形缓冲）、`lib/diagnostics-pack.ts`、`app.ts`（HTTP 钩子、`/client-log`、`/data/logs`、`/data/diagnostics`）、`packages/core/src/git/runner.ts`（命令 observer）、`apps/web/src/lib/clientLog.ts`、`features/settings/LogsBlock.tsx`；Rust 日志轮转在 `src-tauri/src/lib.rs` 的日志插件配置。
