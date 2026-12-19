# src-tauri —— Tauri 2 桌面壳

壳只管窗口、sidecar、数据根与两条壳能力；界面在 `apps/web`，API 在 `apps/server`（Node）。**当前只正式支持 Windows 便携版**
（`dist/git-nest-portable/`）；安装版未启用，macOS/Linux 未验证。定位/设计/评审见
[`软件定位`](../docs/软件定位.md)、[`DESIGN`](../docs/DESIGN.md)、[`REVIEW`](../docs/REVIEW.md)；日志与排查见 `DESIGN.md` §14 与根 README。

## 1. 架构与运行时布局

```
开发：Tauri(debug) ─ Vite 36378 + API 36379（beforeDevCommand: pnpm dev；debug 壳不拉 sidecar）
发布：git-nest.exe（内嵌前端）─拉起─ git-nest-server.exe（随包 Node 运行时）
        └─ binaries/node-resources/git-nest-server/index.mjs（服务本体）
             └─ node_modules/{better-sqlite3, bindings, file-uri-to-path}
数据根：<exe 目录>/git-nest-data/
```

便携产物 `dist/git-nest-portable/`：`git-nest.exe`、`git-nest-server.exe`、
`binaries/node-resources/git-nest-server/`（`index.mjs`、`run.cjs`、`node_modules/`）；`git-nest-data/` 首次启动创建、重装保留。

- 布局唯一描述 `scripts/lib/runtime-layout.mjs`（装配/冒烟共用，安装版复用）；`build-sidecar.mjs` 每次重建 `src-tauri/binaries/`。
- `externalBin` 落 exe 旁并去掉 `-<triple>`；`resources` 保留 glob 前缀（`binaries/node-resources/...`）；`launcher_path()` /
  `sidecar_exe_name()` 与 `tauri.conf.json`、布局脚本三处一致。

## 2. 数据根与运行时目录

**数据永远在 exe 旁**：`<exe 目录>/git-nest-data/`；`GIT_NEST_DATA_DIR` 是唯一显式覆盖。**没有退回系统目录那一档**——旧行为
（不可写就悄悄退 `%LOCALAPPDATA%`）已验证失败并放弃：数据跑偏，本机 WebView2 在 C 盘也建不起 environment。

- 可写探测 `probe_writable_dir` 真写文件再删；不能看权限位或 `create_dir_all`（已存在只读目录会假成功，ACL 拒绝常被属性面板掩盖）。
- 写不进就中止（`choose_data_root`，纯函数有 Rust 单测）：报错给三条出路；日志系统未起，故 stderr + 尽力写
  `<exe>/git-nest-startup-error.log`（再 `%TEMP%`）+ `rfd` 对话框 + panic（`panic_on_no_data_root`）。
- `WEBVIEW2_USER_DATA_FOLDER=<数据根>/EBWebView` 必须在**建窗前**设（`prepare_webview2_data_dir`）：本机默认 C 盘会
  `WindowsError(0x8000FFFF)`，换 D 盘（换**卷**）才正常（`%TEMP%` 也在 C 盘）；设失败记日志、回退默认。

```
<exe 目录>/git-nest-data/
  git-nest.db（+ -wal/-shm）  EBWebView/  logs/（壳 git-nest.log + 服务端日志）
  exports/  backups/  image-cache/  diagnostics/（诊断包；日志与诊断细节见 DESIGN §14）
```

DB/EBWebView/logs 由壳创建，其余服务端按需。开发态：debug 壳数据在 `src-tauri/target/debug/git-nest-data/`，API 用仓库
`data/git-nest.db`。安装：便携版是当前交付；NSIS 配 `installMode:"currentUser"`（落
`%LOCALAPPDATA%\git-nest\`）但未启用、未真装；MSI per-machine 默认 Program Files（只读，与 exe 旁数据冲突），不交付、启用前须先定数据根。

## 3. 环境变量

| 变量 | 谁读 | 作用 / 默认 |
|---|---|---|
| `GIT_NEST_DATA_DIR` | 壳 | 显式数据根（最高优先）；未设 = `<exe>/git-nest-data` |
| `GIT_NEST_DB` | 服务端 | 数据库路径；壳传 `path_for_child(<数据根>/git-nest.db)`；开发默认 `data/git-nest.db` |
| `GIT_NEST_PORT` | 服务端 | API 端口；壳传 `ports::API_PORT`；默认 36379 |
| `GIT_NEST_HOST` | 服务端 | 监听地址，默认 `127.0.0.1`；非回环会告警（无鉴权） |
| `GIT_NEST_CORS` | 服务端 | 允许来源；壳传 webview origin；开发默认 `http://localhost:36378` |
| `GIT_NEST_TAURI_ORIGIN` | 服务端 | webview 来源白名单；默认 `tauri://localhost,http://tauri.localhost,https://tauri.localhost` |
| `GIT_NEST_EXPORTS_DIR` / `GIT_NEST_BACKUPS_DIR` | 服务端 | 导出 / 备份目录；默认 `<DB 目录>/exports`、`/backups` |
| `GIT_NEST_API` | Vite | dev 代理目标；默认 `http://127.0.0.1:36379` |
| `GIT_NEST_PORTABLE_OUT` / `GIT_NEST_TARGET_TRIPLE` | `build-portable` | 便携输出 / 目标 triple；默认 `dist/git-nest-portable` / `rustc --print host-tuple` |

日志/诊断环境变量见 `DESIGN.md` §14 与根 README。

## 4. 构建、命令与验证

| 命令 | 做什么 |
|---|---|
| `pnpm desktop:gen` / `icons` | 生成 `src-tauri/gen/app.config.json`（`devUrl` 从 core 派生）/ 占位图标 |
| `pnpm desktop:sidecar` / `check` | 构建 sidecar 到 `src-tauri/binaries/` / `gen` + `sidecar` + `cargo check` |
| `pnpm desktop:dev` | 一条命令起 API + Vite + 窗口（`tauri dev`） |
| `pnpm desktop:release` / `portable` | release 构建（不装配、不作交付物）/ release + 装配便携目录（**当前交付**） |
| `pnpm desktop:build` | 安装器（MSI/NSIS），**当前不启用** |
| `node scripts/smoke-sidecar.mjs bin\|node [--no-native]` | sidecar 隔离冒烟（`--no-native` 反向对照；先 `desktop:sidecar`） |

另：`pnpm typecheck`、`pnpm test`、`cargo test --manifest-path src-tauri/Cargo.toml`、`pnpm check:encoding`。

- **dev**：`gen` → `sidecar` → `tauri dev`；`beforeDevCommand` 在项目根拉起 `pnpm dev`，退出时 Tauri 收掉。界面 Vite 36378（HMR）、
  服务 `pnpm dev`（壳不拉 sidecar）、DB 仓库 `data/git-nest.db`、壳数据 `target/debug/git-nest-data/`。debug 不拉 sidecar 但构建校验
  `externalBin`，`desktop:sidecar` 不能省；**不要同时另开 `pnpm dev`**（`strictPort` 报错）。
- **portable**：`desktop:release`（`--no-bundle`，前端由 `beforeBuildCommand` 内嵌）→ `build-portable.mjs`；只清理运行时、
  保留 `git-nest-data/`；不绕过 `beforeBuildCommand`；不能只拷 `git-nest.exe`。界面内嵌、壳拉 sidecar、DB 与壳数据都在 `<exe>/git-nest-data/`。
- `gen/app.config.json` 由 `build.rs` 与 `gen-tauri-dev-config.mjs` 从 core 生成，`tauri.conf.json` 刻意不写 `devUrl`；`icons/` 是占位图。
- 验收：`typecheck`/`test`/`cargo test` → `desktop:dev` 出窗口且关窗释放端口 → `desktop:portable` → 复制到临时目录只启动 `git-nest.exe`：
  数据在 exe 旁、日志有「已拉起 sidecar」、`/api/health` 为 `{"ok":true,"database":"ok"}`、关窗后 `git-nest-server.exe` 退出 → 冒烟
  `bin` 通过、`--no-native` 失败。

## 5. 单实例

`tauri-plugin-single-instance` 是 `lib.rs` 第一个注册的插件。第二实例在插件 `setup` 就退出：不建窗、不初始化日志、不拉 sidecar，
只把参数与工作目录交给已有实例；已有实例 `unminimize` → `show` → `set_focus` 主窗口（拿不到只记日志、不 panic）。锁按
`identifier`，便携版、`desktop:dev`、安装版共用：便携版还开着时 `desktop:dev` 会立刻退出并把窗口叫到前台。确认看已有实例日志的
启动/聚焦两行记录。边界：数据根探测在 `Builder` 之前，第二实例也会先探测，不可写时先弹启动失败框；不同 Windows 用户/会话互不影响。

## 6. 启动、窗口与前端接线

`run()`：定数据根（失败 `panic_on_no_data_root`）→ 注册单实例、日志（stderr + 数据根 `logs/git-nest.log`）、shell/dialog、两条命令 →
`setup` 设 WebView2 → **先拉 sidecar（仅 release）** → 建窗注入、看门狗 → `ExitRequested` 取走句柄并 kill（`kill(self)` 夺所有权，故用
`Mutex<Option<CommandChild>>` + `take()`）。

- **窗口在 Rust 建**（不写 `app.windows`）只为注入时机：`initialization_script` 在页面脚本前执行，避免 `setup` 里补 `eval` 与首屏请求
  赛跑。参数：`git-nest`、1280×840、最小 960×600、居中、可缩放、`decorations(false)`、白底。
- **首屏就绪**：壳先拉 sidecar 再建窗；前端 `main.tsx` 挂载 React 前用 `waitForApiReady()` 轮询 `/api/health`（最多 5s，间隔 150ms），
  避免首屏请求赶在 Node listen 之前失败（会闪错并在日志里留下假的 `api.network`）。等不到也照常挂载，让真实错误界面与上报说明问题。
- 无系统标题栏：拖动靠 `data-tauri-drag-region`，按钮由 `TitleBar.tsx` 画；`index.html` 纯 HTML/CSS 启动壳让 HTML 一到就能拖能关、不等
  React。**看门狗** `watch_title_bar` 等 15 秒内的 `app_mounted`（启动壳一次 + React 一次，幂等）；超时 `set_decorations(true)` 还回
  系统标题栏。
- **API 地址注入**：打包后无 Vite 代理，`/api` 会打到 webview 自己；壳注入
  `globalThis.__GIT_NEST_API_BASE__ = "http://127.0.0.1:<API_PORT>"`；前端拼接统一走 `apps/web/src/lib/api.ts` 的 `apiUrl()`
  （fetch/EventSource/图片），`apiUrl.guard.test.ts` + `apiUrl.scan.ts` 禁裸 `/api`；拿不到注入值退回相对路径；不经 IPC/ACL；不用
  构建期 `define` 钉端口。
- **打开目录**：`open_directory` 只接受绝对路径且 `is_dir()`，交 `open` crate，不放宽 shell open scope；自定义命令各需
  `permissions/*.toml` + capability `allow-*`，否则编译报 `Permission allow-xxx not found`。

## 7. 关窗与停服生命周期

入口两条、流程一条：标题栏关闭 → `requestAppClose()`；原生关窗（Alt+F4/任务栏）→ `onWindowCloseRequested` 先同步 `preventDefault()`
再走同一守卫。文件：`lib/appClose.ts`、`components/CloseGuard.tsx`、`lib/platform.ts`、`lib/lifecycle.ts`。

- 前端：读 `GET /api/activity`（读不到直接允许关闭）；无任务 → `POST /api/shutdown {cancelTasks:false}`、等 health 失败（约 4s）后垫
  200ms 关窗；有任务 → 只弹**一个**确认（「还有 N 个任务…」，仍要关闭/取消），确认后 `cancelTasks:true`、等 health 失败（约 10s）；
  失败/超时都放行，由 Rust 退出兜底。`appClose.ts` 防二次 close-requested 再被拦成死循环，并发/重复关窗只跑一次守卫。原生监听需
  `core:event:default`；Tauri 收尾需 `core:window:allow-destroy`（缺它监听能拦却关不掉）。
- 服务端（`POST /api/shutdown` 回 202 后异步；SIGINT/SIGTERM 同路径）：`stopAutoFetch` → 取消任务（排队项作废、正在跑的一项收尾；
  auto-fetch/scan/confirm 打标记）→ 等活动归零（上限 **8s**）→ **先 `db.close()` 再 `app.close()`** → 退出；幂等。顺序不能反：HTTP 一断
  health 失败，Rust 可能很快 kill sidecar，DB 必须先完成 WAL 收尾。scan/confirm 的 git 调用不可中断，只能等/超时。强杀/断电不在保证内；
  下次启动以落库事实为准。
- 验收以发布形态为准；开发态由 Tauri 托管 Vite/API、数据在 `data/`，不算本条约验收场景。

## 8. sidecar：产物、拉起与退出

选型 A（Node 作 sidecar 随包）已定；B（用户自己起服务）不算应用，C（Rust 重写）不做。`build-sidecar.mjs` 用 esbuild 打成 `index.mjs`，
拷 `better-sqlite3`（含 `.node`）/`bindings`/`file-uri-to-path`，把**构建机 Node** 复制为 `externalBin`；产物与
构建机同平台，跨平台需在对应平台构建。`run.cjs` 是薄引导；**壳实际传 `index.mjs`**，`run.cjs` 只有冒烟 `bin` 变体在用。

拉起（`spawn_api_server`，仅 release；debug 直接 `None`）：解析入口与 `git-nest-server.exe`（缺则记日志返回），经 `tauri-plugin-shell`
的 Rust API `sidecar("git-nest-server")` 启动，argv 为入口绝对路径，env 传 `GIT_NEST_PORT`、`GIT_NEST_CORS`（`webview_origin()`）、
`GIT_NEST_DB`（`path_for_child(<数据根>/git-nest.db)`）。持续排空 stdout/stderr 转进壳日志（管道满阻塞 Node；也留下 Node 报错），
`Terminated` 记退出码；走 Rust API 不需 `shell:allow-execute`。限制：API 端口固定 36379，被占只在日志见 `EADDRINUSE`、界面说连不上；
无就绪探测。冒烟复制到 `%TEMP%` 空目录、清 `NODE_PATH` 再跑（就地跑会命中仓库 `node_modules`，无鉴别力）。

## 9. 能力、CSP 与安全

`capabilities/main-window.json`（v2 默认全拒）只给：`core:window:default`、`allow-close/minimize/toggle-maximize/start-dragging/destroy`、
`core:event:default`、`dialog:allow-open`、`shell:allow-open`、`allow-app-mounted`、`allow-open-directory`。没有 fs、shell execute 或通用
shell scope；外链经 `ExternalLink` 确认后走 `plugin:shell|open`（只放行 http(s)/mailto/tel）；`shell` 插件本给 sidecar 用，只多开 open。

CSP（`tauri.conf.json`）：

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
font-src https://fonts.gstatic.com; img-src 'self' data: http://127.0.0.1:* http://localhost:*;
connect-src 'self' ipc: http://ipc.localhost http://localhost:* http://127.0.0.1:* ws://localhost:*
```

`script-src` 不放开 inline/eval；启动壳内联 `<script>` 由构建算 sha256（内联属性不算，故字体切 `all` 用脚本不用 `onload=`）；
`style-src` 的 `'unsafe-inline'` 是 React 内联 style 需要；`img-src` 的 localhost 通配给 logo 与 README 代理图 `/api/img`，**不放
`https:`**（绕开代理直连图床在 CSP 层失败）；`connect-src` 含 IPC、API 端口通配（`GIT_NEST_PORT` 可覆盖）与 dev `ws:`（`http:` 不匹配 `ws:`）。
（Google Fonts 是唯一第三方请求；更严可删链接与两条字体 CSP）

Origin/写闸：壳传 `GIT_NEST_CORS=webview_origin()`（Windows `http://tauri.localhost`，其余 `tauri://localhost`），服务端还认 `tauriOrigins`
三种；带 Origin 的非白名单写请求 403；CORS `methods` 列全（默认只有 GET/HEAD/POST）；SSE 写 `reply.raw` 时按同一白名单补头（`origins.ts`）；
服务端默认只听 `127.0.0.1`，`GIT_NEST_HOST` 非回环告警。其余见 `DESIGN.md` §9。

## 10. 避坑清单

1. **数据根与 WebView2**：数据永远 exe 旁，`GIT_NEST_DATA_DIR` 只作逃生口，不可写就中止（探测要真写文件）；建窗前设 `WEBVIEW2_USER_DATA_FOLDER`，C 盘失败时换的是**卷**（`%TEMP%` 也在 C 盘）。（`choose_data_root`/`prepare_webview2_data_dir`）
2. **日志与 sidecar**：release 没有控制台：日志落盘、sidecar 输出排空并转发（管道满会卡死）、早期死路弹框并写 `git-nest-startup-error.log`；退出不杀子进程留 `EADDRINUSE`，句柄 `Mutex<Option<CommandChild>>`，`ExitRequested` 里 `take()` 后 kill。（`run()`、`spawn_sidecar`、`ApiServer`）
3. **`\\?\` 路径**：`resource_dir()` 可能给 verbatim 路径，Node 拆成 `D:` 报 `EISDIR`；跨进程路径一律 `path_for_child()`，UNC/大小写要认。（`strip_verbatim_prefix`）
4. **资源落点**：`resources` 保留 glob 前缀、`externalBin` 剥三元组后缀；布局看打包器清单（`wix/x64/main.wxs`），别从 `--no-bundle` 暂存目录推断。（`launcher_path`、`tauri.conf.json`）
5. **CORS/Origin**：写方法预检、webview 来源、SSE 头三处最易漏；SSE 与普通接口共用 `allowedOrigins()`；另加跨站写闸。（`app.ts`、`origins.ts`）
6. **API 地址**：前端 `apiUrl()` + 源码闸门；壳用 `initialization_script` 在页面脚本前注入；别构建期钉端口或 `setup` 里补 `eval`。（`create_main_window`、`api.ts`）
7. **CSP**：端口通配 + `ws:`、`img-src` 不放 `https:`、内联脚本靠 hash、别用内联 `onload`；按实际加载写。（`tauri.conf.json`、`index.html`）
8. **开发入口与单实例**：`beforeDevCommand` 在项目根执行；debug 不拉 sidecar 但构建校验仍在；不要同时开第二个 `pnpm dev`；退出清理走产品关窗路径（`taskkill` 不能替代）；重复启动只聚焦窗口（§5）。（`package.json`、`appClose.ts`）
9. **便携装配**：不信任 `target/release`；显式装配、保留数据、源/落点常量分开；不绕过 `beforeBuildCommand`；交付前复制到临时目录单 exe 跑。（`build-portable.mjs`、`runtime-layout.mjs`）
10. **长路径/编码/ACL**：Windows 路径超约 260 字符 git 进不去（`path_too_long`，移浅目录或开 `LongPathsEnabled`）；中文写坏混入 U+FFFD，提交前 `pnpm check:encoding`；ACL 判据见第 1 条。（`git/errors.ts`）
11. **验证纪律**：冒烟复刻安装布局与路径来源并带反向对照；只看本次新增日志；对照只差一个变量；先最小复现。（`smoke-sidecar.mjs`）

## 11. 故障排查

- 启动失败/点了没反应：看 `<数据根>/logs/git-nest.log` 与 `<exe>/git-nest-startup-error.log`；日志与诊断包见 `DESIGN.md` §14 与根 README。
- 界面空/连不上后端：确认 `git-nest-data/logs/` 有本次新增日志、同目录有 `git-nest-server.exe` 与 `binaries/node-resources/git-nest-server/index.mjs`；搜「已拉起 sidecar」「sidecar 退出」「EADDRINUSE」「未收到前端的存活上报」；`curl http://127.0.0.1:36379/api/health` 应为 `{"ok":true,"database":"ok"}`；出现 `incoming request` = 前端打到了 sidecar。
- 关闭残留看日志末尾「正在关掉 sidecar」「sidecar 退出」；schema 看 `GET /api/schema`。
- 所有仓库瞬间报 `cannot open '.git/FETCH_HEAD': Permission denied`：先确认不是把便携版放在代码工作区/沙箱受限目录里运行（子进程 git 能读不能写仓库）；把整个应用目录移到普通可写位置再试。可用终端 `git fetch` 做对照；日志 `app.log` 的 `sync.error` 会记下原始错误。

## 12. 验证边界

- 已验证：Windows 便携版（临时目录单 exe 启动、数据在 exe 旁、关窗 sidecar 退出）、`desktop:dev`、sidecar 冒烟与反向对照、Rust 单测。
- 未验证：真实 NSIS/MSI 安装卸载（安装版未启用）、MSI 数据根冲突、macOS/Linux 未构建（webview origin/Node 运行时/原生模块均平台相关）；跨平台打包、签名、自动更新不做。
- 限制：发布形态 API 端口固定、无就绪探测/换端口（被占只在日志见 `EADDRINUSE`）；`run.cjs` 与壳入口 `index.mjs` 有文档层差异（§8）。

## 13. 目录与代码位置

`build.rs` 端口常量 + `gen/app.config.json`；`src/main.rs` → `lib::run()`；`src/lib.rs` 壳组装（数据根/WebView2、单实例、建窗注入、看门狗、sidecar、关停）；`capabilities/main-window.json` + `permissions/*.toml` 权限；`tauri.conf.json` CSP/externalBin/resources/NSIS；`Cargo.toml` 依赖；`scripts/` gen、build-sidecar/portable、smoke、runtime-layout；`gen/`、`binaries/`（gitignore）、`icons/`。
