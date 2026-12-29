# 评审合订：承诺、取舍与架构内核

> **一句话**：Roost（栖栈）是个人本机的「收藏/备份仓库更新管家」——把散落的 git 仓库收进一张表，回答「有哪些 / 哪些要动手 / 动手会发生什么」，只 fetch、只 ff-only、绝不自动更新。

**状态（2026-12-19）**：P0 第 0/1 批、第 2 批、第 3 批与轻量备份已落地（基线 `f82b587`）；本轮补齐日志与诊断包并收口文档。原 `docs/BUSINESS-REVIEW.md` 与 `docs/ARCHITECTURE-REVIEW.md` 已合并进本文件并从工作树删除；旧稿全文可看 git 历史。

**是什么 / 不是什么**：本文是评审结论的正本——失败/放弃方向与原因、已落地批次、仍开放项、验证边界、排查入口、架构内核与代码索引；不是用户手册或待办清单。操作/界面见 [README](../README.md) 与 [`DESIGN.md`](./DESIGN.md)，定位见 [`软件定位.md`](./软件定位.md)，壳与避坑清单见 [`src-tauri/README.md`](../src-tauri/README.md)；与正本冲突时以正本为准并回头改本文。

## 0. 一页结论

**方向成立，核心承诺已落到可验证的实现。** 评审时最尖锐的几件事——fork 绕过改写闸、告警自清、跳过/失败显示成「已更新」、断网说成「本地提交挡路」、导入后无下一步、移出即硬删、备份缺位——已分别由作用域基线 + 持久告警 + 人工确认、四类结果 + 真实归因 + 脏工作区门禁、批量选择 + 任务中心、回收站/导出导入/轻量备份承接。**下一步收益在可控性与长尾边界（§3），不在视觉，也不在扩成通用 Git 客户端。**

**不能回退的红线**

1. **git 联网只做 fetch**：只更新 `refs/remotes/*`，不碰工作区与 HEAD。例外仅：启动加载 Google Fonts（可删、回退系统字体）；README/记录图片代理按需、默认关、白名单 + 每跳重验。自动检查只 fetch，绝不自动更新。
2. **动工作区只在勾选后**：只 `--ff-only`；不产生 merge commit、不解决冲突；绝不 `merge`/`rebase`/`reset --hard`/`clean`/`push`/改写历史。
3. **判决落库 + 服务端闸**：判决检查时算好并落 `repo_state`；更新前服务端复查待确认告警与拉前基线；前端禁勾只是建议。`rewritten`/`unrelated` 只有用户点「我已确认，继续」才解除，确认前没有可用更新；再次改写重新确认。
4. **诚实状态**：失败不刷新新鲜度、不冒充最新；远程结论超 12 小时降级为「上次看是…」；更新四类结果及原因可见；脏工作区提前标「有改动，会跳过」；取消不算成功；读不出就写读不出。
5. **用户资产优先**：记录/标签/分类是多年资产；移出 = 回收站可撤销；导出 JSON（恢复用）/ Markdown（阅读用）、导入只合并不覆盖；轻量备份 + 迁移前/导入前/清空回收站前快照；数据永远在 exe 旁 `roost-data/`；schema 指纹 + 单实例。
6. **安全默认、本机单用户**：回环监听、Origin 写闸、CORS 白名单、CSP、外链确认交系统浏览器、README/记录按不可信内容处理、不弹交互凭据（用已配置 helper，无凭据快速失败）、参数数组防注入、路径不出本机；无鉴权、不做云。

**差异化与边界**：可读的风险判决 + 自己的记录 + 本地优先/安全默认，是它区别于 Gita/gitup 等 CLI 与 Fork/Tower 等 Git 客户端之处；只宣传批量更新会被前者替代，进入 merge/rebase/提交图则进入后者正面战场。当前是**个人本机工具**：不做通用 Git 客户端、云/多用户、浏览器独立产品、自动更新、目录自动分类、检查历史、安装器/签名/CI 工程，也不重写壳（原因见 §1）。

## 1. 已验证失败 / 放弃的方向

> 每条有实测、真实数据或明确取舍支撑；旧稿复现与行号已删，追溯看 git 历史。旧架构评审已修条目（`decide` 桶、README 缓存、图标、`/preview`、`GIT_ERROR_KINDS`、schema 指纹、跳过 pull 写流水）不再列候选；`update_checks`、主题占位、安装路径、单实例、关窗等由业务批次解决。

| 当时想做什么 | 为什么放弃（证据） | 现在怎么做 |
|---|---|---|
| **按目录/扫描根自动分类** | 目录名任意、无法穷举；评审时 5/5 未分类、0 标签（历史截图 16/16）。 | 不做路径推断；分类/标签只由用户显式维护，导入页与清单「批量设置」降手动成本。 |
| **数据迁 AppData / 换安装目录** | exe 旁是用户要求；MSI 默认 `Program Files` 只读→启动失败；卸载「删数据」删不到 exe 旁；换目录丢数据。 | 永远 exe 旁；只交付便携版；NSIS/MSI 保留、暂不启用；见 §2、§5。 |
| **`isOwn`/`includeOwn` 决定是否检查** | 身份 ≠ 参与检查；`isOwn` 使用率 0/5（历史 1/15），勾错静默漏检；`remote_url` 快照过期，后加 remote 查不到。 | 删 `includeOwn`；`isOwn` 仅展示/筛选；默认查所有有 remote 的仓库、候选由实际 git config 决定；每仓暂停/归档。 |
| **只拷 `.db`、忽略 WAL** | 实测主库 405 KB、`-wal` 4.13 MB；只拷 `.db` 后检查记录 441→231（丢已提交数据）；运行中复制也不一致。 | `VACUUM INTO` 自包含快照；恢复须关应用→替换 `.db` 并删 `-wal`/`-shm`→重开；正常退出后整目录复制仍可用。 |
| **关窗硬杀 sidecar** | 切断任务、DB 来不及收尾、git 子进程可能遗留；开发态曾只关壳不关服务。 | 有任务一次确认→取消（排队作废、进行中收尾）→等活动归零（≤8s）→先 `db.close()` 再 `app.close()`；无任务直接优雅关；壳兜底。 |
| **`update_checks` 只写不读；把检查历史做成功能** | 评审时 441 行仅 17 条失败可看、无读路径；每项目 2000 条、48 条/天≈42 天，200 仓约 40 万行写放大；与「一行当前状态」冲突、无真实消费。 | 整表删除（001 不建、010 DROP）；历史功能明确放弃；要追溯看告警、命令日志与 git 历史；将来真做须独立设计。 |
| **移出清单硬删、无撤销** | 项目可重扫，记录/标签/分类/加入时间回不来；旧迁移策略把「删库重建」当恢复路径。 | 移出 = 快照进回收站（`project_trash`）；清单页撤销、恢复（原 id、标签色、暂停/归档、检查状态、待确认告警）或彻底删除；彻底删除前自动备份。 |
| **多写主题/占位/开发入口** | 主题占位与 `/preview`（打包可达）让「没做」像「已做」；`/projects/:id/log` 不是死路由（提交页在用）。 | 删主题占位、`/preview` 与 `PreviewPage`；深色只留令牌位；`/projects/:id/log` 保留，提交页按需读最近 200 条。 |
| **只认 `origin`、固定 refspec** | 实测 fork 上游被忽略（前进仍报最新；C→C2 force push 后 pull 仍 updated、闸被绕过）；只有 upstream 无 origin 报 `no_remote`。 | 按 `@{u}` 真实 remote 抓取；`remote='.'` 不联网、不判改写；check/inspect/pull 共用 `resolveBaseline`。 |
| **裸 SHA 基线 + DB 优先 + 告警自清** | 实测 `rewritten` 后下一轮基线被推进、第 3 轮翻回 `safe/canPull:true`；切分支误报 rewritten；换 remote 把 `unrelated` 盖成 `rewritten`。 | `upstream_baselines` 作用域基线 + `rewrite_alerts` 持久告警；告警不推进基线，跨轮/切分支/换 remote 保留；只有 `confirm-rewrite` 成功才解除；确认前 apply 被拒。 |
| **`-c credential.helper=` 清空助手 + 自建换路** | 实测假 helper 与 host 级 helper 都被清，私有 HTTPS 失败；报错却建议 `gh auth login`；换路只覆盖规范 GitHub。 | 保留系统/用户 helper，仅禁交互（`GIT_TERMINAL_PROMPT=0`、`credential.interactive=false`、`GCM_INTERACTIVE=never`）并快速失败；错误文案改事实；换路保留为可选增强。 |
| **先 `explainBlocked` 再归因** | 实测本地已 fetch 落后 1、远端不可达→`skipped/diverged/error:null`，不记失败；脏工作区先报「可更新」、点更新必跳过。 | 先按 network/auth/timeout 等真实归因，只有 `unknown` 才交 `explainBlocked`；四类分桶；`/status/worktree` 提前标跳过并收起更新/勾选。 |
| **「刷新」阻塞整轮 + 单槽任务 + 选择集失控** | 无进度/无取消，200 仓最坏约 100 分钟；任务槽互顶；隐藏勾选、移出后不清、批量 400 不显示；任务不可续看。 | 「检查更新」任务化 + 任务中心；全选当前可更新 +「更新全部可更新」+ 阈值确认；成功项移出、跳过/失败保留；选择集提示筛选外并可清理。 |
| **做成通用 Git 客户端** | Fork/Tower/GitHub Desktop 的正面战场；违背「看状态 + 快进」红线，稀释风险判决与记录差异。 | 明确不做；只 fetch/ff-only、不 merge/rebase/push；只读提交列表（最近 200 条）；blocked/decide 给可复制下一步或终端出口。 |
| **浏览器独立产品化** | 需 Node + pnpm 起服务；无鉴权/部署/静态托管；CORS 写闸只认开发与 Tauri origin；Web 服务是另一个产品。 | 不立项；桌面为主（`pnpm desktop:dev`），浏览器仅调试；`platform.ts` 降级能力保留给开发/测试。 |
| **现在全面启用 NSIS/MSI** | MSI 默认 `Program Files` 与 exe 旁数据冲突；NSIS 路径与「删数据」勾选曾不符事实；无真实安装态验证。 | 只交付便携版（`desktop:portable` → `dist/roost-portable/`）；安装器入口保留、暂不启用；启用前先定数据根方案并做真实安装验证。 |
| **重写 Rust / 换 Electron** | 实测 NSIS 25.21 MB / MSI 36.98 MB、解压约 99 MB（Node 82.94 MB）；重写成本高、回归风险大，且不解决数据与安装；Electron 更大。 | 保留 Tauri + Node sidecar；仅当长期分发且 Node/native 跨平台构建成瓶颈，或端口/CORS 成持续负担时再评估。 |

## 2. 已落地批次

> 每批可独立提交、独立验证；只留「做了什么 / 关键验证」，细节见代码与提交说明。**测试数字以 README 与最新提交说明为准**；旧稿数字是各批当时快照，不要当现状。

| 批次 | 做了什么 | 关键验证 |
|---|---|---|
| **P0 第 0 批 + 桌面/便携**（`05fe864`） | 结果四类与真实归因；脏工作区门禁；自动检查到达界面（`/auto-fetch` 轮询 + 工具条）；恢复凭据助手；`desktop:dev` + 便携版；文档对账（Google Fonts 例外、便携、个人工具）。 | 本地已 fetch 落后 + 远端不可达 → `failed/network`（不再 skipped）；假 helper 被调用；脏工作区提前标跳过；自动检查无需手动刷新入界面；便携 exe 数据在旁、关窗 sidecar 退出。 |
| **P0 第 1 批：安全判决**（`e13248f`） | 按 `@{u}` 抓真实 remote；`upstream_baselines` 作用域基线 + `resolveBaseline` 三处共用；`rewrite_alerts` 持久告警；`confirm-rewrite` 唯一解除；列表/详情确认卡；`unrelated` 确认后仍不可 ff-only。 | fork force push 被 `pull` 拒绝；告警跨 auto-fetch/切分支/换 remote 保留；确认前 apply 被拒、确认后放行；再次改写重新待确认；仅 upstream 无 origin 可查可更。 |
| **第 2 批：30–200 仓库日常闭环**（`4646bf7`） | 表头三态全选 +「更新全部可更新」+ 阈值确认；选择集筛选外提示与回收；任务中心（`/api/tasks`、取消、重试、逐项结果）；「检查更新」任务化；关窗一次确认 + 取消 + 优雅关闭（`lib/lifecycle.ts`、`CloseGuard.tsx`）；删 `includeOwn`，`project_flags` 暂停/归档、候选由实际 remote 决定；导入分类/标签 + 自动检查；批量设置；SSH remote 可复制；提交页。 | 便携版真实窗口 E2E：无任务直接优雅退出；有任务只弹一次确认，取消则窗口/任务都在，确认后取消任务、8s 上限、超时仍 exit 0，无 sidecar/WAL/SHM 残留。自动化覆盖取消、活动、关停顺序/幂等、暂停归档、批量导入、SSH 与提交页。 |
| **第 3 批：数据安全与交付**（`731493c`） | 移出 = 回收站（`project_trash`）+ 撤销/恢复/彻底删除；导出 JSON/Markdown + 导入只合并不覆盖（`exports/`）；schema 指纹先验后迁（`db/schema.ts`）；单实例；`lib.rs` 安装路径文案；删 `update_checks`、主题占位、`/preview` + `PreviewPage`；回收站恢复后待确认告警仍拦截。 | 真实旧库临时副本升级：10 迁移、项目保留、`update_checks` 删除、源库未动；便携版真实 E2E：导出/回收站/恢复/导入/清空/单实例/关窗全链路无残留；schema 不兼容中止；`cargo test` 通过。 |
| **轻量备份**（`f82b587`，12-19） | `lib/backups.ts`：`VACUUM INTO` 运行期一致快照；手动 + 迁移前/导入前/清空回收站前自动触发；**失败取消对应操作**；按原因保留（手动 10 / 迁移前 5 / 导入前 5 / 清空回收站前 3）；设置→数据备份块与手工恢复步骤；不做应用内恢复/定时/每次写操作备份。 | WAL 在途快照可读自包含；真实旧库 001–009 + WAL 先生成 `pre-migration` 再升级；失败不迁移/不导入/不删；按恢复步骤替换 DB 回到备份时刻。 |
| **本轮：日志与诊断包**（2026-12-19） | 壳日志 `roost-data/logs/roost.log`（2MB × 当前+4）与服务端结构化 `logs/app.log`（2MB × 5，按事件）；前端错误经 `/api/client-log` 进日志；设置 → 数据导出诊断包（环境、结构指纹、设置、任务摘要、命令日志、日志尾部、问题说明，脱敏、最近 10 份）；壳先拉 sidecar 再建窗 + 前端挂载前等 `/health`，消除首屏假报错；不含记录正文/README/请求体。 | 便携版真实 E2E：真实旧库 001–007 升级 → pre-migration 备份 → 10 迁移；`app.log` 记启动/备份/客户端上报/诊断导出/关停，诊断包含环境/结构/任务/命令/日志尾部/说明且脱敏；启动无假 `api.network`；壳日志含版本与 sidecar；关窗无残留。单测：日志 45 + 诊断 10 + 前端 clientLog/LogsBlock 等。 |
| **Agent 对话（BYOK）**（2026-12-29，`feat/agent`） | 按 `docs/AGENT.md` 落地：迁移 `011_agent`（会话/消息）、设置扩展（Agent Base URL / Key / 模型名 / 发送本机路径；GET 不回明文只回标记）、服务端 OpenAI 兼容流式调用 + 8 个工具（5 读 / `run_check` / `get_task_status` / `propose_update`）与主循环（10 次上限、停止、重启中断）、SSE 事件流与 cursor 回放、提议卡片执行复用 `apply` 任务并回写四类结果、Sider 入口与 `/agent` / `/agent/:sessionId` 全宽对话界面、设置 Agent 组与引导页；工具结果隐私（remote 剥凭据、路径可关、scanDirs/Key 不发）、上下文预算与截断。 | 服务端测试：迁移/仓储、设置 Key 保护与日志脱敏、模型流式解析与错误归类、上下文/工具/主循环、接口 SSE 回放/心跳/停止/并行/重启中断/提议 apply 闸门与回写；前端测试：Sider 入口、Agent 引导/流式/停止/重发/工具步骤/提议卡片轮询/会话重命名删除、设置 Agent 组 Key 不回显/测试连接/路径开关。全量 `pnpm typecheck`、`pnpm test`、`pnpm check:encoding`、`pnpm build` 见最新验证。**未做**：真实第三方模型服务联调与桌面/浏览器整链路人工点击走查（服务端假 fetch、前端假 EventSource）。 |

## 3. 仍开放 / 后续

### 3.1 产品与交付（按价值排序）

1. **自动检查的可控性**：仍固定 30 分钟一轮（`INTERVAL_MS`），无总开关/间隔/退避/抖动/前台优先；启动首轮与整点对齐可能 30 秒内连跑两轮；每仓暂停/归档已具备。下一步：开关与间隔、退避、前台优先、避免连跑。
2. **备份与恢复**：不做定时/异机备份、不做应用内一键恢复；`pre-purge` 复用依赖 `deletedAt`/mtime（边界只会多拍）；裁剪失败被吞。要做成产品需单列设计，当前保持轻量。
3. **URL 内嵌 token 的脱敏**：错误文本已脱敏（`errors.ts`），但 `remote_url`、远程行与命令日志仍原样保存/显示；本轮日志/诊断包按脱敏设计（`软件定位.md` §11 第 9 条），全链路收口待补齐。
4. **边界与可读性**：回收站不自动清理；导出不含 `repo_state`/基线/告警/回收站（有意）；记录正文不进日志/诊断包。命令日志仍内存 1000 条、重启清空、无分组/筛选。
5. **特殊仓库形态**：linked worktree、bare、submodule、浅克隆未做完整支持与验证；浅克隆上的改写判决可能失真，遇到时以状态文字为准；detached HEAD 已按无上游/游离如实处理。
6. **可选增强与明确不做**：托盘/通知（可选）；图片代理与类型图标保留、另行评估；深色只留令牌位；检查历史明确放弃；浏览器独立不立项；安装器/签名/CI 留待未来分发阶段——启用 NSIS/MSI 前先定数据根方案（`Program Files` 只读）并做真实安装/升级验证。
7. **Agent v1 边界**：BYOK 单配置、无后台自动巡检/推送、无向量检索、无全局自定义指令、不直接执行 git/更新；真实第三方模型服务（鉴权/流式 tool calling/网络失败）尚需实机验证；会话不设回收站（永久删除需确认），长会话只按字符预算从最新往前裁。

### 3.2 架构候选（仍成立，按收益排序）

- **拆 `lib/git.ts`**：同时是双 scheduler（`readScheduler`/`netScheduler`）+ 双状态缓存 + 裸 re-export（`analyzeUpdates`/`getLog`/`getRepoStatus`/`pullRepo` 等）+ 业务包装；`routes/updates.ts` 已注明「走 `pull()` 而不是裸 `pullRepo`」，队列不变量仍靠注释与测试维持。建议拆 scheduler/cache/facade 三块并删裸透传。
- **`attention` 判据仍只有服务端 SQL**：`repos/projects.ts` 的 `ATTENTION_SQL` 是唯一判据，core 只有 `Attention` 取值与 `ATTENTION_RANK`；新增/调整归类要同步改两处。可考虑 core 纯函数 + 落库或生成 SQL。
- **`routes → repos → db` 边界仍不齐**：`routes/git.ts`、`updates.ts`、`data.ts`（导入/导出/回收站/备份约 30 KB）、`scan.ts`、`logo.ts` 仍有直接 `db.prepare`；改数据层前建议先拆 service/repo。
- **`GET /projects` 全量磁盘富化**：每次列表对每个项目调用 `detectProjectType`（无缓存、不限并发）；`FilterPanel` 为全量计数再发一次不带筛选的 `/projects`，开销 ×2。可缓存 projectType、服务端直接给计数。
- **类型与重复点**：`types.ts` 仍是 god file 且与 `git/types.ts` 互相引用（环）；wire 类型两端各一份（`tasks.ts`/`taskStream.ts`）；`120_000` 三处；空/不可读 `RepoStatus` 多份，`blank()` 仍返回 `status:'error' + error:null`。
- **壳不止「窗口 + sidecar」**：`src-tauri/src/lib.rs` 还管数据根、WebView2 环境、CORS 白名单（与 `config.ts` 的 `tauriOrigins` 同一事实两份）、日志落点与窗口几何；口径与 [`src-tauri/README.md`](../src-tauri/README.md) 对齐（壳文档本轮另行收口）。
- **其它小项**：端口解析四份（`build.rs` 与三个 scripts）；`check-encoding` 未排除生成物；`/status` 未知 id 返回 200 伪造 `missing`；默认排序文案不一致（文档说 `name`，实际是分类→名称）；任务执行/取消仍分散，但 `activity.ts`/`lifecycle.ts` 已统一观测与关停，当前够用。

## 4. 验证边界与事实

**已验证（自动化测试和/或便携版真实 E2E）**

- 安全判决：fork 上游前进与 force push、作用域基线、告警跨轮/切分支/换 remote 保留、确认前闸关闭/确认后放行、再次改写重新确认、仅 upstream 无 origin 可查可更。
- 交互、数据与真实形态：四类结果与归因、脏工作区、批量/任务取消/重试、关窗与优雅关闭、单实例、导出导入回收站恢复、schema 指纹、备份触发/失败取消/手工恢复、WAL 快照；便携版真实窗口 E2E；真实旧库临时副本升级与备份恢复（源库未动）。
- Agent（自动化）：迁移/会话消息仓储；设置 Key 不回显与脱敏；模型 SSE/JSON 解析与错误分类；上下文预算、8 工具、主循环 10 次上限/停止/工具错误回传；接口会话 CRUD、运行互斥/跨会话并行、SSE 回放/心跳/收尾/gone、重启中断、提议 apply 重新校验与四类结果回写；前端引导/流式/停止/重发/工具步骤/提议卡片/会话管理/设置 Agent 组。
- Agent 隐私：`agentSharePaths` 关闭后工具结果无绝对路径；remote URL 剥 userinfo/token 与敏感 query；`scanDirs`/Key 不进入提示词或工具结果；诊断包脱敏。

**未验证 / 明确没做**

- 真实 NSIS/MSI 安装/卸载（当前不交付；MSI 的 Program Files 行为未实测）。
- 真实 GCM/`gh`/SSH agent/带口令 key、真实 GitHub 或远端：用假 helper + 本机 401 验证，SSH/GitHub 未真实调用。
- 多 Windows 用户会话、dev 形态第二实例、数据根不可写时的第二实例行为。
- 完整真机点击走查（E2E 覆盖关窗、单实例、导入导出、回收站、备份恢复等关键路径，不是逐屏人工；部分前端结论来自组件测试）。
- 30–200 仓库耗时/限流、浅克隆/多 worktree 并发、真实浏览器部署；macOS/Linux 未验证（需自行构建），当前只承诺 Windows。
- 应用内恢复、定时/异机备份、安装器/签名/CI/自动更新：明确不做或留待未来（§3）。
- 本轮日志与诊断包：最终验证以 README、DESIGN §14 与最新提交说明为准。
- Agent：真实第三方模型服务（鉴权、流式 tool calling、长响应/超时/网络中断）未实测，仅用假 `fetch` 覆盖协议与错误归类；桌面/浏览器整链路人工点击走查（切页不中断流、窄窗布局）未做，前端结论来自组件测试 + 假 EventSource。

**测试数字**：Agent 相关新增 **7 个服务端测试文件 / 61 用例** 与 **前端新增 10 用例**（Sider / 设置弹窗 / Agent 页面）通过；`pnpm typecheck`、`pnpm check:encoding`、`pnpm build` 通过；受影响模块（updates / scope-batch / rewrite-alerts / tasks）单独回归通过。当前环境跑全量 `pnpm test` 时，部分既有 git 子进程 / sidecar 用例出现超时与 Windows EBUSY（单独运行通过，非本次改动路径），全量数字以干净机器为准。旧稿里的数字是各批当时快照，已过期。

## 5. 排查入口

先按症状找入口；日志/诊断包的操作步骤与字段以 README 与 [`DESIGN.md`](./DESIGN.md) §14 为准。

| 想查什么 | 入口 | 说明 / 位置 |
|---|---|---|
| 日志（壳 / 服务端）与诊断包 | `roost-data/logs/roost.log`、`logs/app.log`；设置 → 数据导出诊断包 | 壳日志与转发输出、服务端结构化事件，均有界轮转；诊断包含环境、结构指纹、设置、任务摘要、命令日志、日志尾部、问题说明；不含记录正文/README/请求体，URL 凭据与 token 脱敏；详见 README 与 DESIGN §14。 |
| git 实际跑了什么（含自动检查） | 设置 → 命令日志；`GET /api/commands` | 内存最近 1000 条、重启清空；自动检查 label=`auto-fetch`。 |
| 自动检查 / 任务 / 关停进度 | 底部状态栏；任务中心 | `GET /api/auto-fetch`、`/api/tasks`、`/api/activity`、`POST /api/shutdown`。 |
| 数据备份与恢复 | `roost-data/backups/`（`ROOST_BACKUPS_DIR` 可覆盖）；设置 → 数据 → 数据库备份 | 手动 + 迁移前/导入前/清空回收站前；按原因保留；**恢复：关闭应用 → 用备份替换 `roost.db` 并删 `-wal`/`-shm` → 重开**；不做应用内恢复。 |
| 记录迁移 / 换机器 | `roost-data/exports/`（`ROOST_EXPORTS_DIR` 可覆盖）；设置 → 数据 | 导出 JSON（恢复用）+ Markdown（阅读用）；导入 JSON 只合并不覆盖、目录暂缺也能恢复记录；不含派生状态与回收站。 |
| 误删 / 恢复项目 | 清单页撤销条；设置 → 数据 → 回收站 | 移出即入回收站；可恢复（记录/标签/分类/暂停归档/检查状态/待确认告警）；彻底删除前自动备份，不可恢复。 |
| 启动失败 / 结构不兼容 / 迁移前备份失败 | 启动日志「启动失败：…」与退出码 1；`GET /api/schema` | schema 先验后迁；未知迁移或迁移被改中止；迁移前备份失败同样中止（下次启动可重试）。 |
| 所有仓库瞬间报 `.git/FETCH_HEAD: Permission denied` | `app.log` 的 `sync.error`（含归因建议 + 原始 stderr）；README 排查第 5 条 | 通常不是仓库坏了，而是应用放在代码工作区/沙箱受限目录运行、子进程 git 能读不能写；把整个应用目录移到普通可写位置（如 `D:\Software\roost-portable`）再试。 |

## 6. 架构内核要点与代码索引

**形态**：Tauri 2 壳（Rust）负责窗口、数据根、单实例、日志与启停 Node sidecar；sidecar（`apps/server`，Fastify + better-sqlite3 + git 子进程）占 `127.0.0.1`；前端（`apps/web`，React + Vite）只走 `/api` 渲染服务端结论，不重算判决；共用 `packages/core` 的类型/schema/常量/纯函数。开发 `pnpm desktop:dev`；发布当前只有便携版；浏览器 `pnpm dev` 仅调试。

**内核不变量**

- **数据根与关停**：`roost-data/` 永远在 exe 旁，不迁 AppData；单实例锁按 identifier，第二实例还原聚焦后退出。关停：停定时器 → 取消/等待活动（≤8s）→ **先 `db.close()` 再 `app.close()`** → `process.exit(0)`；`POST /api/shutdown`、SIGINT、SIGTERM 共用幂等编排，壳超时兜底。有活动任务时前端守卫先弹一次确认；守卫失败也放行关窗。
- **判决与结果**：core 纯函数算 `verdict/canPull` → 落 `repo_state`；`upstream_baselines`/`rewrite_alerts` 存基线与待确认告警；`runApply` 先查告警，`pull` 拉前复查基线，更新后 `syncRepo` 回写；`attention` 由服务端 SQL 统一给出。`pull` 先真实归因，只有 `unknown` 才 `explainBlocked`；`skipped` 不写状态；取消只拦未开始项，正在跑的那项收尾。
- **数据安全**：schema 指纹先于迁移（不兼容 → `SchemaCompatibilityError` 中止）；迁移前/导入前/清空回收站前先 `VACUUM INTO` 快照，**失败取消对应操作**；回收站存全量快照、恢复后告警仍生效；导出不含派生状态。
- **安全默认**：回环监听、Origin 写闸 + CORS 白名单、CSP、外链确认交系统浏览器、README/记录按不可信内容（丢 HTML、图片白名单、每跳重验）、不弹交互凭据、git 参数数组、路径归一化与仓库范围内解析。

**代码索引**

| 主题 | 关键位置 |
|---|---|
| Git 语义与判决 | `packages/core/src/git/`：`upstream.ts`（作用域基线）、`inspect/`（事实/判决/状态机）、`pull.ts`（preflight/基线闸/ff-only/归因）、`log.ts`（fetch+analyze）、`runner.ts`（参数/环境/超时/命令日志）、`fetch.ts`（传输/换路） |
| 服务端状态与安全闸 | `apps/server/src/repos/repo-state.ts`（`repo_state`/基线/告警/确认）、`routes/updates.ts`（check/apply 任务与服务端闸）、`lib/sync.ts`（唯一状态写入入口） |
| 任务与关停 | `apps/server/src/lib/tasks.ts`、`activity.ts`、`lifecycle.ts`；前端 `apps/web/src/features/updates/`、`lib/appClose.ts`、`components/CloseGuard.tsx` |
| 数据安全 | `apps/server/src/lib/backups.ts`、`repos/trash.ts`、`routes/data.ts`、`db/schema.ts`、`db/migrations.ts` |
| 列表/筛选/详情 | `apps/server/src/repos/projects.ts`（`ATTENTION_SQL`、筛选、排序、计数口径）、`apps/web/src/features/projects/`、`features/status/`、`pages/ProjectDetailPage.tsx` |
| 记录/README 安全 | `apps/web/src/features/readme/urlPolicy.ts` + `MarkdownBody.tsx`、`apps/server/src/lib/image-proxy.ts`、`apps/web/src/components/ExternalLink.tsx` |
| 壳与安全默认 | `src-tauri/src/lib.rs`、`src-tauri/tauri.conf.json`、`apps/server/src/config.ts`、`lib/origins.ts`、`lib/paths.ts` |
| Agent 对话 | `packages/core/src/agent.ts`、`apps/server/src/db/migrations.ts`（011_agent）、`repos/agent.ts`、`lib/agent/`（model/context/tools/loop/runs/privacy）、`lib/update-eligibility.ts`、`routes/agent.ts`；前端 `apps/web/src/features/agent/`、`features/settings/AgentSection.tsx` |

## 7. 来源与维护

- 旧稿去向：`BUSINESS-REVIEW.md` 的承诺对照/逐条问题/实验复现/路线图与附录已压缩删除，结论见 §1–§4；`ARCHITECTURE-REVIEW.md` 已修条目删除、仍成立候选见 §3.2，旧「文件:行」改为模块位置。
- 外部参照：[VS Code autofetch.ts](https://github.com/microsoft/vscode/blob/main/extensions/git/src/autofetch.ts)、[GitHub Desktop background-fetcher.ts](https://github.com/desktop/desktop/blob/development/app/src/lib/stores/helpers/background-fetcher.ts)、[gitcredentials](https://git-scm.com/docs/gitcredentials)、[Tauri Windows Installer](https://v2.tauri.app/distribute/windows-installer/)。
- 维护：定位/设计原则先落 [`软件定位.md`](./软件定位.md) / [`DESIGN.md`](./DESIGN.md)，再改代码与本文；本文只留证据与结论，不记录已删除功能的旧描述。
