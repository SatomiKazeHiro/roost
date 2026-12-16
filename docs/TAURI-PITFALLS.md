# 桌面壳避坑指南（Tauri 2 + 本机 HTTP 服务 + 静态前端）

适用形态：界面是打包进二进制的静态前端，数据与逻辑在本机 HTTP 服务里（Node 等
sidecar 进程），Tauri/Rust 只当壳。这份文件是**事故清单**，不是教程——每条先给
能拿去搜索的报错原文，再说根因与怎么躲。与具体项目无关，动工前扫一遍即可。

## 总原则（一条顶半份清单）

**这类架构的坑几乎只在打包/安装形态下现形。** dev 形态自带三样"假的便利"：
dev-server 代理（前端不用知道 API 在哪）、同源（没有跨源预检）、仓库里的
node_modules（依赖怎么都解析得到）。打包后三样全没。所以：

- 验证分三层，别混用：**dev**（手感/HMR，测不到壳）；**便携版 / 安装层**（sidecar、
  注入、CSP、数据落点、关窗清理都在这层测）；**真装一次**留到最后，它额外验的只有
  打包器本身和文件落点规则。
  - **别拿 `target/release/<app>.exe` 当交付物**：它可能是旧构建、缺 sidecar，或夹着
    build 缓存。本仓库现在以显式装配的便携目录（`dist/git-nest-portable/`）作为当前
    交付/验证对象；`target/release` 只是构建中间态（§14）。
  - 便携版与未来安装版共用同一套运行时布局；差别只在安装位置与数据根策略。装配脚本、
    安装器、冒烟测试都应复用同一份布局描述，别各自发明一套。
- 前端是**编译期内嵌**进二进制的：优先让 `beforeBuildCommand`（`tauri.conf.json`）负责
  build 前端；脚本里重复写一遍既慢又容易绕过。别拿旧的 `apps/web/dist` 当界面。
- 开发入口也可以是一条命令：用 `beforeDevCommand` 让 Tauri 托管 dev server；但它不是
  "什么都会帮你起"——sidecar 的构建校验、端口冲突、退出清理仍要处理（§13）。

---

## 一、启动就死 / 数据放哪

### 1. WebView2 用户数据目录落 C 盘 → 建窗即闪退

**症状**：`Failed to setup app: ... failed to create webview: WebView2 error:
WindowsError(HRESULT(0x8000FFFF), "灾难性故障")`，exit code 101，窗口一闪就没。
（同一条死路在不同会话里也可能报 `拒绝访问 (os error 5)`——别被带偏。）

**根因**：Tauri 在 Windows 上把 webview 用户数据目录强制设为
`%LOCALAPPDATA%\<identifier>`（C 盘）。某些机器上 C 盘被安全软件/权限策略拦截，
environment 建不起来；同一目录放另一块盘（D:）就完全正常。和「运行时没装/坏了」
无关，别往那边查。

**躲法**：

- 建窗**之前** `std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", …)` 指到你能控制的
  位置（WebView2 只在建 environment 那一刻读它，没有别的传参入口）。
- 探测目录可写的判据是**真的写一个文件再删**，不是看权限位、也不是看
  `create_dir_all` 成不成（目录已存在但只读时它会成功返回）。
- 数据目录策略先定死再写代码：安装目录（Program Files）对普通用户**只读**；
  「不可写就悄悄退回别处」是坑（数据跑到用户没指定的地方）。写不进就**大声失败**，
  报错里给出可操作的出路。
- 安装器选 NSIS `installMode = "currentUser"`（本机构建脚本实际装到可写的
  `%LOCALAPPDATA%\git-nest`，不弹 UAC）；MSI 没有每用户选项，只能装 Program Files。
- 排查模板：同一程序，数据目录分别指到 C 盘与 D 盘各跑一次，立刻见分晓。

### 2. 启动失败时用户"点了没反应"

**症状**：双击启动，什么都没发生。

**根因**：Windows release 没有控制台（`windows_subsystem = "windows"`），
`eprintln!` 全蒸发。

**躲法**：日志**落盘**（tauri-plugin-log，文件跟着数据目录走，sidecar 的输出也
转发进去）；webview 建出来之前的死路（如数据目录不可用）除落盘外再弹一个**系统
对话框**（此刻 tauri 的 dialog 插件指望不上，用 rfd 这类纯系统对话框）。

---

## 二、壳与子进程（sidecar）

### 3. `\\?\` verbatim 路径害死 Node

**症状**：装出来的应用永远「后端没启动」；日志里
`Error: EISDIR: illegal operation on a directory, lstat 'D:'`，sidecar 退出码 1。

**根因**：Tauri 的 `resource_dir()` 在 Windows 上可能给出 `\\?\D:\...` 扩展长度
路径。Rust 没事，**Node 解析主模块时把它拆成 `D:`** 然后崩。

**躲法**：所有跨进程边界的路径（入口脚本、传给子进程的数据库路径、cwd）统一过
一个剥前缀函数；两种形态都要认：`\\?\D:\x` → `D:\x`，
`\\?\UNC\server\share\x` → `\\server\share\x`。给这个函数写单测，并带一条
「拿文件当目录必须失败」的反向验证。

### 4. 资源的安装落点跟你推断的不一样

**症状**：「没找到 xxx 文件——多半是打包时漏了 resources」。

**根因**：`bundle.resources` 的 glob **保留完整目录结构、不剥前缀**
（`binaries/foo/**/*` 装出来是 `<resource_dir>/binaries/foo/...`）；
而 `externalBin` 是另一套规则（剥掉 `-<target-triple>` 后缀、落在 exe 旁边）。
`--no-bundle` 的暂存目录形状有迷惑性，看它推断会推错。

**躲法**：验「装出来长什么样」看打包器生成的**权威清单**（Windows：
`target/release/wix/x64/main.wxs`；NSIS 同理看它的脚本），别靠推断。

### 5. sidecar 的输出没人读 → 服务"莫名其妙卡住"

**根因**：子进程 stdout/stderr 管道缓冲区满，进程阻塞在写日志上。

**躲法**：spawn 后必须有任务持续排空两个流并转发进壳的日志（顺带解决
「子进程的报错在双击启动时看不到」）。

### 6. 退出不杀子进程 → 下次启动 EADDRINUSE

**躲法**：`RunEvent::ExitRequested` 里统一杀；句柄用 `Mutex<Option<_>>` 装
（`kill(self)` 夺所有权，State 只给共享引用）。同类：服务端口写死时，被占只会
表现为「连不上后端」，EADDRINUSE 只在日志里——要么支持换端口（并同步改注入
前端的基地址），要么文档写明。

---

## 三、前端 ↔ 本机服务（这层全是"dev 看不见"的坑）

### 7. CORS 预检只放了读，写全挂

**症状**：读和 POST 正常，**只有** PATCH/PUT/DELETE 报 `net::ERR_FAILED`，
界面只说「连不上后端」。

**根因**：CORS 中间件默认 `methods` 通常只有 `GET,HEAD,POST`（@fastify/cors 就是），
不会因为你注册了 PATCH 路由自动放开。dev 走代理是同源、没有预检，**浏览器里开发
永远看不见**。

**躲法**：`methods` 显式列全；origin 白名单加上壳的页面来源（Windows 打包形态是
`http://tauri.localhost`，macOS/Linux 是 `tauri://localhost`——不覆盖连**读**都
被拦）；SSE 端点若往 `reply.raw` 手写头部，它拿不到 CORS 插件的头，要和白名单读
同一份清单。

### 8. 前端不知道 API 在哪

**症状**：打包后界面整个是空的，dev 全正常。

**根因**：`fetch('/api/...')` 是相对路径，dev 靠代理转发；打包后没有代理，
`/api` 打到 webview 自己的 origin。

**躲法**：
- 前端**一处收口**拼地址（一个 `apiUrl()` 函数），并加一条**机器闸门**：扫源码，
  裸 `/api` 字面量只许出现在收口文件里（漏一处的后果是静默的；闸门要自带
  「故意写坏的样本必须被抓到」的正对照）。EventSource/SSE 调用点最容易漏。
- 基地址由壳用 `initialization_script` 在**页面任何脚本之前**注入全局变量；
  页面拿不到注入值就退回相对路径（浏览器行为不变），注入值坏掉也一律退回。
- **别**用构建期 define 钉死端口：端口可被环境变量覆盖，钉死会制造「服务在新
  端口、前端打旧端口」且报错不提端口。

### 9. CSP 把请求/热更新挡了

**躲法**：`connect-src` 里 API 端口写**通配**（`http://127.0.0.1:*`），别钉死
（端口可覆盖，钉死会让「改端口」和「CSP 拦住」同时发生且不报原因）；
`http:` **不匹配** `ws:`——dev 的 HMR 走 websocket，不写 `ws://localhost:*`
热更新静默失效。CSP 每条都按应用**实际**加载的东西写，别抄模板多放宽。

---

## 四、工程方法（这批坑在"怎么验证"上）

### 10. 冒烟复刻错了形状 = 白测

两次真实教训：
- 隔离冒烟用 `%TEMP%` 下自拼的普通路径，全绿；真实安装形态给的是 verbatim
  路径——**两者恰好差在最要命的那一处**（坑 3）。
- 排查时「换到 `%TEMP%` 也没用」的结论是错的：`%TEMP%` 也在 C 盘，与对照组
  没分开变量（坑 1）。**对照实验的两组要真的只差一个变量。**

**躲法**：冒烟复刻**安装后的目录布局与路径来源**（不只是文件内容）；必须带一条
**反向对照**（抽掉随包依赖、应当失败的那条）——否则就地跑必然命中仓库根的
node_modules，"绿"什么都证明不了。

### 11. 依赖与路径的隐形假设

- workspace 软链包（`workspace:*`）打进 sidecar 必须**内联**（esbuild `--bundle`），
  运行时解析不到软链。
- 原生模块（better-sqlite3 等）保持 external，`.node` 随包拷。
- 拿传递依赖（"tsx 依赖了 esbuild 所以我能用"）当正式构建脚本 = 定时炸弹，
  转正时显式声明。
- 打包后一定会变的值（数据库路径、CORS origin、端口），dev 期就留环境变量接缝，
  别等打包时才缝。
- 配置常量只有一个来源：端口这种数，Rust 侧用 build.rs 从前端的源文件生成，
  抄成两份的后果是悄悄不一致。

### 12. 排查纪律

- **先最小复现再下结论**：一个 30 行的 wry/tao example（裸 WebView2 开窗）就能把
  「壳/代码的问题」与「机器/运行时的问题」分开——这次就是靠它把 0x8000FFFF 从
  「安全软件」「运行时坏了」一路缩到「显式数据目录 + C 盘」这个组合。
- 别顺手 `cargo clean`：全量重编十几分钟起，排查期用增量实验。
- 报错原文要读全：`os error 5` 与 `0x8000FFFF` 是同一条死路在不同会话的两种说法，
  只凭一个样本会建错假设。
- **验证“启动成功”只看本次新增的日志**：旧日志里已经有 `app_mounted` / `incoming request`，
  直接 `tail` 会让测试“瞬间成功”（本轮踩过一次）。先记旧行数/时间戳，再看新增行。
- **验证“退出清理”走产品关窗路径**（如 `CloseMainWindow`）：`taskkill /T /F` 只证明
  进程能被杀，不证明 Tauri 会收掉 `beforeDevCommand` / sidecar；两者结论不能互相替代。

---

## 五、开发入口合并与便携版装配（2026-12-16 增补）

本节来自本仓库把「两个终端（`pnpm dev` + `desktop:dev`）」收成一条命令、并把 release
产物装配成便携目录的实践。命令名以本仓库为例，机制适用于同类「Tauri 壳 + 本机 HTTP 服务」。

### 13. 一条命令开发：用 `beforeDevCommand` 托管 dev server

**方案**

- 在 `src-tauri/tauri.conf.json` 的 `build` 里写 `beforeDevCommand: "pnpm dev"`：
  `tauri dev` 在**项目根**执行它，等 `devUrl` 就绪后再编译/开窗；关窗退出时由 Tauri
  收掉 dev 子进程。
- 只有**端口相关**的 `devUrl` 留给生成配置（`build.rs` 与 `gen-tauri-dev-config.mjs`
  同源生成）；`beforeDevCommand` 不依赖端口，放静态配置，**不要复制进两份生成器**。
- debug 壳不拉 sidecar：API 由 `pnpm dev` 提供，`/api` 走 Vite 代理。
- 浏览器/API 调试仍可单独 `pnpm dev`；它不是主开发入口，但保留即可。

**坑**

1. **“debug 不拉 sidecar，所以 dev 不用构建 sidecar”是错的。**
   运行时不拉 ≠ 构建不需要：`tauri dev` 在构建阶段会校验 `externalBin` 存在；
   `src-tauri/binaries/` 是 gitignored 的生成物，新克隆必缺。本仓库的 `desktop:dev`
   因此仍先跑 `desktop:sidecar`——它是**构建前置**，不是运行时依赖。删掉它，
   新环境会在编译阶段报 `resource path ... doesn't exist`（SIDECAR.md 已记录）。
2. **Tauri 报 `Waiting for your frontend dev server to start on http://localhost:36378/...`，
   但 Vite 进程明明在。**（本轮观察到 2 次，**未复现，根因未确认**）
   - 现象：`apps/web dev$ vite` 进程存活，API 36379 已监听，但 36378 不监听；`err` 一直刷等待。
   - 排查时未见可归因因素：端口没被占；单独 `pnpm dev` / `pnpm dev:web` 均 762–1395ms
     内就绪；把 Tauri hook 的环境变量（`ELECTRON_RUN_AS_NODE=1`、`NODE_PATH` 指向 CLI
     依赖、`TAURI_ENV_*`、`TAURI_CONFIG`、`PNPM_PACKAGE_NAME` 等）在 Tauri 外模拟，
     通常正常（全量 env 那一轮也偶然复现过一次，重跑恢复）；清掉
     `apps/web/node_modules/.vite` 冷缓存后也能正常起（总耗时 23.7s，含 Rust 重编）。
   - 之后 Vite 本身稳定在约 1.3s 就绪（连续 3 次；冷缓存 1 次也正常）。
   - **不要据此直接改 `beforeDevCommand` 或加超时**；若再遇到，先抓进程树/端口/单跑对比，
     并把当时环境与日志留档。可能只是本机瞬态（安全软件/进程启动），但**没有证据**，
     别把它写成结论。
3. **不要在 `desktop:dev` 运行时另开一个 `pnpm dev`**：36378/36379 会冲突，Vite 的
   `strictPort` 直接报错，Tauri 则可能一直等。文档要把“只开一条”说清。
4. **首次启动慢不是卡死**：改了 `tauri.conf.json` 会触发 Rust 重编，本仓库实测首次/改配置后
   约 24–50s（视增量编译），热启动 5–6s。先看 `err` 里是否还在 `Compiling`，别把编译当挂起。
5. **关窗清理要实测**：本轮 `CloseMainWindow` 后 API/Vite 子进程与端口全部释放；
   用 `taskkill /T /F` 验证只能证明“能杀”，不能证明 Tauri 的退出清理路径。
6. **hook 的 CWD 是项目根**（本轮用 hook 打印环境确认 `CWD=...\git-nest`），不是
   `src-tauri/` 也不是 `src-tauri/gen/`。所以 `pnpm dev`、`pnpm -C apps/web build`
   这类相对根目录的命令能直接跑；如果换到生成配置所在目录执行，会找不到 workspace。

### 14. 便携版装配：显式产物，不信任 target/release

**方案**

- 单一布局描述（本仓库 `scripts/lib/runtime-layout.mjs`）描述「exe + sidecar 运行时 +
  `binaries/node-resources/git-nest-server/**`」；便携装配（`scripts/build-portable.mjs`）、
  sidecar 冒烟测试共用这份描述。**未来安装版复用同一布局**，只换安装位置与数据根策略。
- 发布入口是 `pnpm desktop:portable`：构建（`beforeBuildCommand` 负责前端，`desktop:sidecar`
  负责 sidecar）→ 装配 `dist/git-nest-portable/` → 写一份 `README.txt`。
- 装配只替换自己负责的运行时文件，**保留已有的 `git-nest-data/`**；不把用户数据当构建垃圾。
- 验收方式：把便携目录**复制到临时位置**，只启动 `<app>.exe`；确认 sidecar 自动拉起、
  `/api/health` 通、数据目录建在 exe 旁、关窗后 sidecar 退出。不要在构建输出目录里直接跑，
  免得数据/缓存混进交付物。

**坑**

1. **相对布局常量不能同时当“源路径”和“落点路径”。**
   落点是 `<app>/binaries/node-resources/git-nest-server`，源是
   `<repo>/src-tauri/binaries/node-resources/git-nest-server`；直接复用同一常量会拼出
   `src-tauri/binaries/binaries/...`，装配时报“缺少发布产物”。源/落点分开命名。
2. **`target/release` 不可信。** 本轮开工时它里面有 `git-nest.exe`、有旧日志，却没有
   `git-nest-server.exe`（旧日志证明它曾经存在）；直接双击缺少 sidecar。重新构建后它才
   补齐。无论旧目录看起来多完整，交付前都以**显式装配目录 + 临时目录单 exe 验证**为准。
3. **`tauri build --no-bundle` 的暂存目录 ≠ 可交付便携包。** 它可能夹带旧构建/缺 sidecar，
   资源落点也跟最终布局有历史差异。`--no-bundle` 用来产构建产物即可，交付目录由装配脚本生成。
4. **改名/落点两套规则别搞混**：`externalBin` 在交付目录会去掉 `-<target-triple>`
   （`git-nest-server.exe`），`resources` 保留 `binaries/...` 前缀。装配脚本必须与 Rust 的
   `sidecar_exe_name()` / `launcher_path()` 一致；sidecar 冒烟测试也要按真实布局摆，否则白测。
5. **不要绕过 `beforeBuildCommand`。** 本轮把脚本里重复的 `pnpm -C apps/web build` 删掉，
   由 Tauri 统一跑 `beforeBuildCommand`；构建日志确认它真的执行了。若配置被绕过/删掉，
   会把旧 `apps/web/dist` 嵌进去，表现为“界面改了没生效”。
6. **不是 `target/release` 里的每个文件都要进便携包。** 本轮验证只带 exe + sidecar 运行时 +
   resources 即可启动（`git_nest_lib.dll`、`resources/icon.ico` 未进便携目录）；别盲拷整个
   target/release（会带 build 产物/缓存）。以运行时实际需要为准，并以单 exe 冒烟确认。
7. **数据与构建分离**：`git-nest-data/`、`data/git-nest.db` 不是构建产物；便携目录首次启动
   才创建数据。装配脚本既不能打包它们，也不能清理它们。

### 15. 本轮的验证顺序（可复用）

1. `pnpm typecheck` + `pnpm test`（本轮 87 文件 / 877 用例全绿）。
2. `pnpm desktop:dev`：一条命令看到 API + Vite + `已建主窗口` + `app_mounted`；关窗后端口释放。
3. `pnpm desktop:portable`：看到 `beforeBuildCommand`、`Built application`、`[portable] 输出`。
4. 便携目录复制到 `%TEMP%`，只启动 exe：`已拉起 sidecar` + `/api/health` + `/api/projects`
   + `git-nest-data/` 在 exe 旁。
5. `CloseMainWindow`：`git-nest-server.exe` 退出、无残留；最后才考虑 `taskkill` 兜底。

> 本轮搭建/装配范围内唯一未定位项：§13 坑 2 的“Vite 进程在但 36378 未监听”（2 次后未再复现）。
> 其余结论都有运行验证或构建日志支撑。

---

## 动工前 30 秒清单

1. 数据根策略定死（放哪 / 写不进怎么办 / 安装到哪 / 安装器 per-user）；
2. `WEBVIEW2_USER_DATA_FOLDER` 建窗前设好，可写探测 = 真写文件；
3. 跨进程路径统一剥 `\\?\`（带单测）；
4. CORS `methods` 列全 + origin 白名单含壳的来源 + SSE 头部同源清单；
5. 前端 API 地址一处收口 + 壳注入基地址 + 源码闸门（含正对照）；
6. CSP `connect-src` 端口通配 + 补 `ws:`；
7. sidecar：排空输出并落盘、退出杀进程、日志文件跟数据目录走；
8. 三层验证跑通，冒烟复刻安装后布局 + 带反向对照。
9. 开发入口若合并成一条命令：`beforeDevCommand` 托管 dev server；sidecar 构建前置不能省；
   不要同时开第二个 dev server；关窗清理用产品关窗路径验证。
10. 交付走显式装配（便携/安装布局共用一份描述）；不把 `target/release` 旧目录当交付物；
    单 exe 在临时目录验证，数据在 exe 旁、关窗无残留。
11. 验证日志看**本次新增**（行数/时间戳）；`taskkill` 不等于关窗清理。
