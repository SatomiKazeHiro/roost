# 业务评审：承诺、闭环与取舍

**状态：评审完成；2026-12-16 已拍板六项（见 §10），待开工。** 这份文档从**业务与产品**角度评审当前实现：它承诺了什么、哪些承诺已经兑现、哪些机制会让用户做出错误判断，以及哪些“另类做法”值得换成更主流、更省力的方案。纯技术解耦清单不在这里重复，见 [`ARCHITECTURE-REVIEW.md`](./ARCHITECTURE-REVIEW.md)。

关联文档：[`软件定位.md`](./软件定位.md)（定位正本）、[`DESIGN.md`](./DESIGN.md)（设计原则）、[`ARCHITECTURE-REVIEW.md`](./ARCHITECTURE-REVIEW.md)（技术评审）。本文的建议若要改动定位或设计原则，先回到对应正本里落结论，再改代码（与 `软件定位.md` 末尾的维护规矩一致）。

评审对象：当前工作树，分支 `style/ui-polish` @ `5ab4eb9`（比 `master` 多 34 个提交；工作区另有 2 个未提交的样式改动）。评审日期：2026-12-16。方法：五个分区独立评审（产品定位 / 用户流程 / Git 领域语义 / 技术形态 / 外部对标），关键结论做了隔离仓库实验或临时服务端到端验证；详细笔记在 `.temp/business-review/`（本地临时区，已 gitignore）。

> **2026-12-16 已拍板（先落文档）：** ① 定位是**个人工具**；② **不做**“按目录/扫描根自动分类”，分类/标签由用户显式维护；③ **数据永远在 exe 旁**（便携优先），不迁 AppData；④ `rewritten/unrelated` 告警必须由用户点“**我已确认，继续**”才解除，**告警不会自己消失**；⑤ 默认检查**所有有 remote 的仓库**，每仓可暂停/归档，`isOwn` 不再作为跳过依据；⑥ 关闭窗口时若还有任务，先提示，用户确认后**取消任务再关闭软件**（干净简洁）。
>
> **同日追加（实现取向）：** ⑦ 发布形态当前只支持**便携版**（`pnpm desktop:portable` → `dist/git-nest-portable/`）；安装版（NSIS 等）保留运行时布局与构建入口、暂不启用，数据根策略留扩展位。⑧ 开发以**桌面形态**为主：`pnpm desktop:dev` 一条命令（Tauri 托管 API + Vite）；浏览器开发只作辅助。
>
> 本文原先与以上冲突的建议（按目录自动分类、迁 AppData、按 `isOwn` 默认跳过、裁剪标签/图标、分发产品门槛）已作废，正文相关处已改写；决策原文与实现含义见 §10、§11。浏览器形态未拍板。

---

## 0. 一页结论

**这不是一个“功能不够”的项目，而是一个核心承诺已经写清楚、关键路径上却还会说出不成立的话的项目。**

它的产品方向是成立的：把散在本机的仓库收进一张表，回答“有哪些 / 哪些要动手 / 动手会发生什么”，并用“只 fetch、只 ff-only、不自动更新”建立信任。当前真实数据也说明价值已经发生：5 个仓库里有 2 条认真写下的记录（视频来源、封面图），441 次检查里有 17 次真实失败被记录。**下一步的收益不在再加一轮视觉，而在把“别拉错、别报假成功、自动检查真的被看见、用户记录丢不了”做到无懈可击。**

1. **安全判决（“别拉”）目前不可靠，且有漏报。** 分支跟踪非 `origin` 上游（fork 常见）时，检查抓错远程；上游 force push 后 `pull` 的基线闸会被绕过，**静默快进到被改写的历史**。即使走的是 `origin`，检测到 `rewritten` 后下一次 auto-fetch 会把基线换成新的上游 SHA，在应用持续运行、本地只是落后且不手动检查的常见场景下，**“别拉”最多到下一轮 auto-fetch（≤30 分钟）就自行消失**。切分支则相反：会把旧分支的基线拿去比新分支，**误报“别拉”**。
2. **更新结果会说假话。** `failed` / `skipped` / `already_up_to_date` 都被服务端记成 `done`，行内按钮只要拿到一句话就显示**“已更新”**；详情页的更新失败与跳过基本看不见。断网且本地落后时，`pull` 失败还会被误判成“跳过：本地有提交会挡路”，不计失败、不落错误记录。脏工作区明明会被跳过，列表却显示“可更新”、仍给勾选和更新按钮。
3. **自动检查的结果不会到达已打开的界面。** 服务端每 :00/:30 写 `repo_state`，但前端关闭了窗口聚焦重取、没有轮询，auto-fetch 完成也没有通知；设置里的“现在跑一轮”同样只刷新命令日志，不刷新清单。用户不点刷新，屏幕上的数字就停在打开那一刻。
4. **认证策略把最常见的私有仓库路径排除了。** 每条 git 命令都带 `-c credential.helper=`，连系统凭据管理器和 `gh` 的 host 级 helper 一起清掉；报错却建议用户“先在终端里认证（推荐 `gh auth login`）”，而这条建议在本工具里不成立。当前本机 4/5 是 SSH，所以本人可能没撞上；一旦遇到私有 HTTPS 仓库，这就是主路径。
5. **核心工作流还不足以支撑“30–200 个仓库”。** 没有“全选可更新”/表头全选；勾选跨筛选保留、更新与移出后不回收；若选中的仓库都已被移出，批量提交会 400 且清单页不显示错误。顶部“刷新”是阻塞跑完整轮 auto-fetch，无进度、无取消。扫描导入后不检查、全部未分类、没有批量分类，100 个仓库就是 100 次“编辑→选分类→保存”。
6. **用户自己积累的资产（记录、标签、分类）没有安全网。** 记录/标签/分类没有归档、撤销、导出或导入；“移出清单”是硬删；迁移策略明文写“删库重建，项目重新扫一遍就回来”——项目回得来，记录回不来。SQLite 是 WAL 模式（实测主库 405 KB、WAL 4.13 MB，只拷 `.db` 会丢已提交记录）；关窗时直接硬杀 sidecar（已拍板：有任务先提示，确认后取消任务再优雅关闭）；安装包/数据目录还有开箱不可用的组合。
7. **分类/标签当前零采用，但手动模型保留。** 当前 5 个项目全部未分类、0 标签；主截图 16 个项目也全部未分类。这说明手动归类有成本，但不构成“按目录猜分类”的理由——目录名可以是任意东西，不能靠枚举或映射去猜。**已拍板：不做目录/扫描根自动分类；分类与标签由用户显式维护，现有手动分类/标签/图标能力不因本次样本裁剪。** 该优化的是手动归类的效率（导入页/清单批量设置、更顺手的入口），不是自动推断。类型图标、图片代理、检查流水等另行按使用证据评估；记录、README、风险判决是真正的差异化，应留下并加强。
8. **技术形态不必推倒重来。** Tauri + Node sidecar + Fastify + SQLite 已经跑通，重写 Rust 或换 Electron 都解决不了当前的信任与交付问题。安装包 25–37 MB、解压约 99 MB（其中 Node 运行时约 83 MB）；保持现状、补齐数据目录/卸载/单实例/退出语义，比换壳划算。浏览器形态建议（未拍板）诚实降级为**开发/无头模式**。
9. **它不应变成通用 Git 客户端。** 对标 Gita / gitup / Fork / GitHub Desktop，git-nest 更可信的定位是“**本地收藏/备份仓库的更新管家 + 可读的风险判决 + 你自己的记录**”，而不是 merge/rebase/提交图/多分支操作的正面竞争。当前“只 fetch、只 ff-only、不自动更新”的红线就是这个定位最值钱的部分，应保留。
10. **如果只做三件事：** ① 重做安全判决的基线与上游模型（含 fork、切分支、告警持久化）；② 把更新/检查的结果分类和自动刷新修到“所见即所得”；③ 补“全选可更新 + 任务中心 + 导入后自动检查”，并在动数据之前先加导出/备份。

---

## 1. 项目、数据与评审方式

| | |
|---|---|
| 产品 | 本机多仓库状态清单 + 安全判决 + 批量 fast-forward；本地优先、单用户、无鉴权 |
| 形态 | Tauri 2 桌面壳 + React/Vite 前端 + Fastify/better-sqlite3 Node 服务；浏览器开发模式 |
| 当前分支 | `style/ui-polish` @ `5ab4eb9`，34 个提交领先 `master` |
| 当前数据 | 5 个项目；2 条非空记录；分类 0 使用；标签 0；`update_checks` 441 行（17 次失败：8 timeout / 9 network）；4 SSH / 1 HTTPS 远程 |
| 历史数据 | 主截图 16 个项目，全部未分类、0 标签；`LIST-SCALE.md` 10 月为 15 个项目、标签 0 |
| 测试基线 | 87 个测试文件 / 877 条用例；全量并行跑有 6 条超时，单独重跑均通过；`pnpm typecheck` 因工作区 WIP 的 3 个未使用 import 失败（见附录 A） |

**五个评审分区：**

| 分区 | 关注 |
|---|---|
| 产品 / 定位 | 核心问题是否成立；承诺与交付落差；范围与定位；市场差异化 |
| 用户流程 / 交互 | 首次上手、日常分诊、单条/批量更新、详情、设置、失败反馈 |
| Git 领域 | 多 remote / upstream / fork、历史改写判决、凭据、自动 fetch、仓库形态 |
| 技术形态 | Tauri/Node/HTTP 的代价；数据目录、安装升级、退出与备份；发布 |
| 外部对标 | GitHub Desktop、Fork、GitKraken、Tower、Sourcetree、VS Code、Gita、gitup、lazygit 等 |

**证据边界：** 关键领域行为做了临时仓库实验与隔离的假 helper / 本机 401 服务验证；关键流程用临时端口 + 临时数据库 + 9 个临时仓库做了端到端 API 验证。未做真机点击式 UI 走查（前端结论由组件代码与实测数据推出）；未做真实 MSI/NSIS 安装；未调用真实系统凭据、真实 GitHub 或真实 SSH；未实测 30–200 尺寸下的整机耗时。文中已把“实测 / 读码 / 推断”分开。

---

## 2. 承诺与兑现对照

| 定位承诺 | 现状 | 判断 |
|---|---|---|
| **一个仓库一行、一个时刻** | 状态/上次检查/待拉提交读 `repo_state`；当前分支/差异读实时 lean 状态；详情卡又现场重算判决（`StatusCard.tsx:244-284`）。外部 `git pull` 后可同时显示“可更新”+“↓0 ↑0”。 | **未兑现** |
| **状态保持新鲜** | auto-fetch 每 :00/:30 写库，但前端不重取、不轮询、不聚焦重取；设置里“现在跑一轮”也不失效清单。 | **未兑现（屏幕层）** |
| **不拉被改写历史** | 仅对“origin 上游 + 单次检查”成立；fork/upstream 可绕过闸；告警下一轮自清；切分支会假警报。 | **未兑现** |
| **更新由你勾选、只 ff-only、可预期** | 只 ff-only、服务端复查、拉前基线复查都在；但跳过/失败被显示成“已更新”，断网失败被说成“本地提交挡路”，脏工作区先报可更新再跳过。 | **半兑现，反馈失真** |
| **勾选好之后批量更新** | 有行内勾选 + 阈值确认；没有全选、选择集不回收、隐藏选中无提示、无取消、无任务中心。 | **半兑现** |
| **记录让这张表几年后还看得懂** | 记录模型与搜索已用起来；但无备份/导出/归档/撤销，迁移=删库重建，移出=硬删。 | **未兑现** |
| **本地优先 / 单用户 / 无鉴权** | 回环 + Origin 写闸 + CSP + 图片白名单做得认真；但 Google Fonts 在启动时外发请求，与“联网只发生在 fetch”冲突；自动 fetch 无开关。 | **基本兑现，有口径漏洞** |
| **数据永远在 exe 旁、便携优先** | DB + WebView2 数据 + 日志都在 `<exe>\git-nest-data\`；可整目录拷走。代价是 Program Files 只读、卸载遗留、备份必须带 WAL。 | **保持（已拍板）**；修交付细节 |
| **Windows / macOS / Linux 安装包，浏览器也能用** | 仅 Windows 产出与验证；浏览器需要 Node + pnpm 起 dev。 | **过度承诺**；个人工具下收窄为 Windows 已验证 + 开发用浏览器 |
| **不是 Git 客户端** | 只 fetch / 只 ff-only / 不自动更新 / 不 merge/rebase/push，守住了。 | **兑现，应保留** |

---

## 3. P0：先修这些，否则核心承诺不成立

### 3.1 安全判决：三种情况会让“别拉”失灵

这是最需要优先处理的一组，因为它直接对应产品立身之本（“尤其避免更新到作者删库/重置仓库/改写历史”）。

**(a) fork / 非 origin 上游：抓错远程，改写历史闸会被绕过（实测）。**
`fetch.ts:58,232` 固定抓 `origin` 并映射到 `refs/remotes/origin/*`；`log.ts:179-180,210-218` 只认 origin；但 ahead/behind 与判决读的是当前分支的 `@{u}`。当 `origin` 是 fork、`main` 跟踪 `upstream/main` 时：

- 上游前进后，`analyzeUpdates` 仍报 `up_to_date / behind:0`（只抓了 fork）；用户以为“已是最新”。
- 上游把 C 改写为 C2 并 force push 后，`pullRepo(lastUpstreamSha=C)` 仍返回 `outcome: updated`，HEAD 变成 C2；`C` 已不在历史里，**旧基线已被丢弃，闸没有拦住**。对照的 origin 跟踪组则正确 `skipped`。
- 只有 `upstream` 没有 `origin` 的可用仓库，检查直接报 `no_remote`，但原生 `git pull --ff-only` 实际能成功。

修复不是补一个 `origin` 特例，而是：**检查与 pull 都抓“当前分支真正跟踪的那个 remote”，并在 `refs/remotes/<remote>/*` 上比较**；闸与 pull 必须针对同一个 remote/ref。没有 origin 不应等于没有远程。

**(b) 告警自清：`rewritten` 最多活到下一轮 auto-fetch（实测）。**
`writeRepoState` 在 `rewritten` 时仍把 `report.upstreamSha`（fetch 之后的新上游 tip）存成基线（`repo-state.ts:83-113`）；下一轮 `analyzeUpdates` 用这个新 tip 当基线，它当然是自己的祖先，于是判决翻回 `safe`；若本地 HEAD 是新历史的祖先（“本地仅落后”的常见场景），`canPull` 变 `true`。服务端更新闸读的正是这份 `repo_state`（`updates.ts:287`），于是**自动放行**。实验：round 2 返回 `rewritten/canPull:false`，round 3 返回 `safe/canPull:true`。

后果：用户打开应用晚一点、或没在 30 分钟内看到，告警就没了，更新按钮重新出现。**已拍板：`rewritten/unrelated` 告警不会自己消失；必须由用户明确点“我已确认，继续”才解除，确认前服务端更新闸保持关闭。** 自动 fetch、再次检查、切分支都不自动清除。

**(c) 切分支误报 + 三处口径相反（实测）。**
`log.ts:202` 与 `inspect/index.ts:207-209` 都是**数据库旧 SHA 优先**，`pull.ts:165-167` 是**本地 `@{u}` 优先**。在 `main` 建立基线后切到 `feature`：检查会把旧分支基线拿去比新分支 → `rewritten`（界面“不推荐/别拉”，服务端闸也会拦），但同一状态 `pullRepo` 却 `already_up_to_date`。把 remote 指向另一个仓库时，旧基线还会把 `unrelated` 盖成 `rewritten`（“作者换了仓库”被说成“作者 force push”）。`ARCHITECTURE-REVIEW.md` §1.1 指出的这条仍未修；`pull.ts` 的本地优先与专门用例已经证明正确方向。

**建议的统一模型：**

1. 解析当前分支 `@{u}` 得到 `<remote>/<branch>`；`remote != '.'` 时抓该 remote，并保持对应 refs；`remote == '.'` 时不联网、不做“作者改写”判断。
2. 基线带作用域：至少 `{remote, upstreamRef, sha}`；仅在当前上游 ref 相同时使用。优先“fetch 前本机 `@{u}` 的旧值”（`pull.ts` 已如此），数据库值只作同 ref 的兜底。
3. `rewritten/unrelated` 一旦产生，保存为**待确认事件**；不要推进基线，更新闸继续拒绝。**只有用户点“我已确认，继续”才解除**；确认后把基线推进到当时的上游、记录确认时间，并重新允许更新；再次发生改写需要重新确认。下一轮 sync、切分支、换 remote 都不得自动清掉事件。
4. `check`、`inspect`、`pull` 共用同一个基线解析函数；补测试：fork 上游前进、fork force push、连续两轮 auto-fetch、切分支、换 remote、只有非 origin remote、告警跨轮保留、未确认时闸始终关闭、确认后才放行。

### 3.2 更新结果反馈：跳过/失败被显示成“已更新”

- **结果分类断了**：`runApply` 对 `updated`、`already_up_to_date`、`skipped`、`failed` 都 `markDone`（`updates.ts:345`）；`sync.ts:26-40` 只在 `item.state === 'failed'` 时标失败；于是 `failed`/`skipped` 的 `text` 是原因句子、`failed` 却是 `false`。`ProjectRow.tsx:348-374` 又写成“只要 text 非空且非 failed 就显示已更新”。实测脏工作区跳过、远端不可达失败都会变成“已更新”；详情按钮则退回“更新”，失败只在 `title` 里。
- **失败被误判成跳过**：`pull --ff-only` 失败后先调用 `explainBlocked`（`pull.ts:97-100,239-256`）；只要本地 refs 显示 `behind > 0` 且 `ahead = 0`，就返回 `skipped / diverged / error:null`，文案“本地有提交会挡路，无法快进到远程的 N 个提交”——而此时本地根本没有领先提交。断网/VPN/认证过期都被这样包装，失败不落 `repo_state`、`failed` 计数为 0（实测：本地已 fetch、落后 1，随后远端不可达 → `outcome: skipped`）。
- **“可更新”本身也可能是假的**：`analyzeUpdates` 不读工作区，脏工作区仍得 `safe/canPull:true`；列表 `attention=ready`，勾选/更新按钮照给；`pull` 的 preflight 却必定跳过。列表又不显示 dirty（lean 档不读工作区），于是用户进入“可更新 → 点更新 → 已更新 → 还是可更新”的循环。
- **保守闸门的代价**：任意未跟踪文件（构建产物、临时文件等）也会让更新被跳过；很多仓库其实可以安全快进。可考虑只对“已跟踪改动”硬拦、对未跟踪文件让 `git pull --ff-only` 自己拒绝冲突，或至少显式标出“因未跟踪文件跳过”，别让用户反复撞同一堵墙。
- **批量汇总丢信息**：工具栏只渲染 `updated/commits/failed`（`ListToolbar.tsx:78-88`），不显示 `upToDate/skipped`；`runCheck` 的 `failed` 只数抛异常的项，正常返回的 `report.error` 不计失败，导致检查失败在详情也静默。

**建议：** 让结果成为一等数据：`updated → 已更新（N 个提交）`、`already_up_to_date → 已是最新`、`skipped → 已跳过 + 可见原因`、`failed → 更新失败 + 可见原因`；行内、工具栏、详情、批量报告共用这一套，原因不能只放 `title`。`explainBlocked` 只在确证“本地有提交导致无法快进”时使用；网络/auth/超时一律归 `failed` 并落账。`ready` 的判定应把工作区可更新性纳入（至少显式标注“有改动，会被跳过”）。为“落后 + 断网”“脏工作区”“跳过与失败”各补前端/服务端用例。

### 3.3 自动检查的结果不会到达界面

服务端每轮 auto-fetch 只写数据库（`auto-fetch.ts:150-175`）；前端 `QueryClient` 显式 `refetchOnWindowFocus: false`，`useProjects` / `useStatuses` 无轮询（`main.tsx:9-17`、`features/projects/queries.ts:43-49`）。设置里的“现在跑一轮”只失效 `['commands']`（`CommandsSection.tsx:32-36`），不失效清单。于是：

- 窗口开着时，30 分钟一轮的定时 fetch 在屏幕上等于没发生；相对时间也不会自己走。
- 用户点“刷新”才会把新结果拉进来，而这恰好削弱了“自动检查可信”的感知。
- 新导入的仓库要等 30 秒首轮，之后仍不会自动出现；用户看到的是“待检查 / 没查过”。
- 数据库里每项目已经跑了 86–91 轮，界面却可能一直停在打开时的状态。

**建议（最高 ROI）：** 在页面可见时给 projects/status 加 60 秒轮询并在窗口聚焦时重取；或复用现有 SSE，在 auto-fetch 完成后推送“状态已更新”让前端失效；最简的起步是暴露 `lastAutoFetch.at` 做轻量比对。同时把“上次自动检查 / 下次检查 / 最近失败 / 正在检查”做成常驻可读状态。验收：保持窗口打开，触发一轮 auto-fetch，不点任何按钮，列表与详情的“上次检查”在 ≤60 秒内一致更新。

### 3.4 私有 HTTPS 认证被禁用，建议却指向无效路径

`runner.ts:44-55` 给每条 git 命令加 `-c credential.helper=`，`runner.ts:144-156` 又设 `GIT_TERMINAL_PROMPT=0` / `GIT_ASKPASS=echo`。实测（假 helper + 本机 401 服务，未读真实凭据）：

- 正常 git 会调用系统/仓库 helper；加上 runner 同款参数后 helper 完全不调用，直接 `fatal: unable to get password from user`，归因 `auth`。
- 即使配置了 `gh auth setup-git` 的 host 级 helper，也同样被清掉；`credential.interactive=false` 本身并不会禁用 helper，是 `credential.helper=` 这一步把已存凭据一并排除了。
- 报错文案却是“私有仓库请先在终端里认证（推荐 `gh auth login`），git-nest 不会替你输入凭据”（`errors.ts:108-114`）——用户照做，下一次仍然失败。当前只剩 URL 内嵌 token 或 SSH 可用；GitHub HTTPS↔SSH 自动换路又只在 `network` 失败时触发，且只认规范 GitHub 地址。
- 顺带：带 token 的 remote URL 会原样进入 `projects.remote_url`、命令日志和界面，错误脱敏并不覆盖这些路径（`runner.ts:162-170`、`CommandsLogDialog.tsx:125`、`RemoteRow.tsx:18-28`）。

**建议：** 保留“无交互、不挂死”，但不该清 helper：用 `GIT_TERMINAL_PROMPT=0` + `-c credential.interactive=false`（GCM 可加 `GCM_INTERACTIVE=0`），让已配置的 helper 提供凭据；无凭据时快速失败。SSH 侧考虑 `BatchMode`/`ConnectTimeout` 并补齐 `Permission denied (publickey)`、`Host key verification failed` 等归因。错误文案必须与真实能力一致。补认证矩阵测试（系统 helper / gh host helper / 无凭据 / URL token / SSH agent / 带口令 key）。参考：[gitcredentials](https://git-scm.com/docs/gitcredentials)、[credential.interactive](https://git-scm.com/docs/git-config#Documentation/git-config.txt-credentialinteractive)、[GCM_INTERACTIVE](https://github.com/git-ecosystem/git-credential-manager/blob/main/docs/environment.md#gcm_interactive)、[VS Code askpass](https://github.com/microsoft/vscode/blob/main/extensions/git/src/askpass-main.ts)。

---

## 4. P1：核心闭环与用户资产

### 4.1 批量更新与长任务：没有“全选可更新”，选择集失控

- 表头第一格是空 `<th>`（`ProjectTable.tsx:179-213`）；只有 `attention=ready` 的行有 checkbox（`ProjectRow.tsx:130`）。没有“全选当前可更新 / 更新全部可更新”。截图里 11 个可更新要勾 11 次；30 个仓库就是 30 次。
- `picked` 跨筛选保留（`ProjectsPage.tsx:71-75`，设计上有意为之），但界面不显示“其中 M 个不在当前筛选”；更新完成后勾选框随状态变成 `synced` 而消失，`picked` 仍在，工具栏继续“已选 N 个 / 更新选中的 N 个”。移出已选行后 `picked` 不清理；若选中项已全部移出，批量提交会 400（`updates.ts:112-113`），而清单页从未渲染 `sync.error`，用户点了没反应。
- 任务状态是单槽且按页面各一份：列表页的行更新与批量更新共享同一个 `useUpdateTask` 槽，详情页另有一个；同一页面内新任务顶掉旧流，旧任务在服务端继续跑但进度丢失；不同入口之间没有互斥，可并发触发。`giveUp` 不清理 `items`，断流后行按钮永久“更新中…”。没有取消、没有任务中心、没有按任务续看。
- 顶部“刷新”同步等待整轮 auto-fetch（`diagnostics.ts:42-44`）：无进度、无取消、不按当前筛选；5 仓库实测只报 `{checked:3, skipped:1}`（1 个无远程仓库不在任何计数里）；最坏 200 仓库 × 120s / 4 ≈ 100 分钟。后台与前台共用 FIFO 网络队列，auto-fetch 全量入队会堵住用户随后点的单仓更新。
- 一次更新最多 3 次网络 fetch（基线闸 fetch + `git pull` 自带 fetch + 更新后 `syncRepo` 再 fetch）；弱网下这放大了 17/441 的失败面。

**更高效的模型：** 表头全选“当前筛选的可更新项” + 工具栏“更新全部可更新（N）”；选中区显示“已选 / 当前筛选 / 全部可更新”，支持“只看已选”；更新后自动移除成功项、保留跳过/失败供重试；移出与筛选变化时清理/提示隐藏项。把更新和检查都做成可取消、可续看、有逐仓结果的任务中心；后台抓取让位于前台操作（优先级队列或后台暂停）。顶部动作命名为“检查更新”，不再用容易与“全部更新”混淆的“刷新”。

### 4.2 首次上手：导入后没有下一步；分类只能逐个改

- 扫描导入不触发检查（`routes/scan.ts:84-159`），所有新仓库都是“待检查”；自动轮次最早 30 秒后，且界面不会自动刷新（3.3）。工具栏“刷新”只是图标，新用户不知道那是联网检查；旧文档里的“联网检查更新”主操作已不存在。
- 导入固定 `category:''`（`ScanResults.tsx:71-73`）；没有分类/标签选择，也没有清单级批量编辑。按 30–200 仓库目标，归类成本会直接劝退分类功能。
- 导入成功与移除成功都通过 `ErrorNote` 展示（`ScanSection.tsx:172-176`），成功消息看起来像报错；导入后结果行仍按“未入库”显示，不标记已入库、不重扫。
- 当前真实数据正好印证：分类 0 使用、标签 0 使用，而记录 2/5 在用——手动归类的成本确实高，但正确解法是降低手动成本，不是用目录名猜。

**更高效的模型：** 扫描结果页直接允许“选择分类/标签 → 添加并检查这 N 个”；导入后自动入队一次 check 并显示进度/结果；清单支持勾选后批量设分类/标签，以及暂停/归档。**已拍板不做“按目录/扫描根自动分类”**：分类与标签只能由用户显式选值，不对路径名作推断或枚举映射。批量设置已经能让 100 个仓库一次归类，不需要猜。

### 4.3 “动手会发生什么”与同一行的两套事实

- **只看得到 4 条提交。** `repo_state.incoming` 固定保留前 4 条（`repo-state.ts:26,111`），行内展开只有这 4 条 + “还有 N 个”，没有更多入口；详情卡不展示要拉进来的提交。用户问“会拉进来哪些提交”，2176 个落后只给出 4 条标题。`GET /projects/:id/log` 已经在，但 UI 不用。建议详情提供一个“查看全部/前 50 条”按需读取，行内保留摘要。
- **远程地址看不见。** `RemoteRow` 只渲染 `http(s)`；SSH 远程整行隐藏（`RemoteRow.tsx:5-34`），编辑资料里也没有 remote 输入项；当前 4/5 是 SSH。用户无法确认“这是哪一份、从哪来”，也无法在认证/换 remote 时排查。建议 SSH/本地 remote 用只读等宽文本 + 复制，不猜 URL。
- **行动桶吞掉真实状态。** `no_remote / no_upstream / missing / not_a_repo / error` 全部落 `unchecked`“待检查”；`Diff` 又在 `!hasCheck` 时先返回“未知”，所以“没有上游”这类已知事实在清单里永远看不到；用户被引导去刷新，数字不动。`safe` 且本地领先也归“已同步”，同屏差异却是 `↑N`；`rewritten/unrelated` 的行动词叫“不推荐”，弱于文档里的“别拉”。`gone/no_upstream` 判决在 `applyVerdict` 永不产出，是死词表。
- **不可更新的行仍可操作。** 目录不在了、分支没有上游、脏工作区、外部已 pull 的行，只要数据库里 `attention` 还是 `ready`，就仍给勾选/更新；点下去只会跳过。`StatusCard` 自己写着“按下去只会被服务端跳过的按钮就是死控件”，但脏工作区时 `canPull` 仍为 true，按钮照出。
- **详情反馈缺失。** `lastAttempt` 没传给 `StatusCard`；检查失败的 report 被标成 `done`，任务级 `error` 为空，详情不显示；点“联网同步”时更新按钮还会显示“更新中…/已更新”（`stateOf` 不区分 check 与 apply）。

**建议：** 远程事实统一读 `repo_state`（或明确区分“上次检查的远程结论”与“本地实时状态/本地重读”），行动资格同时看实时事实与库结论；`synced` 改名“无需更新”，为本地领先/异常态增加单独表达；`blocked` 文案改为“别拉/有风险”；`待检查` 只包含真没查过的；详情展示最近尝试、失败与跳过原因，以及完整提交列表入口。

### 4.4 自动 fetch：默认全量、不可关、无退避、不感知前台

- 固定启动 30 秒后首轮，之后本地 :00/:30 一轮；无开关、无间隔、无单仓暂停、无失败退避/抖动、无“最近刚 fetch 过就跳过”、无前台/可见性判断、无托盘/后台常驻（关窗即退出 sidecar）。
- 候选来自数据库缓存的 `remote_url`（`auto-fetch.ts:67-73`），而不是仓库当下事实：入库时没有 remote、后来才加 origin 的仓库永远不会被自动抓；删掉 origin 的仓库仍每轮被抓，`no_remote` 还被计进“有结论”。
- `isOwn` 把“是不是我写的”与“是否参与自动检查”混成一个布尔；当前 0/5 使用、10 月 1/15；勾错会让仓库静默漏检。**已拍板：默认检查所有有 remote 的仓库（自己写的也照查，自己的项目一样可能有人协作/更新）；每仓可暂停/归档；`isOwn` / `includeOwn` 不再作为跳过依据（实现时建议一并删除；若保留“我自己的”仅作展示标签，不影响检查）。**
- 12:29:00 启动会在 12:29:30 与 12:30:00 连跑两轮；设置文案“每 30 分钟一轮”与实际对齐不符。
- 对照组：VS Code 在编辑器窗口默认关 autofetch，只在仓库空闲且窗口聚焦时 fetch，认证失败即停用；GitHub Desktop 选中仓库默认 1 小时、最小 30 分钟、带 0–30 秒抖动、后台暂停、跳过 30 分钟内已 fetch、只服务当前仓库；Tower 支持 per-remote `Skip on Auto-Fetch`；Gita/gitup 是显式命令触发。[VS Code autofetch.ts](https://github.com/microsoft/vscode/blob/main/extensions/git/src/autofetch.ts)、[GitHub Desktop background-fetcher](https://github.com/desktop/desktop/blob/development/app/src/lib/stores/helpers/background-fetcher.ts)、[Tower fetch](https://www.git-tower.com/help/guides/remote-repositories/fetch/windows)。

**建议：** 默认范围已拍板为“所有有 remote 的仓库”，但节奏必须可控：总开关 / 间隔 / 单仓暂停 / 归档 / 失败退避与抖动 / 应用聚焦时过期重取 / 跳过刚查过的仓库。候选从 git 实际 remote 派生，不用 DB 缓存当闸。前台操作优先于后台轮次；启动首轮与整点轮次避免连跑。

### 4.5 数据资产与交付：记录丢不起，但现在的安全网不够

> **已拍板：数据永远在 exe 旁，便携优先，不做 AppData 迁移。** 数据根“永远在 exe 旁边”是你在 `lib.rs:64-67` 里明确写下的要求；下面所有建议都在这个前提下展开，不再提“安装版默认系统数据目录”。

**用户资产：** 记录是你最长期、最难重建的内容（当前 2/5 条，含 B 站来源链接与封面图），但：

- “移出清单”硬删 DB 行，记录/标签/分类/加入时间一起消失（`RemoveDialog.tsx:30-38`），无归档、无撤销。
- 无导出/导入；`migrations.ts:3-17` 明文“改结构=删库重建，项目重新扫一遍就回来”——项目能扫回来，记录回不来。README 却承诺“几年后还看得懂”。**已拍板个人工具**，不要求企业级迁移体系；但记录是个人多年资产，导出/备份/归档仍值得做，schema 改动前至少自动备份旧库。
- SQLite 是 WAL 模式；实测 `git-nest.db` 405 KB、`-wal` 4.13 MB，只拷 `.db` 时 `update_checks` 从 441 变 231（SQLite 要求 WAL 随库备份）。无在线备份 API；关窗时壳直接 `child.kill()` 硬杀 sidecar（`lib.rs:723-735`），sidecar 的 SIGINT/SIGTERM 优雅退出走不到；正在跑的 git 子进程也未必随之结束（推断）。
- 安装：数据根固定 exe 旁；MSI 默认装 `Program Files`（普通用户只读）→ 启动即失败；NSIS 实际装 `%LOCALAPPDATA%\git-nest`，而 README/错误文案曾写成 `%LOCALAPPDATA%\Programs\git-nest`（本次已修正 README / SIDECAR / TAURI-PITFALLS；`lib.rs` 错误文案仍待修）；卸载脚本不删 `git-nest-data`，却提供一个删 `%APPDATA%\<identifier>` 的“Delete the application data”勾选，删不到真实数据；无单实例，重复启动可能抢端口/共享数据目录；无 CI、tag、LICENSE、签名、更新器、真实图标；README 曾写三平台安装包（本次已收窄为 Windows 已验证）。**已拍板个人工具 + exe 旁数据 + 便携版先行**：当前只交付便携版；NSIS/Tauri bundle 结构保留给未来安装版、暂不启用；MSI 默认关闭。

**建议（个人工具 / 便携优先）：**

- **交付**：当前只交付便携版（`pnpm desktop:portable` → `dist/git-nest-portable/`）；便携与未来安装版共用运行时布局，`desktop:build` 与 bundle 配置保留但不启用；MSI 默认关闭（保留自定义安装目录/`GIT_NEST_DATA_DIR` 作为逃生口）；修文档与错误文案路径。
- **数据**：导出 Markdown/JSON + 导入、归档/撤销、关闭前备份（`VACUUM INTO` 或整目录含 WAL）、schema 指纹；写操作前自动备份。
- **关闭**：有任务时先提示，确认后取消任务、优雅关闭 sidecar/DB，再关窗；不再 `child.kill()` 硬杀（见 §4.7）。
- **不做（当前定位）**：AppData 迁移、跨平台安装包、签名/自动更新/CI 等分发工程；如果未来改做可分发产品，再单列阶段。

### 4.6 常见仓库形态与明确边界

| 形态 | 现状（实测/读码） | 建议 |
|---|---|---|
| linked worktree | `readRepoFacts` 读不到共享 config/refs → `no_commits`；同一仓库 `analyze` 却 `behind 1`、`pull` 能更新 | 回退 CLI 解析 `--git-common-dir`；或明确不支持并识别标注 |
| bare 备份库 | 扫描只找 `.git`，找不到；手动添加后 status/pull 报“不是 git 仓库”，`analyze` 能 fetch | 识别 bare；明确“无工作区不能快进”，或提供只读状态 |
| detached HEAD | status `detached` 正常；`analyze` 报 `error: HEAD does not point to a branch`，每轮 auto-fetch 记失败 | 归为 `no_upstream`/可落库的 `detached`，不当错误 |
| submodule | 扫描超级仓库自身会列出子模块；独立 `pull` 可让子模块漂离父记录；`update --init` 后常 detached | 默认不纳入独立检查/更新，或标注“由父仓库管理” |
| 本地领先 | `safe && !canPull` → 行动桶“已同步”，差异却是 ↑N | 拆出“本地领先/无需拉取”，别叫已同步 |
| 只评估当前分支 / 本地上游 | 其他分支不查；`remote=.` 仍抓 origin，本地 main 重写会被报成“作者改写历史” | 写进边界；`remote=.` 不联网、不做作者改写判定 |
| 浅克隆 | 快进正常；历史不完整时 `rewritten/unrelated` 可能失真（未构造实验） | 标“历史不完整，无法确认”，不要给强判决 |

### 4.7 关闭窗口：有任务先确认，确认后取消任务再关闭（已拍板）

**目标行为：**

1. 用户点窗口关闭时，若存在运行中的任务（检查 / 更新 / 扫描 / 自动 fetch 等会写数据或联网的长动作）→ 弹**一次**确认：“还有 N 个任务在运行；关闭会取消它们。”两个动作：**继续关闭 / 不关了**。不逐任务询问，不在弹窗里展开任务明细——怎么干净简洁怎么来。
2. 用户确认后：停止接收新任务 → 取消当前任务（不再写新状态、终止正在跑的 git 子进程）→ 优雅停 sidecar（关 DB，让 WAL 正常收尾）→ 关闭窗口。已完成的结果保留；未完成的不冒充“成功”。
3. 用户点“不关了”：什么都不动，任务继续。
4. 没有任务时：不弹窗，直接优雅关闭；同样不硬杀。
5. 任务管理器强杀/断电无法保证；下次启动以数据库事实为准，不展示未完成任务的假结果。

**实现含义：** 需要统一的 active-task 视图与取消入口——目前只有 check/apply 有内存任务（`tasks.ts` 无 `cancelled`，无取消 API），scan / auto-fetch 未纳入；要一并收口。壳不能再只靠 `child.kill()`：关闭前向 sidecar 查询/取消并优雅退出，超时才兜底终止；无任务时也走同一条优雅停服路径。这是对“关窗即硬杀、WAL 残留”的结构性修复，和 §4.5 的数据安全是同一件事。

**适用形态（与开发启动方式的关系）：** 本条以**发布形态**验收：便携目录（以及未来安装版）是单入口，壳拥有 sidecar，能统一取消任务、停服、收尾 DB。开发态现在也已收成一条命令 `pnpm desktop:dev`（Tauri 通过 `beforeDevCommand` 拉起 API+Vite，退出时收掉），但开发态仍不是产品验收场景（HMR、数据在 `data/`、不打包资源）；发布态的单入口与任务/进程归属，才是第 6 条的验收对象。此前“开发两条命令只关壳、终端服务还在跑”的说明，描述的是旧开发形态与开发/发布边界；现在开发入口统一了，这条边界更清楚：**发布形态验收，开发形态只服务开发**。

---

## 5. P2：范围、形态与定位

### 5.1 范围与视觉长尾：分类/标签保留手动，不按目录猜

- **分类/标签零采用（观察，不是裁剪依据）**：当前 5 个仓库全未分类、0 标签；主截图 16 个也全未分类；历史 15 个项目时标签 0。它说明手动归类有成本，但**已拍板不做目录/扫描根自动分类**：目录名可以是任何东西，无法靠枚举/映射穷尽；分类与标签必须由用户显式维护。**现有自定义分类、94 个分类图标、IconPicker、标签、TagPicker 保留**，不因这次样本裁剪；优先做的是降低手动成本（导入时批量设置、清单批量归类）。标签颜色目前只在设置列表渲染一个点、列表/详情/筛选不用——这是半成品，补完或先收起来由实际使用决定，但不能用“自动分类”替代。
- **图片代理**：271 行安全网关 + 白名单、每跳重验重定向、落盘 LRU、额外主机设置与弹窗、CSP 限制，实际目前主要服务的是记录里的 B 站封面（8 图 / 314 KB）；设置项却叫“README 图片”，而它同样作用于“记录”。安全默认值（默认关、白名单）值得保留，文案要改为“README 与记录里的图片”；“额外主机编辑器”可后置，等真的遇到第二个图床再加。
- **项目类型与列表成本**：63 张类型 SVG + 规则 + 每次 `GET /projects` 的不限并发 `detectProjectType`；`FilterPanel` 为了全量计数又发一次不带筛选的 `/projects`（每次列表刷新可能对每仓做两轮磁盘检测）。建议 projectType 落库缓存、计数由服务端给、类型只保留已出现的一批。
- **“为以后”留的东西**：`update_checks` 已无读路径，每次 sync 仍写，每项目保留 2000 条（48/天 ≈ 41.7 天；200 仓库约 40 万行）；`/projects/:id/log` 当前 UI 不用；`/preview` 开发路由正式可达；Sider 有禁用的主题占位。要么把检查流水做成用户可见的“历史/证据”，要么删掉；主题占位在真正做之前删掉。
- **命令日志**：意图（自动联网必须留痕）很好，但只显示最近 50 条、无筛选/按轮次分组/复制原文/stderr；一次 auto-fetch 30 仓库约 200 条，列表加载本身也会产生 status 命令，很快淹没。建议按轮次/任务分组、可筛“只看联网/写操作”、保留失败原文；把自动检查的“上次/下次/失败数”放常驻位置。

### 5.2 技术形态：保留 Tauri + Node sidecar，不建议现在换壳

**已拍板个人工具**：不为分发投入跨平台构建、签名、自动更新、CI 等工程；数据保持 exe 旁便携优先；开发以桌面形态为主，`pnpm desktop:dev` 一条命令，浏览器开发只作辅助。下面关于 Electron/Rust 的取舍保留作参考，但当前都不做。

- 实测：NSIS 25.21 MB / MSI 36.98 MB；解压约 99 MB（Node 运行时 82.94 MB + 服务/native 4.73 MB）；sidecar 空库 WorkingSet 63.4 MB / Private 72.7 MB。Tauri 的“小”被 Node 运行时抵消了，但安装包仍明显小于典型 Electron。
- 收益：现有 TS 业务（git 语义、判决、传输、错误归因）与大量测试保留；Tauri 官方支持 Node sidecar。代价：两进程、固定端口、CORS/Origin 写闸、SSE 手写 CORS、CSP、sidecar 生命周期、WAL/退出/数据目录问题。**这些代价大多与壳/语言无关，先修具体故障比换壳划算。**
- Electron 能消掉 sidecar/端口/WebView2 细节，但包体与内存更大、native 模块要按 Electron ABI 重建、仍不解决数据与安装；纯 Rust 体积/内存最好，但重写成本高、语义回归风险大。**触发迁移的条件**：明确放弃浏览器形态且端口/CORS 成为持续负担（可评估 Tauri IPC/stdio 保留 Node）；或长期分发且 Node/native 跨平台构建成为交付瓶颈（再评估 Rust 影子实现 → 切换）。不要为“更干净”而一次性重写。
- **浏览器形态（开发已降级为辅助；产品化未立项）**：当前需要 Node + pnpm 起 `pnpm dev`，CORS/写闸默认只认 36378 与 Tauri origin，无静态部署/鉴权/多用户——事实身份是开发/无头调试模式。**开发主入口已改为桌面 `pnpm desktop:dev` 一条命令**；浏览器 `pnpm dev` 只保留作 API/界面调试。“独立 Web 服务”是另一个产品（需鉴权、部署、备份），与定位冲突，当前不做。保留 `platform.ts` 的降级能力用于开发/测试即可。
- **单实例/托盘/通知**：单实例优先级高（防双调度器、端口冲突、共享数据目录）；托盘/通知是可选增强，且主流通知多围绕 PR/CI，而非“可更新数量”；保持“默认不做通知”的定位没问题。

### 5.3 定位：做“收藏/备份仓库的更新管家”，不是通用 Git 客户端

- 多仓“状态总览 + 批量 fetch/ff-only”并非空白：CLI 有 Gita、gitup、mu-repo、repo，GUI 有 Fork/GitKraken 的工作区/仓库管理器，GitHub Desktop 批量导入仍是开放需求。git-nest 的增量应是：**桌面 GUI 的快速分诊**（行动优先排序、待拉提交预览、通俗风险判决）+ **本地优先/安全默认** + **记录/README 的收藏层**。仅宣传“批量更新”容易被免费 CLI 替代；进入 merge/rebase/提交图则进入 Fork/Tower 的正面战场，且违背红线。
- 当前数据说明“记录 + 更新检查”是真需求；“分类/标签/图标”尚未验证，但**已拍板保留手动模型**，不按目录猜；分类能力是否继续加深由真实使用决定，不是靠样本裁掉。
- **已拍板：个人工具。** 因此不为可分发产品做跨平台、签名、自动更新、CI、企业级迁移等门槛工程；优先把手头的信任、闭环、数据备份做好。README 原先把“三平台安装包 / 浏览器完全可用”当产品承诺，本次已收窄为“Windows 已验证 + 开发用浏览器模式”。
- 个人工具不等于可以不要数据安全：记录/分类/标签仍是你自己的多年资产；导出、备份、撤销与关闭前确认仍按 §4.5 / §4.7 做。

### 5.4 文档作为“正本”已经再次漂移

`软件定位.md §10` 仍列着已落地的 `repo_state`、`sync()`、更新后同步、提交落库、弹窗删除；`DESIGN.md` 仍有若干旧现状（如“没有清单级多选/图片仅 data:image/深色令牌/取消与重试”）；`软件定位.md` 写 `commands` 表（不存在）、“启动时一轮”（实际 30 秒后）；`ARCHITECTURE-REVIEW.md` 状态仍是“待开工”，但 1.4/1.5/1.7 已修，§1.1/§5.1 仍在。项目最宝贵的资产之一是“写清楚为什么”，文档一旦失真正本会反过来误导评审与后续决策。本次已先做两件事：① 新增 §11 决策记录与 §13 交互约定；② 修正 README 的“三平台 / 浏览器完全可用 / 绝不动工作区 / 每条命令都进日志”与 NSIS 安装路径说明。仍待对账：`软件定位.md §10`、`DESIGN.md` 旧现状段、`ARCHITECTURE-REVIEW.md` 状态、`src-tauri/src/lib.rs` 错误文案里的 `%LOCALAPPDATA%\Programs`。

另有一处口径冲突值得单说：`软件定位.md` 的红线写“联网只发生在 fetch”，但桌面应用启动时仍会请求 Google Fonts（`apps/web/index.html:153-160`）；打包形态也明确放行了它（`src-tauri/README.md:158-174`）。这既是隐私承诺的漏洞，也是本地优先产品的“第一印象”问题：要么把 IBM Plex 字体随包带上（或改用系统字体），要么把红线改成诚实的表述。README 的“绝不动你的工作区”本次已改为“fetch 绝不碰工作区；更新只在你触发后做 fast-forward”。**第 0 批已采用诚实表述**：README 与 `软件定位.md` 明写 Google Fonts 例外与系统字体回退；是否改为随包字体仍是一个可选的后续优化（不是本轮已做）。

---

## 6. “另类方案 → 更主流的替代”对照

| 现状的另类做法 | 代价 / 问题 | 更主流或更高效的替代 | 建议 |
|---|---|---|---|
| 每条命令 `credential.helper=` 清空，再自建 GitHub HTTPS↔SSH 自动换路 | 私有 HTTPS 全部不可用；`gh auth login` 建议失效；换路只覆盖规范 GitHub、只对 network 重试 | 保留系统/用户 helper，仅关闭交互（`credential.interactive=false` / `GCM_INTERACTIVE=0` / `GIT_TERMINAL_PROMPT=0`）；换路保留为可选增强 | **改（P0）** |
| 只认 `origin`，固定 `+refs/heads/*:refs/remotes/origin/*` | fork/upstream 抓错、状态陈旧、改写历史闸失效；只有非 origin remote 的仓库被判 no_remote | 按当前分支 `@{u}` 的 remote 抓取，使用对应 refs；必要时多 remote；`remote=.` 本地处理 | **改（P0）** |
| 基线按 project 存一个 SHA，check/inspect DB 优先、pull 本地优先 | 切分支假警报；换 remote 误归因；告警下一轮自清；三处结论不一致 | `{remote, upstreamRef, sha}` 作用域；fetch 前本地 `@{u}` 优先；`rewritten` 事件持久化，**仅用户点“我已确认，继续”才解除**；三处共用解析器 | **改（P0；已拍板确认方式）** |
| 固定 :00/:30 全量 fetch；无开关/间隔/单仓暂停/退避；不感知前台 | 凭据/网络/限流噪音；用户动作排在后台队列后；关窗即停；最近刚查过的也重查 | 默认检查所有有 remote 的仓库（已拍板）；可关/可调/每仓暂停/归档；失败退避 + 抖动；聚焦/可见时过期重取；前台优先；跳过刚查过的 | **改（P1；默认范围已拍板）** |
| 数据永远在 exe 旁 + 同时默认发 MSI | Program Files 只读导致开箱失败；卸载遗留/“删数据”勾选无效；升级换目录丢数据 | **保持 exe 旁便携优先（已拍板）**；当前只交付便携版，安装版（NSIS 等）保留结构与入口、暂不启用；修文档/错误文案路径；备份带 WAL | **保留（已拍板）+ 便携交付** |
| Tauri + Node sidecar + 本地 HTTP/SSE | 83 MB Node 运行时、两进程、端口/CORS/CSP/生命周期成本；浏览器形态却不可交付 | 保持现状并补洞；个人工具下不评估 Electron/Rust 重写；浏览器按开发模式（未拍板） | **保持（个人工具）** |
| “刷新”= 阻塞跑完整轮 auto-fetch；行内更新、批量更新、检查各自占用任务槽，不同入口可并发 | 无进度/取消；选择集与任务串台；失败/跳过不可见；30–200 仓库体验差 | 独立任务中心（进度、取消、重试、逐仓四类结果、可续看）；刷新/检查走任务；“更新全部可更新”一键 + 阈值确认；关窗有任务先确认、取消后再关 | **改（P1）** |
| `isOwn`：身份决定是否检查；候选来自 DB `remote_url` | 语义混淆；新加 remote 的仓库永不自动抓；勾错静默漏检；无 per-repo 控制 | **默认检查所有有 remote 的仓库（已拍板）**；每仓“暂停/归档”；候选从 git 实际 remote 派生；`isOwn`/`includeOwn` 退出检查策略 | **改（P1；已拍板）** |
| 分类/标签双轨 + 94 图标 + 标签颜色 + 图片代理额外主机 | 零采用；手动归类成本高；标签颜色半成品 | **不做目录/扫描根自动分类（已拍板）**；保留手动分类/标签/图标，降低批量设置成本；图片保留安全骨架，改文案为“README 与记录图片”；标签颜色按使用决定 | **保留手动（已拍板）；图片等另评** |
| 关窗直接 `child.kill()` sidecar | 任务中断、WAL 残留、正在跑的 git 子进程可能遗留 | 关闭前有任务先一次确认；确认后取消任务、优雅停服/DB 收尾、再关窗；无任务直接优雅关闭 | **改（P1；已拍板）** |
| 无备份/导出/归档/迁移；`update_checks` 只写不读；主题占位/开发路由 | 记录丢失风险；无谓写放大；可见的未完成态；违反“写清楚不做什么” | 导出/导入 + 归档/撤销 + WAL 备份 + schema 指纹 + 优雅停服；删 `update_checks` 或做成“检查历史”；清理占位/死路由 | **改（P1，数据项优先）** |
| “先把整个仓库都更新到最新”作为主叙事 | 与 Gita/gitup 同质化；Fork 等已覆盖单仓深度；违背自身“不是 Git 客户端”的边界 | 聚焦“收藏仓库 + 风险判决 + 本地记录 + 安全快进”；与 Gita/CLI 形成互补而非竞争；开放 API 供 CLI 集成 | **定位（战略）** |

---

## 7. 更高效的目标流程（业务视角）

**首次上手（30–200 仓库）**
1. 扫描目录（可控制深度/排除/增量；记住常用根）→ 用户**手动**选择分类/标签（可在导入页批量选；不做目录/扫描根自动分类）。
2. 勾选“添加并检查这 N 个” → 后台任务显示进度 → 完成后直接看到“可更新 / 已同步 / 需处理”。
3. 分类/标签在导入页或清单里批量设置；不再逐个开弹窗。

**日常分诊**
1. 打开窗口/聚焦时，如果数据过期就触发一轮检查（或显示正在检查）；自动检查结果推送到界面，不再需要手动点“刷新”。默认检查所有有 remote 的仓库（含自己写的）；每仓可暂停/归档。
2. 顶部/侧栏常驻“上次自动检查 / 下次 / 最近失败 / 后台暂停”；筛选面板“可更新 N”可信，且点击即筛。
3. 表头“全选当前可更新”+“更新全部可更新（N）”；选中集显示是否包含筛选外条目。
4. 一键更新 → 阈值确认（按数量或风险项）→ 任务中心：逐仓进度、取消、失败重试、四类结果（已更新 / 已是最新 / 已跳过 / 失败 + 原因）。更新完自动清掉成功项，保留失败/跳过。

**详情 / 单仓**
1. 状态卡只展示一个来源的结论（或明确区分“上次检查”与“本地实时”），并展示最近一次尝试与原因。
2. “要拉进来什么”：默认 4 条摘要 + 查看全部/前 50 条；上游最后提交时间；本地领先单独表达。
3. 远程地址（含 SSH）可见、可复制；“在文件管理器中打开”之外可加“在终端中打开 / 在编辑器中打开”（Tauri opener，不违背不是 Git 客户端）。
4. blocked/decide 给出可复制的下一步命令或打开终端的出口，而不是死胡同。`rewritten/unrelated` 额外给出“我已确认，继续”；确认前不提供“更新”。

**设置 / 数据**
1. 自动检查：默认范围=所有有 remote 的仓库；总开关、间隔、每仓暂停/归档、失败退避；显示上次/下次/失败数。删除“自己的项目也参与检查”（`includeOwn`）。
2. 认证：允许系统凭据管理器（默认）；需要时可选“仅 SSH / 仅公共”；错误能指导下一步。
3. 数据：永远在 exe 旁、便携优先；导出/导入（JSON + Markdown）、归档/撤销、备份（带 WAL）说明。
4. 关闭窗口：有运行中任务时一次确认；确认后取消任务、优雅关闭服务与窗口；无任务直接优雅关闭。
5. 命令日志：按轮次/任务分组，只看联网/写操作，保留失败原因；不再是“被 status 刷屏的最近 50 条”。

---

## 8. 建议路线图与验收

> 顺序按“业务收益 / 风险”排，而不是按代码洁癖。每一批都能独立提交、独立验证。

| 批次 | 内容 | 验收 |
|---|---|---|
| **第 0 批：把“真话”修对**（先做） | ① 结果分类：`updated / up_to_date / skipped / failed` 在行内、工具栏、详情、批量报告一致；② 修 `explainBlocked` 对“落后 + 断网”的误判；③ 脏工作区不再给“可更新”或明确标“会被跳过”；④ auto-fetch 结果推送到界面（轮询/SSE + 聚焦 + 设置里 runNow 失效清单）；⑤ 修认证 helper 与错误文案；⑥ 文档/README 对账（含 Google Fonts、安装路径、个人工具口径） | 跳过/失败不再显示“已更新”；断网被记为失败；不点按钮 auto-fetch 后 ≤60 秒界面更新；私有 HTTPS + 系统 helper 可用；README 不再说“绝不动工作区/三平台包” |
| **第 1 批：把安全判决做可信**（1–2 周） | 基线按 `{remote, upstreamRef, sha}` 重做；按 `@{u}` 的 remote 抓取；`rewritten/unrelated` 事件持久化，仅“我已确认，继续”可解除；check/inspect/pull 共用；补 fork、切分支、换 remote、连续两轮、告警跨轮、确认前后闸门测试 | fork 上游 force push 被 `pull` 拒绝；切分支不误报；告警不会在下一轮或切分支后自动消失；确认前更新闸一直关闭，确认后才放行；只有非 origin remote 的仓库可检查/更新 |
| **第 2 批：把 30–200 仓库的日常闭环做顺**（1–2 周） | 表头全选可更新 + “更新全部可更新”；选择集清理/隐藏提示；任务中心（进度/取消/重试/结果）；顶部“检查更新”改任务式；关窗有任务先确认、取消后优雅关闭；导入后自动检查；导入/批量分类、标签（手动，不按目录猜）；默认检查所有有 remote 的仓库 + 每仓暂停/归档（移除 `isOwn`/`includeOwn` 跳过语义）；SSH remote 展示；详情完整提交列表入口 | 100 个可更新仓库无需逐行点；批量结果四类可见；导入后直接有结论；分类/标签可批量手动设置；关窗确认后任务被取消且服务/DB 干净退出；SSH 仓库可确认来源 |
| **第 3 批：数据与交付（个人工具）** | 导出/导入（JSON/Markdown）、归档/撤销、WAL 安全备份、schema 指纹与改动前自动备份；**便携版作为当前交付**（`desktop:portable` 装配 `dist/git-nest-portable`；与未来安装版共用运行时布局）；保留 `desktop:build` 与 Tauri bundle 入口但暂不启用安装器；修 `lib.rs`/文档的错误安装路径；单实例；清理无消费者项（`update_checks` 等；图片代理/类型图标另行评估） | 记录可备份恢复；便携版双击可用、数据在 exe 旁；告警/任务取消后数据完整；未来安装版可直接复用同一运行时布局与构建入口 |

**已拍板个人工具**：不做“分发前门槛”（跨平台 sidecar、签名、自动更新、CI 等）；当前发布只支持便携版，安装版结构与入口预留、暂不启用；若未来改为可分发产品，再单列阶段。分类/标签/图标不因本次零采用裁剪；自动分类被否决。

**如果只做三件：** ① 基线/上游安全判决（含 fork、告警持久化与“我已确认，继续”）；② 结果分类 + 自动刷新 + 关窗任务确认/取消（不再假“已更新”，屏幕能看见自动检查，关闭不丢任务）；③ 批量“全选可更新 + 任务中心 + 导入后自动检查”。如果只能做一件：先做 ①，因为“别拉被改写历史”是这个产品最不可替代的承诺。

### P0 第 0 批落地（2026-12-16 后续）

> **范围**：§8 的「第 0 批：把真话修对」六项已落地并验证；第 1 批（安全判决）见下一节。下面是实际实现，别把规划表里的未来时当现状。

1. **结果分类与断网归因（§3.2）**
   - `pullRepo` 失败先做真实归因：网络 / 认证 / 超时 / 锁 / 路径等一律 `failed`；只有归因不出的 `unknown` 才交给 `explainBlocked`；删掉了 `behind > 0 && ahead = 0` 就报「本地有提交会挡路」的假分支。回归用例：本地已 fetch 落后 1、随后远端不可达 → `failed / network`，不再被包装成 `skipped / diverged`。
   - 服务端汇总：`runCheck` 的 `failed` 计入正常返回但带 `report.error` 的项，`skipped` 不再重复收错误项；`runApply` 对四种 outcome 显式分桶。
   - 前端新增 `lib/updateState.ts` 纯映射，`stateOf` 只描述 apply 任务；行内按钮/详情按钮按 phase 显示 已更新 / 已是最新 / 已跳过 / 更新失败；跳过与失败的原因在**可见行**（行内 `row-detail`、详情 `update-result`）与 `title` 里都有；检查任务不再污染更新按钮；详情显示最近一次检查失败归因（不刷新 `latestCheck` 时间）。
2. **脏工作区门禁（§3.2）**
   - 新增 `GET /api/status/worktree?ids=…`：只给列表里 `attention=ready` 的行补工作区判断（每仓库 1 条 `git status --porcelain`，不改变 `/status` 的 lean 契约）。
   - 列表行与详情卡在「远端可快进 + 工作区有改动」时显示「有改动，会跳过 / 更新会跳过」，收起更新按钮与勾选入口，不再显示「可更新」；读不出工作区（未知）时不硬拦，真正的安全闸仍在 `pull` 的 preflight。
3. **自动检查结果到达界面（§3.3）**
   - 服务端新增 `GET /api/auto-fetch` → `{ last, running, nextAt }`；前端每 12 秒轮询、窗口聚焦重取，**仅当 `last.at` 变成新的非空值且非首次观测时**失效清单/详情/状态三族（不碰设置/标签/README）。
   - 工具条常驻：正在检查 / 上次自动检查 + 失败数 / 等待首轮；`title` 给上次计数与下次时间（HH:mm）。设置页「现在跑一轮」与工具条刷新共用 `useRunAutoFetch`，成功后清单、详情、状态、自动状态与命令日志一起失效。
   - 批量更新汇总补齐 `upToDate` 与 `skipped`，四类结局分别可见。
4. **私有 HTTPS 凭据（§3.4）**
   - `runner.ts` 移除根因 `-c credential.helper=`；保留 `credential.interactive=false`、`core.askPass=`、`GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=echo`，新增 `GCM_INTERACTIVE=never`；系统/用户 helper（GCM、`gh auth setup-git`）重新可用，且 401 无凭据时快速失败（本机 GCM 2.7.3 实测约 4.4s，不弹窗、不挂起）。
   - 新增回归：本地假 helper 被调用、假远程收到 Basic 凭据（旧实现必失败）；错误文案改为说明「使用已配置的 Git 凭据助手（GCM / `gh auth login` + `gh auth setup-git`）或 SSH，不弹交互输入」。
5. **文档对账（§8⑥）**
   - README / `软件定位.md` 不再宣称“联网只发生在 fetch”：明确写出启动时加载 Google Fonts 字体这一例外与系统字体回退，并保留删除方式；安装路径、便携版当前发布形态、个人工具口径与前一轮对账保持一致。
   - README / `DESIGN.md` 更新工具条、自动检查状态、结果分类、脏工作区门禁；`src-tauri/README` 把安装表标注为未来安装版、当前只交付便携版。
6. **验证**
   - `pnpm typecheck`：三个包通过。
   - `pnpm test`：**94 个文件 / 960 条用例全部通过**（含新增的 pull/updates/updateState/ProjectRow/StatusCard/autoFetch/worktree/credentials 用例）；`pnpm check:encoding`、相对链接、`git diff --check` 通过。
   - 边界：本轮为逻辑/组件/接口测试，未重新做 GUI 点击式走查；`data/` 未手动修改；更新失败与检查失败仍共用 `repo_state.attempt_*`（详见下方遗留），分类来源字段留待后续。

### P0 第 1 批落地：安全判决做可信（2026-12-17）

> **范围**：§8 的「第 1 批：把安全判决做可信」已落地并验证——fork/非 origin 上游、基线作用域、`rewritten/unrelated` 告警持久化与「我已确认，继续」、check/inspect/pull 共用解析器、切分支/换 remote 不误报。仍是个人工具，不引入多用户/远端审计。

1. **按 `@{u}` 的真实 remote 抓取（不过 `origin` 特例）**
   - 仓库元信息新增 `upstreamRemote / upstreamBranch / upstreamRef / upstreamSha`（isomorphic-git 读 config + ref，0 进程）。`upstreamRef` 记远程分支身份 `refs/heads/<branch>`；`remote = '.'` 表示本地上游分支。
   - `fetchWithFallback` / `fetchRemote` 支持 `remote` 与按它生成的 refspec（`+refs/heads/*:refs/remotes/<remote>/*`）；`readRemoteUrl` 支持按 remote 读地址。`analyzeUpdates` 抓当前分支跟踪的 remote（fork 的 `upstream` 或任意命名），不再固定抓 origin；`remote = '.'` 时不联网、不判改写。
   - `analyzeUpdates` / `detectRewrittenHistory` 统一走 `readRepoFacts` 取上游；只有非 origin 上游、没有 origin 的仓库照常可检查/可更新。
2. **基线带作用域，三处共用一份解析（`core/git/upstream.ts` 的 `resolveBaseline`）**
   - 新表 `upstream_baselines` 存 `{project_id, remote, upstream_ref, sha}`（旧 `repo_state.upstream_sha` 仅留作 legacy，新路径不读）。旧库升级后首轮检查建立作用域基线，不强行迁移旧裸 SHA（避免拿旧分支/旧 remote 的 SHA 制造假警报）。
   - 选基线优先级：**确认覆盖**（确认动作）→ **待确认告警的旧基线**（作用域匹配时）→ **fetch 前本机 `@{u}` 的旧值** → **同作用域数据库基线** → legacy 兜底。check / inspect / pull 共用这个函数；inspect 只读即时状态时 `preferLocal:false`，只看告警/数据库里真正不同的旧基线，所以告警期间不检查也能显示 rewritten。
   - 结果：切分支不再把 main 的基线拿去问 feature（不误报）；换 remote 后旧作用域基线不参与；`origin` 是 fork、`main` 跟 `upstream/main` 时抓对上游；fork 上游 force push 会被 `pull` 的基线闸拒绝。
3. **改写告警独立持久化，只有「我已确认，继续」能解除**
   - 新表 `rewrite_alerts` 存 `{project_id, remote, upstream_ref, baseline_sha, observed_sha, verdict, detected_at, acknowledged_at, acknowledged_sha}`；一个项目一条当前事件（重复改写时更新 observed/verdict，保留首次 detectedAt；新事件把旧的已确认行重新置为 pending）。
   - `writeRepoState` 的新语义：`rewritten/unrelated` → 落/更新待确认告警、**不推进基线**；其它合格结果在告警待确认期间保留告警、不推进基线（切分支/换 remote 也不清）；确认动作（`acknowledgeAlert`）成功才推进基线、标记已确认；`clearRepoState`（项目改路径）才连带清掉基线与告警。
   - `attention` SQL join 待确认告警：有告警必为 `blocked`；服务端 `runApply` 先查待确认告警，确认前直接跳过、连 pull 都不发；`pull` 在检查之后、点更新之前发现改写时返回 `rewrite` 种子，`runApply` 立即落告警（闸不会在下一次点击时悄悄松开）。
   - 确认接口 `POST /api/projects/:id/confirm-rewrite`：用告警观察到的上游作新基线重新检查当前分支；不再 blocked 才清告警、推进基线；上游又改写/无上游/网络失败则 `acknowledged=false`、告警保留，界面显示原因。
   - `unrelated` 的确认：告警解除、基线推进，但两边仍无共同祖先、无法 ff-only，所以 `repo_state` 仍是 `unrelated`（更新仍不可用、文案不承诺恢复）；同一状态继续随上游前进时不再反复弹告警，只有再次被替换/改写才重新待确认。
4. **界面**
   - 列表：待确认告警行药丸显示「待确认改写」（红，不随检查时间降级），更新/勾选不出现；点击进详情确认。
   - 详情状态卡：顶栏改「待确认：上游历史被改写 / 上游仓库被替换」，隐藏更新按钮；卡内显示旧基线、当前上游、跟踪的 remote/分支、检测时间、为什么暂停、确认后果与唯一按钮「我已确认，继续」（点击即确认，不再叠第二层弹窗）；失败原因可见；`unrelated` 明确写「仍无法 fast-forward，更新不会执行」。
   - 确认中禁用按钮并显示「正在确认…」；`acknowledged=false`/HTTP 失败都以 ErrorNote 说明，不假装成功；成功/失败都失效清单/详情/状态三族。
5. **验证**
   - 新增 core 基线/上游测试 12 条（fork 上游前进与 force push、告警旧基线让下一轮仍 rewritten、pull 拒绝并返回种子、inspect 告警期显示 rewritten、仅 upstream 无 origin 可检查可更新、切分支/换 remote 不误报、本地上游不判改写、`resolveBaseline` 优先级与作用域）。
   - 新增 server 集成测试 4 条（fork 告警跨 check/auto-fetch 保留 + 确认前 apply 被拒 + 确认后更新 + 再次改写重新确认；切分支告警保留且新分支不误报；检查后、点更新前改写由 pull 落告警；`unrelated` 确认后不重复弹）。
   - 新增/扩展 web 告警测试（药丸、详情卡两种判决与确认按钮、无更新/勾选、确认中禁用、POST 成功/失败/`acknowledged=false`、`unrelated` 文案不承诺恢复）。
   - `pnpm typecheck` 三包通过；`pnpm test` **96 文件 / 1002 用例全绿**；`pnpm check:encoding`、相对链接、`git diff --check` 通过。
   - 边界：确认动作需要一次联网检查（拿到当时上游并重算）；离线时确认会失败、告警保留，可重试。`unrelated` 确认后仍不能自动更新（这是 git 语义，不是遗漏）。旧库没有 `rewrite_alerts` 历史，升级后从下一次改写开始记录。

### 第 2 批落地：30–200 仓库的日常闭环（2026-12-18）

> **范围**：§8「第 2 批」全部条目与已拍板的 §10 第 5、6 条落地：批量选择/一键更新、任务中心、顶部检查任务化、关窗确认与优雅关闭、默认检查所有有 remote 的仓库 + 每仓暂停/归档、导入/批量分类标签与导入后自动检查、SSH remote 展示、完整提交列表。仍是个人本机工具；不做多用户/后台常驻/远程访问。

1. **批量选择与一键更新**
   - 表头新增三态「全选当前可更新的仓库」（全选 / 部分 / 未选；只增删当前筛选里 `attention=ready`、工作区不脏、无待确认改写、未归档的行，保留其它已选）。
   - 工具条「更新全部可更新（N）」一键对当前筛选里的全部可更新项发起 apply；有勾选时同时给「更新选中的 X 个」。目标超过 `confirmThreshold`（默认 20）先确认一次，确认后执行的是**弹出来那一刻记下的 ids**。
   - 选择集跨筛选保留，工具条显示「其中 M 个在当前筛选外」并可「清掉筛选外」；移出清单后回收该 id；apply 结束后成功项（`updated` / `already_up_to_date`）自动移出，`skipped` / `failed` 保留，可直接再点更新重试。批量汇总保留四类 + 新增「已取消」。
   - 顶部原「刷新」（阻塞跑 auto-fetch）替换为「**检查更新**」：创建检查任务（有进度、可取消、逐仓结果进任务中心），失败原因在按钮旁可见；auto-fetch 状态仍照旧显示。新增「任务」入口。
2. **任务中心（进度 / 取消 / 重试 / 结果）**
   - 服务端：`GET /api/tasks`（运行中 + TTL 内最近 20 条，新→旧）、`POST /api/tasks/:id/cancel`；`Task.status` 新增 `cancelled`，未开始的项为 `cancelled`。取消语义：**排队的立即作废；正在跑的那一项跑完**（不半路掐写工作区/refs 的 git 进程），任务收尾为 `cancelled`、`summary.cancelled` 计数、SSE `finished` 带 `cancelled:true`；重复取消幂等。
   - `runCheck` 改为有界 worker 池（并发 = 设置里的 concurrency）；`runApply` 串行、每项前检查取消；auto-fetch 也改为有界池并支持取消排队项；scan / confirm-rewrite 执行期间登记为活动，供关窗判断与等待。
   - 前端任务中心：运行中显示进度、逐项状态与取消（取消中禁用并显示「正在取消…」）；结束后列逐项结果（检查七桶 / 更新四类 + 取消、原因可见）；「重试未成功 (N)」只带上未成功的 ids（apply：失败/跳过/已取消/未跑；check：失败/取消/带 error）；只在任务从运行中变为结束（或运行中任务消失/首次见到已结束任务）时失效清单/详情/状态，不每次轮询都刷。
3. **关窗确认与优雅关闭（已拍板 §10 第 6 条）**
   - 新增统一活动视图 `GET /api/activity`（运行中的 check/apply 任务、auto-fetch、scan、confirm-rewrite）；`POST /api/shutdown {cancelTasks}` 先立即回 202，再异步执行关停：停定时器 → 取消任务/自动检查 → 等活动归零（上限 8s）→ **先 `db.close()` 再 `app.close()`** → `process.exit(0)`；`POST /api/shutdown`、SIGINT、SIGTERM 共用同一个幂等关停编排（`lib/lifecycle.ts`）。
   - 自绘标题栏关闭按钮与原生关窗（Alt+F4 / 任务栏 / 系统菜单）走同一条守卫（`lib/appClose.ts` + `components/CloseGuard.tsx`；平台差异只在 `lib/platform.ts`）：读 `/api/activity`；无活动任务 → 不弹窗，直接 `shutdown {cancelTasks:false}` → 等健康检查停 → 关窗；有活动任务 → 只弹一次 ConfirmDialog（数量 + 活动名 + 后果），取消不关、任务继续，确认 → `shutdown {cancelTasks:true}` → 等停（上限约 10s）→ 关窗。守卫/请求/健康检查任何失败都放行关窗（Rust 的 `ExitRequested` 仍兜底终止），不把用户困在窗口里；重复关窗不叠弹窗。
   - capability 补 `core:event:default` 与 **`core:window:allow-destroy`**（Tauri v2 的 `onCloseRequested` 被拦截后，放行要靠 JS `destroy()`；缺后者会「确认了却关不掉窗口」）。
   - 真机便携版验证（见第 7 条）覆盖：无任务原生关窗优雅退出；有任务原生关窗弹一次确认、点取消窗口/任务都还在、再关确认后取消任务 → 8s 内活动未归零（挂起的 fetch 无法中断）→ 超时后仍以 exit 0 退出、DB 无 `-wal`/`-shm` 残留、无 sidecar 残留。
4. **检查范围与每仓控制（已拍板 §10 第 5 条）**
   - **删除 `includeOwn`**：设置接口/界面不再有「自己的项目也参与检查」；`isOwn` 保留为展示与筛选标签，不再决定检查范围。默认检查所有有 remote 的仓库（自己的也查）。
   - 新表 `project_flags`（migration `009`，一对一追加；不改旧表，已有数据不重建）：`paused`（暂停自动检查）与 `archived`（归档）。**暂停**：仍在清单、仍可手动勾选/更新、显式点名照查，只被 auto-fetch 与默认批量检查跳过；**归档**：默认从主列表隐藏（过滤面板「显示归档」可看），不参与自动检查、批量检查、批量更新（显式点名也不执行，直接打接口会说明原因），记录/标签/分类保留，可恢复。
   - 行内/详情以「已暂停 / 已归档」徽标标出；暂停/归档在「编辑资料」里可改，也可在「批量设置…」里批量改。默认列表查询隐藏归档（`includeArchived=1` 才带出）。
   - auto-fetch 候选改为「未暂停、未归档的项目」，**不再用库里的 `remote_url` 当闸**：候选是否查由各仓库实际的 git config 决定（导入时 remote_url 为空、后来 `git remote add` 的仓库也能被自动检查）；`summary` 的 checked/skipped/failed 按「有远程结论 / 没有 remote 或上游 / 出错」如实计数。
5. **导入与批量分类/标签（只手动，不按目录猜）**
   - 扫描结果页勾选后可显式选「导入时的分类」与「导入时的标签」；导入成功立刻对新建的仓库发起一次检查并打开任务中心（不自动更新），失败原因可见。
   - 新增 `POST /api/projects/batch`：`{ids, category?, tagNames?, paused?, archived?}` 一个事务里改完；标签是**整体替换**（与 `PUT /projects/:id/tags` 同义）；分类校验存在性；不存在的 id 在 `missing` 里如实返回。清单勾选后「批量设置…」弹窗默认全部「不修改」，只提交用户显式动过的字段。
   - `/projects/import` 接受 `category` 与 `tagNames`；非法分类在写库前拒绝。扫描导入不再固定写空分类。
6. **SSH 来源与提交列表**
   - `RemoteRow`：https 仍是外链；SSH（`git@host:repo` / `ssh://`）、本地路径等显示为**只读等宽文本 + 复制**，绝不冒充可点链接；SSH 标「远程（SSH）」。
   - 详情新增「提交」页：当前分支最近 200 个提交（短号、主题、refs、作者、时间），**切到该页才请求** `/projects/:id/log`；空历史与读失败分开说。
7. **验证**
   - 新增服务端 `task-center.test.ts`（28 条：任务列表/取消 check/取消 apply/SSE cancelled/activity/auto-fetch 取消与重置/scan/confirm 活动/shutdown/lifecycle 顺序/幂等/超时/closeDb 异常等）、`scope-batch.test.ts`（5 条：isOwn 不再跳过、暂停/归档范围、auto-fetch 实际 remote 候选与计数、batch 分类/标签/暂停/归档/恢复/missing/非法值、import 分类+标签）；更新 updates/updates-batch-all 对旧 isOwn 跳过的断言。
   - 新增/扩展 web 测试：`ProjectsPage.selection`（16）、`TaskCenter`（17）、`ListToolbar`（18）、`FilterPanel`（10）、`CloseGuard`（12）、`appClose`（14）、`platform`（24）、`RemoteRow`（6）、`CommitList`（3）、`BatchEditDialog`（4）、`ScanResults`（3）、ProjectRow（+2）、ProjectFormDialog（+2）、updateState（22）等。
   - `pnpm typecheck` 三包通过；`pnpm test` **108 文件 / 1140 用例全绿**（`status-worktree` 在整机满载时曾超默认 5s，已把该重 git 用例超时放宽到 20s）；`pnpm check:encoding`、相对链接、`git diff --check` 通过。
   - 便携版重建（`pnpm desktop:portable`，约 99.4 MB）后做了真实窗口 E2E（WebView2 远程调试 + `CloseMainWindow` 模拟原生关窗）：无任务 → 不弹窗，`POST /api/shutdown {cancelTasks:false}` → sidecar 退出 code=0 → 窗口关闭；有挂起中的检查任务 → 原生关窗弹一次确认，点「取消」窗口与任务都还在，再关窗点「仍要关闭」→ `shutdown {cancelTasks:true}` → 8s 超时日志 → sidecar 退出 code=0 → 窗口关闭，无 `git-nest`/`git-nest-server` 残留，数据目录只有 `git-nest.db`（无 WAL/SHM）。
8. **边界与已知限制**
   - 取消是协作式的：排队项立即作废；正在运行的 git 子进程不中断（避免半完成写入）。scan / confirm-rewrite 也无法中途打断，关停最多等 8s 后超时继续；超时由壳兜底终止，可能留下极短命中的子进程。需要立即关窗时，最多等约 10s。
   - 关停 drain 期间不额外拒绝其它本地客户端新发起的任务（单用户本机工具；关窗流程自己不会再发）。
   - 选择集自动清理只跟随清单页自己的 apply 进度流；从任务中心「重试未成功」或详情页发起的更新不会回收清单页的选择集（清单与行结果会刷新）。全部成功时选择集清空、工具条汇总随之消失，逐行结果与任务中心仍保留。
   - 归档/暂停是每仓标志；归档项目仍可从详情链接/深链打开与确认改写告警，只是不参与批量。
   - 旧库升级：migration `009` 只追加 `project_flags` 表，旧项目默认未暂停、未归档；旧设置里的 `includeOwn` 键被忽略（不再读取/写入）；`isOwn` 数据保留。

### 第 3 批落地：数据安全与交付（2026-12-18）

> **范围**：§8「第 3 批」除 **WAL 安全备份** 与 **改动前自动备份**（初次实施时用户要求先不做）之外的全部条目：导出/导入（JSON/Markdown）、回收站/撤销、schema 指纹、单实例、修 `lib.rs`/文档的错误安装路径、清理无消费者项（`update_checks`、主题占位、`/preview`）。便携版仍是当前交付，`desktop:build`/bundle 入口保留不启用。**这两项随后按用户要求以「轻量版」补齐，见本节末尾「轻量版数据库备份」**。

1. **移出清单 = 移到回收站（可撤销、可恢复、可彻底删除）**
   - 新表 `project_trash`（migration `010_data_safety`）：快照项目行、`project_flags`、标签（含颜色）、`repo_state`、`upstream_baselines`、`rewrite_alerts` 原始行。删除 = 写快照后删项目（关联表级联清理）；磁盘仓库/git 历史始终不动。
   - API：`DELETE /api/projects/:id` → `{removed, trashId}`；`GET /api/trash`；`POST /api/trash/:id/restore` → `{project}`（路径已在清单里 409）；`DELETE /api/trash/:id`。恢复沿用空闲原 id 或分配新 id；标签缺失按快照颜色补建；**待确认改写告警恢复后仍 pending，`/updates/apply` 闸继续拦住**（测试断言命中「待确认的改写告警」）；已确认告警保持 acknowledged。
   - UI：移出后清单页亮出撤销条（`撤销` / `打开回收站` / 关闭；撤销失败可见），一次只保留最近一次移出；设置 → 数据里可打开回收站弹窗（列表、记录预览、恢复、彻底删除二次确认、空/错/加载态）；扫描弹窗与清单页移除文案统一为「移到回收站」，成功提示不再被重扫擦掉。
2. **导出 / 导入（JSON + Markdown）**
   - `POST /api/data/export {format}` 写到数据目录 `exports/`（`config.exportsDir`，可用 `GIT_NEST_EXPORTS_DIR` 覆盖；`buildApp({exportsDir})` 可注入），文件名 `git-nest-export-YYYYMMDD-HHmmss`，`wx` 不覆盖、同秒加序号、自动建目录；返回 `{format,path,dir,bytes,projects,categories,tags,exportedAt,schemaFingerprint}`（三个计数是数量）。
   - JSON 顶层 `{format:'git-nest-export', version:1, exportedAt, schemaFingerprint, categories(仅自定义), tags, projects(按 id)}`；项目含全部用户字段 + 标签（含颜色），**不含** `repo_state`/基线/告警/回收站等派生状态。Markdown 供阅读/归档：开头写明「JSON 才是恢复用格式」，列分类/标签与每个项目的记录正文。
   - `POST /api/data/import {data}`（10MB bodyLimit、zod 校验、项目上限 2000）：**只合并不覆盖、不删除**；路径按 `toAbsolutePath`+lower 归一，已有则跳过并记 `{path, reason:'已经在清单里（保留现有记录）'}`；批内重复同样跳过；**不要求目录存在**（换机器先恢复记录）；整批一个事务，失败整批回滚；幂等（同份文件再导入 → 全跳过）。
   - 分类映射：同 key（含内置）→ 映射；同归一 label → 映射已有；否则 `createCategory`；非法/保留名 → 空串。标签：非法名字跳过、已有保留原色、缺失按快照色创建。响应 `{projectsCreated, projectsSkipped, categoriesCreated, tagsCreated, skipped, categoriesMapped, schemaFingerprint}`。
   - 设置 → 「数据」组：导出 JSON / 导出 Markdown（结果路径可选中 + 打开所在目录）、导入 JSON（`file:` 读入、解析错误不发请求、摘要显示新增/跳过/新建与 skipped 原因、成功后失效清单/详情/状态/标签/分类/设置/README）、回收站入口、结构指纹（前 12 位 + 完整值 title + 迁移数；读不到/不一致如实标出）。
3. **schema 指纹与启动校验**
   - `db/schema.ts`：迁移 checksum = `sha256(id+'\n'+sql)`；总指纹 = `sha256(JSON.stringify([{id,checksum}]))`；`schema_meta` 记录 `migration_checksums` 与 `schema_fingerprint`。
   - 启动**先验后迁**：已应用 id 不在当前迁移（旧程序打开新库）或已应用迁移 checksum 与当前 SQL 不一致 → `SchemaCompatibilityError`，`index.ts` 打「启动失败：…」并 exit 1（不甩堆栈、不按错结构继续）。旧库首次升级没有基线 → 以当前代码建基线，不误拦；只有待应用的新迁移 → 正常升级。`GET /api/schema` 返回 `{ok, fingerprint, migrations, applied, storedFingerprint}`；导出 JSON 带同一指纹。
   - 用真实本地旧库的临时副本验证：升级到 10 条迁移、5 个项目保留、`project_trash` 建好、`update_checks` 删除、`ok=true`；源库未动。
4. **单实例与安装路径文案**
   - `tauri-plugin-single-instance`（2.5.5；Cargo.lock 仅新增该包依赖，无其它升降级）作为 Builder 第一个插件；第二实例回调把已有主窗口 `unminimize → show → set_focus`，失败只记日志；第二进程不建窗、不拉 sidecar、约百毫秒退出。
   - 实测：第一实例最小化后启动第二实例 → 第二实例 137ms 内 exit 0；只剩一组 `git-nest` + `git-nest-server`（PID 未变）、`/api/health` 正常、主窗口 `IsIconic=false` 且成为前台窗口；无第二个 sidecar/窗口。
   - `lib.rs` 数据根失败提示改为事实：便携版放可写位置；未来 NSIS 默认 `%LOCALAPPDATA%\git-nest\`（可写、不弹 UAC）；MSI 当前不交付、若启用需自行确认可写；删掉旧 `%LOCALAPPDATA%\Programs` 错误说法，并加测试断言。单实例锁按应用 `identifier`：便携版 / `desktop:dev` / 未来安装版共用同一把锁（README 已注明）。
5. **清理无消费者项**
   - `update_checks` 彻底移除：migration `001` 不再建该表，`010` 对旧库 `DROP TABLE IF EXISTS update_checks`；删除 `repos/updates.ts`；`sync`/`auto-fetch`/`updates` 的 record/prune 调用全清；测试改为断言 `repo_state`；`repos/updates.ts` 的只写流水不再增长。（`rg update_checks apps packages` 只剩迁移 010 与测试里「模拟旧表/断言已删」的引用。）
   - 删 Sider 禁用的主题占位按钮与 `.sider-item:disabled` 样式；删 `/preview` 开发路由与 `PreviewPage.tsx`（访问 `/preview` 走兜底页）。图片代理与类型图标按计划保留、另行评估。
   - 修正 `.gitignore`：`data/` → `/data/`。原来无前导斜杠会把任意层级的 `data` 目录都忽略——新加的 `apps/web/src/features/data/` 会悄悄进不了版本库（本轮实际踩到并修掉）。
6. **文档**
   - README 增补回收站/撤销、导出 JSON/Markdown 与导入、schema 指纹、单实例（当时说明 WAL 安全备份 / 改动前自动备份尚未做；随后补齐，见下）。
   - DESIGN §13.5 改写为当前实现（回收站、导入导出、指纹、单实例与未做项）；`src-tauri/README`/`SIDECAR` 补单实例与安装路径事实。
7. **验证**
   - 新增服务端 `schema.test.ts`（15）、`trash.test.ts`（8）、`data-export-import.test.ts`（11）；更新 `api`/`updates`/`update-checks-history` 等。
   - 新增/扩展 web：`DataSection`（10）、`TrashDialog`（11）、`RemoveDialog`（3）、`ScanSection`（1），扩展 `ProjectsPage.selection`（19）、`SettingsDialog`（13）、`Sider`（5）、`App`（6）、`ui`（2）。
   - `pnpm typecheck` 三包通过；`pnpm test` **115 文件 / 1205 用例全绿**；`pnpm check:encoding`、相对链接、`git diff --check` 通过。
   - `cargo check` / `cargo test`（11 passed）。便携版重建（99.5 MB）后做真实服务端 E2E（脚本调用真实 36379 API + 真实便携 exe）：新增 2 个项目（1 个带自定义分类/2 个标签/暂停/Markdown 记录/远程落后；1 个暂停+归档）→ `/api/schema` ok（10 条迁移，指纹 28f1f71d55bf…，与导出 JSON 一致）→ 导出 JSON/Markdown（写到 `git-nest-data/exports/`，JSON 含记录/标签/分类/暂停归档、无派生状态；Markdown 含「JSON 才是恢复用格式」与记录正文；同秒二次导出生成 `-2` 不覆盖）→ `DELETE` 移入回收站（详情 404、快照记录/标签/分类齐全）→ 恢复（原 id、记录/标签/分类/暂停全部回来）→ 再删后导入 JSON（新建 1、跳过已存在 1、记录/标签/分类/暂停一致；再次导入 0 新建/2 跳过）→ 清空回收站 → 启动第二实例（137ms 退出、仍只有 1 app + 1 sidecar、健康检查正常、日志出现第二次启动请求/聚焦）→ 原生关窗（`shutdown`、sidecar exit 0、窗口退出、无残留、DB 只有 `git-nest.db`、exports 3 个文件）。
8. **边界与未做**
   - **WAL 安全备份 / 改动前自动备份在本批初版未做**（用户要求先排除；随后以轻量版补齐，见下）：初版仍靠「正常退出后整目录复制（含 WAL/SHM）」；导出 JSON 不含派生状态（换机器恢复后项目初始为未检查），回收站不随导出迁移。
   - 回收站不自动清理（留在 `git-nest-data` 里直到彻底删除）；恢复时若目录已不存在仍可恢复记录（详情会标「目录不在了」）；路径冲突 409。
   - 导入非法 tag 名/超长名按「跳过」处理（不整批 422）；颜色不合法、结构错、超限则 422。导入会为将被跳过的项目也补建其合法标签（只增不覆盖）。
   - 旧库升级走「无基线直接建基线」：如果未来出现「先写 checksums、又回头改旧迁移」的版本才可能被拦；当前发布序列无此情况。schema 指纹不替代备份。
   - 单实例未测多 Windows 用户会话隔离、dev 形态第二实例、数据根不可写时的第二实例行为；NSIS/MSI 未实测（当前不交付）。

#### 轻量版数据库备份（2026-12-19 补齐）

> **背景**：第 3 批初版按用户要求排除了「WAL 安全备份 / 改动前自动备份」。用户随后要求说明业务含义，并选择**轻量版**：运行中可手动做整库一致快照 + 三个高风险动作前自动备份 + 备份列表；**不做**定时备份、应用内一键恢复、每次写操作备份。

1. **备份机制（WAL 安全）**
   - 新 `lib/backups.ts`：`VACUUM INTO '<path>'` 产出 SQLite 一致性快照——包含 WAL 中已提交的数据、单文件自包含、不依赖 `-wal/-shm`；目标必须不存在（不覆盖），路径单引号转义，失败清理半成品并抛 `BackupError`。
   - 默认目录 `git-nest-data/backups/`（`GIT_NEST_BACKUPS_DIR` 可覆盖；测试可 `buildApp({backupsDir})` 注入；`:memory:` 默认禁用，不会把测试备份写进仓库）。文件名 `git-nest-<reason>-YYYYMMDD-HHmmss.db`，同秒 `-2/-3` 续编。
   - 四个原因与**按原因各自保留**：`manual` 手动 10 份、`pre-migration` 迁移前 5、`pre-import` 导入前 5、`pre-purge` 清空回收站前 3；不跨原因互相挤占；每次创建后自动裁剪。
2. **三个自动触发点（备份失败 = 取消该操作，不无备份硬做）**
   - **迁移前**（`openDatabase` → `migrate`）：仅「旧库有已应用迁移 + 有待应用迁移」时备份；全新库不备份。失败抛 `BackupError`，一条迁移都不跑；`index.ts` 打「启动失败：…」并 exit 1（与 schema 不兼容同待遇）。下一次启动仍可升级。
   - **导入 JSON 前**：`POST /data/import` 在 `importData` 前备份；失败 → 500 `{code:'backup_failed', message:'导入前自动备份失败，已取消导入：…'}`，一条不导。
   - **彻底删除回收站项目前**：`DELETE /trash/:id` 先确认条目存在，再备份；**同批合并**：若最新 `pre-purge` 备份的 `createdAt` 严格晚于该条 `deletedAt`，说明该备份已包含它，直接复用、不重复拍；新入回收站的条目会触发新备份。失败 → 500 `backup_failed` 且不删；不存在仍 404 且不备份。
3. **API 与 UI**
   - `GET /api/data/backups` → `{dir, items:[{name,path,size,reason,label,createdAt}], retention}`（新→旧）；`POST /api/data/backup` → `{backup}`；无可用目录 409 `backup_unavailable`；失败 500 `backup_failed`。
   - 设置 → 数据新增「数据库备份」通栏块（导出/导入之后、回收站之前）：说明整库快照内容（记录/分类/标签/检查结论/基线/改写告警/回收站）、运行中可安全备份、自动触发点、按原因保留、**恢复步骤（关闭应用 → 替换 `git-nest.db` 并删 `-wal/-shm` → 重开）**；提供「立即备份数据库」、备份列表（label/文件名/大小/相对时间/全路径 title）、打开备份目录、空/错/加载态与 `dir=null` 说明；不做应用内恢复按钮。回收站弹窗说明补「彻底删除前会自动做一次数据库备份」。导入成功/彻底删除后备份列表自动刷新。
4. **验证**
   - 新增 `apps/server/test/backups.test.ts` 31 条：WAL 在途备份可读且自包含；同秒命名/列表/单引号路径；四种原因保留与不跨原因挤占；旧库 001–009 升级先生成 `pre-migration` 备份再跑 010、备份失败不迁移且可重试；env/默认/禁用目录；导入前备份与失败取消；清空回收站前备份、复用、失败保留；API 形状与 409/500/403。
   - web 新增 `DataSection` 备份用例 10 条（空态/列表/手动成功与失败/读取失败重试/dir=null/恢复说明），并更新 SettingsDialog/TrashDialog 侧断言。
   - `pnpm typecheck` 三包通过；`pnpm test` **116 文件 / 1247 用例全绿**；`cargo test` 11 passed；`check:encoding`、相对链接、`git diff --check` 通过。
   - 便携版重建后真实 E2E：用真实本地旧库（001–009 + WAL）的临时副本启动便携版 → 自动生成 `pre-migration` 备份（9 条迁移、旧数据完整），随后升级到 010；新库上验证 手动备份 / 导入前自动备份 / 清空回收站前自动备份（及同批复用）；按恢复步骤用备份替换 DB 后重启，数据回到备份时刻。
5. **边界**
   - 不做定时/周期备份、不做应用内一键恢复、不做每次写操作备份；恢复是手工步骤（界面已写明）。
   - 备份文件含 `project_trash`、检查状态、基线与告警；导出 JSON 仍不含这些；两者互补。
   - `pre-purge` 同批合并依赖文件 mtime 与 `deletedAt` 比较：相等/不可解析时只会多拍（安全方向）；仅当同批多条都在最新备份之前入回收站时复用。
   - 备份创建后的裁剪失败被吞掉（新备份已安全落盘，旧文件留待下次裁剪）；备份目录无权限等读取错误由接口 500 暴露，UI 显示读失败 + 重试。

---

## 9. 值得保留的设计（不要回退）

1. **红线**：只 fetch `refs/remotes/*`、只 `--ff-only`、绝不自动更新、不 merge/rebase/push；参数数组防注入、无交互凭证、硬超时。这是定位的根基。
2. **“不知道”比“假绿”诚实**：失败不刷新新鲜度；没查过不说已是最新；12 小时陈旧降级；missing/error/not-a-repo 不冒充干净。
3. **判决落库 + 服务端闸 + 拉前基线复查 + 更新后再同步**：前端绕不过；这是核心差异点（修的是作用域与反馈，不是推翻它）。
4. **失败归因可操作**：timeout/network/auth/locked/路径过长；行内警示 + 原因；真实数据 17/441 次失败证明这是刚需。
5. **记录模型收敛为单一 Markdown 字段**，与真实用法（视频 → 仓库 + 来源链接 + 封面）吻合；记录/README 共用渲染器与 URL 白名单；搜索覆盖记录。
6. **安全默认与本地优先**：回环监听、Origin 写闸、CORS 白名单、CSP、外链确认后交系统浏览器、README/记录默认不加载远程图、图片白名单/重定向重验、路径不出本机。
7. **诚实交互**：空态区分“筛没了/本来就空”；扫描截断如实说；移出确认说明磁盘不动；筛选计数全量口径；需要确认单独成桶；排序三态复位；详情二轨不跳页并保留筛选/滚动。
8. **去弹窗、行内更新、共用 `useSync`**：减少打断和重复真相；保留，补结果分类与任务中心即可。
9. **工程纪律**：类型、zod、写闸、唯一路径归一化、SSE 心跳/重连、图片并发写竞争修复、Windows 路径/verbatim 坑修复、Tauri 边界与 CSP。这些是信任的基础。
10. **技术路线务实（个人工具）**：Tauri + Node sidecar 对单人维护、重 git/db 的项目是合理的；不为了“Tauri 小”去重写 Rust，也不为了“单运行时”直接换 Electron；不为分发投入跨平台/签名/更新器。
11. **手动分类/标签是用户显式资产**：即使当前零采用也保留；不按目录/扫描根猜分类。批量设置只是降低手工成本，不改变“用户说了算”。

---

## 10. 已拍板与仍开放（2026-12-16）

### 已拍板

1. **定位：个人工具。** 不做可分发产品的跨平台、签名、自动更新、CI、企业级迁移门槛；优先把手头的信任、闭环、数据安全做好。README 收窄为“Windows 已验证 + 桌面开发为主、浏览器仅辅助”。
2. **分类/标签：不做“按目录/扫描根自动分类”。** 目录名可以是任何东西，不能靠枚举或映射穷尽；分类与标签由用户显式选值。现有手动分类、标签、图标能力保留，不按零采用裁剪；要做的是批量设置与更顺手的入口。
3. **数据目录：永远在 exe 旁，便携优先。** 不迁 AppData；安装/便携文档必须与实际路径一致。**当前发布只正式支持便携版**；安装版（NSIS 等）保留运行时布局与构建入口、暂不启用（MSI 默认 Program Files 与 exe 旁数据冲突，未来启用前必须先定数据根方案）。
4. **改写历史告警：必须由用户点“我已确认，继续”才解除，告警不会自己消失。** auto-fetch、再次检查、切分支都不自动清除；确认前服务端更新闸保持关闭。确认后把基线推进到当时上游；再次改写需重新确认。
5. **默认检查所有有 remote 的仓库**（自己写的也照查；自己的项目同样可能有人协作/更新）；**每仓可暂停/归档**；`isOwn` / `includeOwn` 不再作为跳过依据（实现时建议删除；如保留“我自己的”只作展示标签）。候选从 git 实际 remote 派生，不用数据库 `remote_url` 当闸。
6. **关闭窗口：有任务时先提示，用户确认后取消任务，再关闭软件。** 一次确认，不逐任务询问；没有任务时直接优雅关闭；不再用 `child.kill()` 硬杀。覆盖检查/更新/扫描/自动 fetch 等运行中的长动作。
7. **发布：便携版先行，安装版预留。** 当前交付 `dist/git-nest-portable/`（`pnpm desktop:portable`）；便携版与未来安装版共用同一运行时布局与数据根入口，`desktop:build`/Tauri bundle 配置保留但不启用。不把“便携”硬编码成运行时唯一可能。
8. **开发：桌面为主。** `pnpm desktop:dev` 一条命令（Tauri 通过 `beforeDevCommand` 拉起 API+Vite，退出时收掉）；浏览器 `pnpm dev` 只作 API/界面调试，不再是主要开发方式。

### 仍开放

- **浏览器形态**：本轮未回答。个人工具前提下建议按“开发/无头模式”对待；README 已按事实收窄为需要 Node + pnpm 的开发方式，不承诺完整浏览器产品。若以后要“关窗后仍常驻抓取/跨设备访问”，那是另一个需要鉴权与部署的产品。
- **其它建议**（凭据 helper 修复、自动刷新、批量/任务中心、导入后自动检查、导出/备份等）未逐条拍板，按第 0–3 批推进时再确认优先级；本文其余建议不因这 6 条而自动生效。

---

## 11. 实现含义（给下一轮施工，非本轮代码）

1. **安全告警**：新增/持久化“改写待确认事件”（至少 project、remote、upstreamRef、旧基线、观察到的新上游、detectedAt、acknowledgedAt）；事件未确认时，`apply` 闸拒绝、UI 显示“我已确认，继续”且不出现“更新”；sync 只更新观察值，不清事件；确认按钮才写 `acknowledgedAt`、推进基线、解除闸。补表驱动测试：两轮 auto-fetch、切分支、未确认拒绝、确认后放行、第二次改写重新告警。
2. **检查范围与每仓控制**：从 `auto-fetch` / 批量检查 / 设置中移除 `includeOwn` 语义，默认所有有 remote 的仓库参与；增加每仓 `paused`（暂停自动检查，仍可手动同步/更新）与 `archived`（归档：默认隐藏、不参与自动检查/批量，保留记录，可恢复）；候选由 git 实际 remote 决定；`isOwn` 若保留只作展示。删除/迁移相关设置项与文案。
3. **分类/标签**：保持手动模型；不写任何“路径 → 分类”推断或映射。实现重点改为：导入页/清单批量显式设置；保留现有标签颜色/图标/自定义分类，不作为本轮裁剪对象。
4. **数据与交付**：保持数据根在 exe 旁；当前交付走便携版（`scripts/build-portable.mjs` 按 `scripts/lib/runtime-layout.mjs` 装配）；保留 Tauri bundle/`desktop:build` 入口给未来安装版，暂不启用 MSI/NSIS；未来安装版若要改数据根，只动 `choose_data_root` 与安装器；修正 `lib.rs` 错误文案与文档中的 NSIS 路径；导出/导入、归档/撤销、WAL 安全备份、schema 指纹、改动前自动备份。
5. **关闭流程**：建立统一 active-task 视图与取消 API（check/apply 已有内存任务；scan/auto-fetch 需纳入；任务增加 `cancelled` 状态）；Tauri 拦截窗口关闭请求，先查活动任务，如有则一次确认；确认后取消全部、优雅停 sidecar/DB、再关窗；无任务直接优雅关闭；超时才兜底终止。不要把取消实现成“再弹一层任务列表”。**验收只在发布形态（便携 exe / 未来安装版）做**；开发态由 Tauri 托管 dev 服务，但不作为本条验收。
6. **浏览器**：开发已降级为辅助，产品化未立项；不投入 Web 产品化；README 按事实收窄。
7. **开发入口**：`desktop:dev` 改为一条命令：`tauri.conf.json` 的 `beforeDevCommand: "pnpm dev"` 托管 API+Vite；debug 壳仍不拉 sidecar，但 Tauri 的 externalBin 校验要求 sidecar 产物存在，所以 `desktop:dev` 保留 `desktop:sidecar` 构建前置。`pnpm dev` 仍可独立运行。

**正本回写**：以上产品/交互约定已同步到 [`软件定位.md`](./软件定位.md) §11、[`DESIGN.md`](./DESIGN.md) §13 与 [README.md](../README.md)。

---

## 附录 A：验证记录与边界

**工作树状态（评审时；本轮修复见下一节）**

- 已有 2 个未提交样式改动：`apps/web/src/features/projects/RemoteRow.tsx`、`apps/web/src/pages/ProjectDetailPage.tsx`。评审时未修改源码或 `data/`。
- `pnpm typecheck`（评审时）：`@git-nest/server`、`@git-nest/core` 通过；`@git-nest/web` 因上述 WIP 改动留下 3 个未使用 import（`Link` / `Clock` / `Folder`）失败（TS6133），不是设计问题；本轮已清理，typecheck 通过。
- `pnpm test`（评审时）：87 个文件、877 条用例；并行跑 6 条超时（`git-api` 1、`project-transports` 4、`updates` 1）；单独重跑这三个文件全部通过（22 + 18 条），超时系并行负载，不是断言失败。本轮全量重跑 877 条全部通过。

**本轮落地（2026-12-16）**

*决策与文档*

- 决策与正文改写：`docs/BUSINESS-REVIEW.md`（顶部拍板、§4.7、§10、§11 及冲突处）。
- 正本回写：`docs/软件定位.md` §11；`docs/DESIGN.md` 顶部现状提示、§13、§2/§11/§12 的过期现状描述。
- 事实收窄：`README.md`（个人工具 / Windows 已验证 / 桌面开发为主、浏览器辅助 / 绝不动工作区 / 数据便携）；`src-tauri/README.md`、`src-tauri/SIDECAR.md`、`docs/TAURI-PITFALLS.md` 的 NSIS 安装路径与 MSI 说明。
- 新增实现记录：`src-tauri/README.md` 改写为“桌面开发一条命令 + 便携版当前发布”；README 快速开始改为 `pnpm desktop:dev`。
- 避坑记录：`docs/TAURI-PITFALLS.md` §五（`beforeDevCommand` 方案、sidecar 构建前置、便携装配的源/落点与旧产物坑、一次未复现的 Vite 启动观察）。

*实现*

- 清掉两个 WIP 文件里的 3 个未使用 import（`Link` / `Clock` / `Folder`），保留原有图标移除；`pnpm typecheck` 通过。
- 桌面开发一条命令：`tauri.conf.json` 加 `beforeDevCommand: "pnpm dev"`；`desktop:dev` 不再要求先开另一个终端。debug 壳不拉 sidecar，但 `tauri dev` 构建阶段的 externalBin 校验要求产物存在，因此 `desktop:dev` 仍先跑 `desktop:sidecar`（构建前置，不是运行时使用）。
- 便携版交付：新增 `scripts/lib/runtime-layout.mjs`（运行时布局唯一描述）与 `scripts/build-portable.mjs`（按布局装配、保留已有数据目录）；`pnpm desktop:portable` 产出 `dist/git-nest-portable/`（约 99.3 MB，含 `git-nest.exe`、`git-nest-server.exe`、`binaries/node-resources/**`、`README.txt`）。未来安装版复用同一布局；`desktop:build` 与 Tauri bundle 配置原样保留、当前不启用。
- 未改：`data/`；`src-tauri/src/lib.rs:102` 的错误文案仍写旧路径（列在第 3 批）；第 6 条“关窗任务确认/取消”尚未实现（本轮只做 ① 开发入口、② 便携版构建与启动验证）。

*本轮验证*

- `pnpm typecheck`：三个包全部通过。
- `pnpm test`：87 个测试文件 / 877 条用例全部通过（本轮串行负载下没有超时）。
- `pnpm desktop:dev`：一条命令自动拉起 API（36379）+ Vite（36378）并打开 Tauri 窗口；日志出现 `已建主窗口`、`收到前端的存活上报（app_mounted）`。首次因 Rust 重新编译约 49 秒，热启动约 5–6 秒；关闭窗口后 Tauri 收掉 API/Vite 子进程，端口释放、无残留（实测）。
- 便携版：把 `dist/git-nest-portable/` 复制到 `%TEMP%` 后只双击 `git-nest.exe`；日志确认 `已拉起 sidecar`、`收到前端的存活上报`，`/api/health` 返回 `{"ok":true,"database":"ok"}`，`/api/projects` 有请求；`git-nest-data/`（DB、WebView、logs）落在 exe 旁；`CloseMainWindow` 后 `git-nest-server.exe` 随之退出，无残留进程。
- 便携版约束：`git-nest.exe` 单独拷走不能运行（需同目录 sidecar 与 `binaries/`）；README.txt 已写明。当前未启用 MSI/NSIS，未测试安装态。

**关键实验（使用临时仓库 / 假 helper / 本机 401 服务，均未接触真实凭据）**

1. **改写告警自清**：origin 正常前进 → 第一次检查存基线 C；作者 amend + force push 为 C2 → 第二轮 `rewritten/canPull:false`，但写入基线 C2；第三轮 `safe/canPull:true`。
2. **fork 闸绕过**：`origin`=fork、`main` 跟踪 `upstream/main`；上游前进后 `analyze` 仍 `up_to_date`；上游 C→C2 force push 后 `pullRepo(lastUpstreamSha=C)` 返回 `updated`，HEAD=C2，C 不在历史中。
3. **切分支误报**：main 基线 B，切到 feature 后 `analyze(lastUpstreamSha=B)` 返回 `rewritten`；同状态 `pullRepo` 返回 `already_up_to_date`。
4. **断网误判**：本地已 fetch 落后 1，随后远端不可达；`pullRepo` 返回 `skipped / diverged / error:null`（“本地有提交会挡路”），不是 failed。
5. **凭据**：假 helper 在普通 git 下被调用；加 runner 参数后不调用，报 `unable to get password from user`；URL 级/`gh` 风格 host 级 helper 同样被清空。
6. **数据**：5 个项目、2 条记录、0 分类/标签、441 行检查（17 失败）；`git-nest.db` 405 KB + WAL 4.13 MB；只拷 `.db` 后检查记录 441 → 231。
7. **产物**：NSIS 25.21 MB、MSI 36.98 MB；解压约 99 MB；Node 运行时 82.94 MB；sidecar 空库 WorkingSet 63.4 MB。

**未验证 / 局限**

- 未做真机点击式 UI 走查；界面渲染结论由组件代码与实测数据推导。
- 未做真实 MSI/NSIS 安装；安装/卸载结论来自本机构建生成的 `main.wxs` / `installer.nsi`。
- 未调用真实 GCM/`gh`/钥匙串、真实 SSH agent 或带口令 key；凭据结论基于机制与假 helper。
- 未实测 30–200 仓库的整机耗时/限流；规模相关结论为代码与配置推算。
- 未构造浅克隆上的 force push/分叉，也未做多 worktree 并发 fetch 锁冲突实验；已标为边界。
- 数据库样本只有 5 个项目；“分类/标签零采用”是当前证据，不等于未来没有需求。

**与现有评审的关系**

- `docs/ARCHITECTURE-REVIEW.md` 基于 `master`；本评审在其基础上验证当前分支。§1.1（基线优先级）**仍存在**，且本评审发现更严重的 fork 绕过与告警自清；§1.2（跳过 pull 写合格检查）当前已修；§5.1（列表全量磁盘富化）仍在。
- 本评审新增的业务级问题（更新反馈假成功、自动结果不达界面、凭据自相矛盾、告警自清、数据安全/交付、零采用分类法）不在原评审清单内。

---

## 附录 B：团队笔记与外部来源

**本地调研笔记（本次评审的工作底稿；`.temp` 已 gitignore，不随仓库分发）**

- `.temp/business-review/product.md`：定位、承诺对照、范围与市场。
- `.temp/business-review/workflow.md`：端到端流程、临时服务验证、交互建议。
- `.temp/business-review/domain.md`：Git 领域语义、基线、凭据、仓库形态实验与边界。
- `.temp/business-review/architecture.md`：形态、安装、数据、退出、发布。
- `.temp/business-review/benchmark.md`：主流工具对照、链接与建议。

**外部参照（本报告实际用到的）**

- Git 凭据：[gitcredentials](https://git-scm.com/docs/gitcredentials)、[credential.interactive](https://git-scm.com/docs/git-config#Documentation/git-config.txt-credentialinteractive)、[GCM_INTERACTIVE](https://github.com/git-ecosystem/git-credential-manager/blob/main/docs/environment.md#gcm_interactive)、[gh auth setup-git](https://cli.github.com/manual/gh_auth_setup-git)。
- 自动 fetch / 凭据做法：[VS Code autofetch.ts](https://github.com/microsoft/vscode/blob/main/extensions/git/src/autofetch.ts)、[VS Code askpass-main.ts](https://github.com/microsoft/vscode/blob/main/extensions/git/src/askpass-main.ts)、[GitHub Desktop background-fetcher.ts](https://github.com/desktop/desktop/blob/development/app/src/lib/stores/helpers/background-fetcher.ts)、[Tower fetch](https://www.git-tower.com/help/guides/remote-repositories/fetch/windows)。
- 多仓库工具：[Gita](https://github.com/nosarthur/gita)、[gitup](https://pypi.org/project/gitup/)、[Fork release notes](https://fork.dev/releasenotes)、[GitKraken workspaces](https://help.gitkraken.com/gitkraken-desktop/workspaces/)、[Git Extensions dashboard](https://git-extensions-documentation.readthedocs.io/en/release-6.0/dashboard.html)。
- 数据目录/安装/更新：[Tauri PathResolver](https://docs.rs/tauri/latest/tauri/path/struct.PathResolver.html)、[Tauri Windows Installer](https://v2.tauri.app/distribute/windows-installer/)、[Tauri Node sidecar](https://v2.tauri.app/learn/sidecar-nodejs/)、[Tauri Updater](https://v2.tauri.app/plugin/updater/)、[Electron app paths](https://www.electronjs.org/docs/latest/api/app#appgetpathname)、[SQLite WAL](https://www.sqlite.org/wal.html)。
