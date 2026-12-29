# Roost Agent 实现计划

> 依据：[`AGENT.md`](./AGENT.md)（Agent 功能决策正本）。
> 分支：`feat/agent`。本计划只规划任务与里程碑，不改变任何产品边界。

## 目标与边界

- 入口：`/agent` 与 `/agent/:sessionId`，全宽对话视图；Sider 增加常驻入口。
- 服务端运行主循环（A1）：`apps/server` 直连用户配置的 OpenAI 兼容 `/chat/completions`，经 SSE 推送文本与工具步骤。
- 权限三档：读 / 检查可自主；更新只提议，由用户点击动作卡片后走现有更新任务。
- 不改 `verdict`、不新增 Agent 建议字段落库、不提供直接执行 git 的工具、不做自动巡检与向量检索。
- 新增迁移 `011`（接在 `010_data_safety` 之后）；会话与消息不进 JSON 导出，整库备份自动包含。

## 里程碑

| 里程碑 | 内容 | 完成标志 |
|---|---|---|
| **M0 基线** | 分支与基线验证（已建 `feat/agent`） | `pnpm typecheck`、`pnpm test` 通过 |
| **M1 数据与设置** | 迁移 011、会话/消息仓储、Agent 设置项与 Key 脱敏 | 迁移/仓储/设置接口测试通过；`GET /api/settings` 不含 Key 明文 |
| **M2 模型与主循环** | 模型客户端、工具层、上下文预算、主循环（纯服务端） | 用假模型服务器 + 假仓库跑通：文本、工具调用、10 次上限、停止 |
| **M3 HTTP、SSE 与提议执行** | Agent 路由、运行注册与 SSE、中断恢复、`propose_update` 卡片回写 | 接口测试覆盖创建/发送/流/停止/重启中断/应用更新 |
| **M4 前端骨架** | Sider 入口、路由、设置区、未配置引导页 | 深链、前进后退、高亮、设置保存与测试连接可用 |
| **M5 前端对话与卡片** | 会话列表、消息流、工具步骤折叠、停止/重发、更新动作卡片 | 切换页面不中断流；动作卡片执行后回写四类结果并刷新清单 |
| **M6 收尾** | 日志与诊断脱敏、文档同步、全量校验、桌面冒烟 | 文档 §7 同步完成；typecheck/test/check:encoding/build 通过 |

## 可执行任务

### M1 数据层与设置

| ID | 任务 | 主要落点 | 验收 |
|---|---|---|---|
| T1.1 | 追加迁移 `011_agent`：`agent_sessions`、`agent_messages`（角色、种类、正文、工具信息、状态、时间）。支持工具步骤、提案卡片与回写结果、`stopped`/`interrupted` 状态 | `apps/server/src/db/migrations.ts` | 内存库与旧库升级通过；schema 指纹自动包含 011；不改已发布迁移 |
| T1.2 | 会话与消息仓储：增删改查、标题截断（首条用户消息约 24 字，可重命名）、按最近更新倒序、级联删消息 | 新增 `apps/server/src/repos/agent.ts`、`packages/core/src/agent.ts` | 仓储单测：排序、重命名、永久删除、级联 |
| T1.3 | 设置扩展：`agentBaseUrl`、`agentApiKey`、`agentModel`、`agentSharePaths`（默认 `true`）；读取侧校验与默认值 | `apps/server/src/lib/settings.ts` | 缺省值与非法值回退测试 |
| T1.4 | Key 保护：`GET /api/settings` 永不返回明文，只给「已配置」标记；`PATCH` 不传 Key 表示保留、空串表示清除、非空替换 | `apps/server/src/routes/settings.ts` | 接口测试：写入后 GET 无明文；不传 Key 时原 Key 保留 |
| T1.5 | 脱敏补强：确保 `agentApiKey` 被 `sanitizeValue` 与诊断包打码 | `apps/server/src/lib/app-log.ts`、`apps/server/src/lib/diagnostics-pack.ts` | 诊断包/日志单测：Key 不出现明文 |

### M2 模型客户端、工具与主循环

| ID | 任务 | 主要落点 | 验收 |
|---|---|---|---|
| T2.1 | OpenAI 兼容客户端：`/chat/completions`、`stream:true`、tools；解析文本与 `tool_calls` 增量；超时与 AbortSignal；错误分类（鉴权失败 / 模型名错误 / 不支持工具 / 网络 / 超时），不自动重试 | 新增 `apps/server/src/lib/agent/model.ts` | 本地假模型服务器单测：正常流、工具调用、各类错误、中止 |
| T2.2 | 隐私与路径处理：发送前剥离 remote URL 的 userinfo/token；`agentSharePaths=false` 时省略绝对路径；`scanDirs` 等设置永不发送 | 新增 `apps/server/src/lib/agent/privacy.ts` | 单测：带 token 的 URL、路径开关两种输出 |
| T2.3 | 仓库总表注入：未归档项目紧凑表（名称/分类/标签/attention/verdict/behind/ahead/checked_at/有无记录），超 200 行截断并注明总数；路径受开关控制 | `apps/server/src/lib/agent/context.ts` | 单测：字段、截断提示、路径开关 |
| T2.4 | 8 个工具：`list_projects`、`get_project`、`search_records`、`get_commits`、`read_readme`、`run_check`、`get_task_status`、`propose_update`；复用现有查询与任务能力 | 新增 `apps/server/src/lib/agent/tools.ts` | 每个工具单测；工具报错转为文本回给模型；不存在直接 git/pull 工具 |
| T2.5 | 上下文预算：按约 12 万字符从最新消息往前装，丢弃最旧并注明省略条数；单条工具结果约 8KB 截断，`read_readme` 最多 32KB | `apps/server/src/lib/agent/context.ts` | 单测：超长历史与超长工具结果 |
| T2.6 | 主循环：每轮注入系统提示与仓库总表；最多 10 次模型/工具往返；事件回调（文本增量、工具开始/结束、提案、结束/停止/错误） | 新增 `apps/server/src/lib/agent/loop.ts` | 单测：10 次上限停止并说明；停止后保留半截回复；工具失败不炸轮次 |

### M3 服务端接口与动作卡片

| ID | 任务 | 主要落点 | 验收 |
|---|---|---|---|
| T3.1 | 会话 API：列表、创建、重命名、删除、取消息 | 新增 `apps/server/src/routes/agent.ts`，在 `apps/server/src/app.ts` 注册；请求 schema 放 `packages/core/src/schemas.ts` | 接口测试：基本 CRUD |
| T3.2 | 发送消息与运行注册：`POST` 建用户消息并异步启动；同一会话同时只允许一轮，不同会话可并行 | `routes/agent.ts`、`lib/agent/runs.ts` | 接口测试：同会话重复发送被拒；跨会话并行 |
| T3.3 | SSE 事件流：参考 `updates.ts` 的 `reply.raw`、事件缓冲、cursor 回放、心跳 `tick`、CORS 头 | `routes/agent.ts` / 抽共享 SSE 小工具 | SSE 测试：文本、工具步骤、心跳、断线回放、结束帧 |
| T3.4 | 停止与重启恢复：停止立即中止模型请求与后续工具；半截回复保留并标「已停止」；启动时未完成回答标为「已中断」；工具发起的检查任务不随停止取消 | `lib/agent/runs.ts`、`app.ts` 启动钩子 | 单测/接口测试：停止、重启恢复归档 |
| T3.5 | `propose_update` 与卡片执行：提案经现有校验闸；持久化卡片；点击后复用现有 apply 逻辑，先校验 ids 并给出不可执行原因；任务结束后四类结果回写卡片 | `routes/agent.ts`、`routes/updates.ts` 重构、`repos/agent.ts` | 接口测试：不绕过闸；结果回写；不自动执行 |
| T3.6 | 测试连接接口：用当前或提交的配置发一次最小请求，只回报连通/鉴权失败/模型名错误等 | `routes/agent.ts`、`lib/agent/model.ts` | 假服务器测试：成功、401、404 模型名 |

### M4 前端导航、设置与引导

| ID | 任务 | 主要落点 | 验收 |
|---|---|---|---|
| T4.1 | Sider 增加「Agent」入口（高亮、`aria-label`） | `apps/web/src/layouts/Sider.tsx` | 组件测试：高亮 `/agent`、点击跳转 |
| T4.2 | 路由 `/agent` 与 `/agent/:sessionId`，保留现有工作区路由 | `apps/web/src/App.tsx` | 路由测试：深链与前进后退 |
| T4.3 | 设置新增 Agent 组：Base URL、API Key（已配置状态）、模型名、测试连接、发送本机路径开关 | `apps/web/src/features/settings/`、`SettingsDialog.tsx` | 组件测试与接口契约测试 |
| T4.4 | 未配置引导页：说明会联网、去设置配三项、「去设置」按钮；配好前禁发消息 | `apps/web/src/features/agent/` | 组件测试 |
| T4.5 | 查询键与 API 封装：会话/消息键加入 `queryKeys.ts`，调用走 `apiUrl()` | `apps/web/src/lib/queryKeys.ts`、`features/agent/queries.ts` | API 地址守卫测试覆盖新请求 |

### M5 前端对话界面与卡片

| ID | 任务 | 主要落点 | 验收 |
|---|---|---|---|
| T5.1 | Agent 页布局：会话列表栏 + 消息区 + 输入区；固定一屏、栏内滚动 | `features/agent/AgentPage.tsx`、`index.css` | 组件测试与视觉冒烟 |
| T5.2 | 会话管理：新建、切换、运行中指示、重命名、删除确认（永久） | `features/agent/SessionList.tsx` | 组件测试 |
| T5.3 | 流式连接管理：模块级运行状态 store，退页不中断、切回可续看；SSE 重连按 cursor 回放；运行中禁用发送只留「停止」 | `features/agent/agentStream.ts`、`store/agent.ts` | 单测：切换页面流不中断、停止、重连补帧 |
| T5.4 | 消息渲染：用户/助手正文（安全 Markdown）、工具步骤折叠行（工具名 + 关键参数，失败标红）、「已停止/已中断」标注与重发 | `features/agent/MessageList.tsx`、`ToolStepRow.tsx` | 组件测试 |
| T5.5 | 更新动作卡片：仓库列表 + 理由 + 「更新这 N 个」；执行中/四类结果回写展示；触发 `invalidateRepoState` 刷新清单 | `features/agent/UpdateProposalCard.tsx`、复用 `lib/invalidate.ts` | 组件测试 |
| T5.6 | 输入与错误呈现：模型/网络/超时/不支持工具错误如实显示，不自动重试；单会话运行冲突提示 | `features/agent/Composer.tsx` | 组件测试 |

### M6 日志、文档与验证

| ID | 任务 | 主要落点 | 验收 |
|---|---|---|---|
| T6.1 | 日志事件：会话创建/删除、模型调用耗时与成败、工具名、错误；不记 Key、不记完整请求体 | `apps/server/src/lib/app-log.ts` | 日志测试：敏感内容不落盘 |
| T6.2 | 诊断包补充：确认设置摘要按字段脱敏，不引入完整消息正文 | `apps/server/src/lib/diagnostics-pack.ts` | 诊断包测试 |
| T6.3 | 文档同步（AGENT.md §7）：补充联网边界、Agent 视图与交互约定、评审批次与验证边界 | `README.md`、`docs/软件定位.md`、`docs/DESIGN.md`、`docs/REVIEW.md` | 文档表述一致 |
| T6.4 | 全量验证与冒烟 | 根脚本 | `pnpm typecheck`、`pnpm test`、`pnpm check:encoding`、`pnpm build` 通过；桌面或浏览器冒烟走通配置 → 对话 → 工具步骤 → 提议 → 执行 |

## 依赖关系

- T1.1 → T1.2 → T3.1；T1.3/T1.4/T1.5 → T2.2/T3.6/T6.1。
- T2.1/T2.2/T2.3/T2.4/T2.5 → T2.6 → T3.2/T3.3/T3.4/T3.5。
- T3.1/T3.2/T3.3 → T5.3；T3.5/T3.6 → T5.5/T4.3。
- T4.1/T4.2/T4.3/T4.4 可与 M2/M3 并行（契约先行，先定 core schema 与 SSE 事件形状）。

## 关键风险与需提前定的细节

1. **SSE 传输形态**：沿用现有「POST 启动 + GET 事件流」模式（前端可用 `EventSource`，天然支持 cursor 回放与心跳）。
2. **提案结果回写**：在任务收尾处接回调或轮询终态，把 apply 任务的四类结果写回消息卡片；检查/更新任务仍归任务中心管理。
3. **Key 更新语义**：`GET /api/settings` 返回「已配置」布尔；`PATCH` 不传 Key 表示保留，空串表示清除。
4. **模型输出 Markdown 安全**：助手回复沿用 README 的 URL 策略与不可信内容处理，避免模型输出触发外链或图片加载。
5. **迁移与旧库**：011 只追加新表，不改旧表；启动时未完成回答标记「已中断」。
