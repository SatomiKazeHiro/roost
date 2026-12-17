# src-tauri —— Tauri 2 桌面壳

这一层是壳，不是应用本体。界面在 `apps/web`，API 在 `apps/server`（Node）。

## 现在能做什么

| 命令 | 作用 | 前置 |
|---|---|---|
| `pnpm desktop:gen` | 从 `packages/core` 生成 `gen/app.config.json`（`devUrl` 在那里，端口只有 core 一份定义） | 无 |
| `pnpm desktop:icons` | 生成占位图标（已存在则跳过，`--force` 覆盖） | 无 |
| `pnpm desktop:sidecar` | 把 `apps/server` 打成可分发的 sidecar 产物 | 无 |
| `pnpm desktop:check` | `cargo check`（壳能不能编译） | Rust 工具链 |
| `pnpm desktop:dev` | **一条命令**：Tauri 通过 `beforeDevCommand` 拉起 API + Vite，再开窗口 | Rust 工具链 |
| `pnpm desktop:release` | 编 release（不装配便携目录，不作为交付物） | 无 |
| `pnpm desktop:portable` | 编 release + 装配便携目录 → `dist/git-nest-portable/`（**当前发布形态**） | 无 |
| `pnpm desktop:build` | Tauri 安装器（MSI/NSIS）；**当前不启用**，留给未来安装版 | 无 |

### 人能看见的那一步

```bash
pnpm desktop:dev
```

应该看到：一个标题为 `git-nest` 的窗口（1280×840，居中）打开，里面是**真实界面**
（左栏分类、项目列表、顶部标题栏），和你在浏览器里看到的一样。
这一条命令会由 Tauri 自动拉起 `pnpm dev`（API 36379 + Vite 36378），debug 壳不拉 sidecar；
Ctrl+C 或关窗退出时，Tauri 负责收掉 dev 子进程。

只想在浏览器/API 层调试时，仍可单独 `pnpm dev`（打开 http://localhost:36378），但这不是主要开发方式。
不要在 `desktop:dev` 运行时另开一个 `pnpm dev`（会抢 36378/36379，`strictPort` 直接报错）。

### 单实例：第二次启动只把已有窗口叫出来

同一 Windows 用户会话里只允许一个 git-nest 在跑（`tauri-plugin-single-instance`，`lib.rs` 里
**第一个注册**的插件）：

- 再次双击 `git-nest.exe`（或开始菜单快捷方式）：第二个进程**不建窗、不初始化日志、不拉
  sidecar**，只把参数与工作目录交给已有实例，然后立刻退出；
- 已有实例收到后把主窗口 `unminimize` → `show` → `set_focus`：最小化的窗口会还原并到前台；
- 拿不到主窗口（比如用户刚好把窗关了）只记日志、不 panic——不会弹出第二个窗口，也不会
  起第二个 sidecar。

怎么确认它生效：看**已有实例**的 `<数据根>\logs\git-nest.log`：

```
收到第二个实例的启动请求（参数 …，工作目录 …）：显示并聚焦已有主窗口
已把已有主窗口显示并聚焦
```

第二个实例自己不写日志（它没走到日志插件）；进程列表里应该始终只有一组
`git-nest.exe` + `git-nest-server.exe`。

**判定依据是 `tauri.conf.json` 的 `identifier`（`dev.git-nest.desktop`），不是 exe 路径**：

- 同一用户会话内，便携版、`desktop:dev` 起的 debug 壳、未来的安装版**共享同一个单实例锁**，
  即使 exe 在不同目录、版本不同也一样（没有开 `semver` feature）。
- 所以开发时如果 `dist/git-nest-portable/git-nest.exe` 或安装版还开着，再跑 `pnpm desktop:dev`
  会立刻退出并把那个窗口叫到前台——先关掉已运行的实例再开 dev。
- 不同 Windows 用户/会话之间互不影响（命名互斥量是会话级的）。

已知边界：数据根探测在 `tauri::Builder` 之前就会跑（见下文），所以第二个实例也会先做一次
可写探测；正常情况（数据根可写）无副作用。若数据根**不可写**，第二实例会先弹出启动失败
对话框，而不是去聚焦已有窗口。

### 便携版（当前发布形态，直接双击就运行）

```bash
pnpm desktop:portable
# 然后直接跑（或把整个目录拷走）：
dist\git-nest-portable\git-nest.exe
```

**这一份目录就是当前交付物**：`git-nest.exe` + `git-nest-server.exe`（随包 Node 运行时）+
`binaries/node-resources/**`（服务本体与原生模块）。布局由 `scripts/lib/runtime-layout.mjs`
描述、`scripts/build-portable.mjs` 装配；它与 Tauri 安装器使用的运行时布局一致，**未来安装版
不需要另写一套运行时**，差别只在安装位置与数据根策略。当前不默认发 MSI/NSIS。

重新构建便携目录时，`dist/git-nest-portable/git-nest-data/`（如果你已经拿它跑过）会被保留；
构建脚本只替换自己负责的运行时文件。

release 档与 dev 档的**关键区别**（这也是必须单独测它的原因）：

| | dev（`desktop:dev`） | release（`desktop:portable` 产物） |
|---|---|---|
| 界面从哪来 | vite（36378，有 HMR） | **编译期内嵌**进二进制（不需要 `pnpm dev`） |
| 服务谁提供 | `pnpm dev`（壳**不拉** sidecar） | **壳自己拉 sidecar** |
| 数据放哪 | API 的 `data/git-nest.db`；壳的 WebView 数据在 `target/debug/git-nest-data/` | `dist/git-nest-portable/git-nest-data/` |
| 日志 | `target/debug/…/logs/git-nest.log` | `dist/git-nest-portable/…/logs/git-nest.log` |

**注意界面是编译期内嵌的**：`tauri.conf.json` 的 `beforeBuildCommand` 会在构建前执行
`pnpm -C apps/web build`；不要绕过 Tauri 构建、也不要拿旧的 `apps/web/dist` 当界面。
如果改了界面却在 release 里没生效，先查 `beforeBuildCommand` 是否还在。

**最快判据（不用盯屏幕）**：

```powershell
Get-Content dist\git-nest-portable\git-nest-data\logs\git-nest.log -Tail 30
```

有 `incoming request`（跟着一条 `request completed` + `statusCode:200`）= **前端真的
打到了 sidecar**，整条链路通了。没有它、或看到 sidecar 退出/端口占用，就是那条路断了。
这比「看窗口里有没有内容」快得多，也不需要人看。

### 三层的分工（别混用）

| 改什么 | 用哪条 | 代价 | 测不到什么 |
|---|---|---|---|
| 界面 | `pnpm desktop:dev` | 快，有 HMR | **不走 sidecar** ✗ —— 服务是 `pnpm dev` 提供的 |
| 壳 / sidecar / 注入 / CSP / 数据目录 | `pnpm desktop:portable` + 跑 `dist/git-nest-portable/git-nest.exe` | 一轮几十秒 | 打包器本身、安装位置与权限 |
| 安装包（未来） | `pnpm desktop:build` 后真的装一次 | 最慢 | 当前不启用；数据根方案需先定 |

**当前不启用安装版**：便携版已经把「运行时能不能用」验完；未来做安装器时再验
「打包器本身」「安装位置/权限」与数据根策略。

### 为什么 dev 现在是一条命令

`tauri.conf.json` 的 `beforeDevCommand` 是 `pnpm dev`：`tauri dev` 自己拉起 API + Vite，
等 `devUrl` 就绪后再开窗口；debug 壳仍然不拉 sidecar（API 由 `pnpm dev` 提供）。
这样开发只有一条命令，退出时也由 Tauri 收掉子进程；`pnpm dev` 仍可直接运行，用于浏览器/API 调试。

debug 壳运行时不拉 sidecar，但 Tauri 构建阶段的 externalBin 校验要求 `binaries/git-nest-server-<triple>.exe`
存在（`src-tauri/binaries/` 是 gitignored 的生成物，新克隆必缺）。所以 `desktop:dev` 仍会先跑
`pnpm desktop:sidecar`——这是**构建前置**，不是 debug 运行时使用；产物可复用于 `desktop:portable`。

这次“合并开发入口 + 显式装配便携版”的方案与踩坑记录见
[`docs/TAURI-PITFALLS.md`](../docs/TAURI-PITFALLS.md) §五（含一次未复现的 Vite 启动观察）。

### 为什么要有 `gen/app.config.json`

`build.devUrl` 里的端口必须和 `DEFAULT_PORTS.web`（`packages/core/src/types.ts`）
一致。Tauri 的配置是静态 JSON、没有插值，所以抄一遍数字就会有一个「改了 core
忘了改它」的洞：窗口会打开**另一个**服务，或者干脆白屏。
`src-tauri/build.rs` 因此在编译期从 core 读出端口，生成
`gen/app.config.json`（`tauri.conf.json` 里刻意**不写** `devUrl`），
`desktop:gen` / `desktop:dev` / `desktop:release` / `desktop:portable` / `desktop:build` 都会先跑它。

`gen/` 是生成物，进 `.gitignore`；`tauri.conf.json` 是手写的、进版本库。

## v2 的形态（不是 v1）

| 位置 | 值 |
|---|---|
| `package.json` 的 `@tauri-apps/cli` | `^2` |
| `Cargo.toml` 的 `tauri` / `tauri-build` / `tauri-plugin-shell` | `"2"`（`tauri-build` 在 `[build-dependencies]`） |
| 单实例 | `Cargo.toml` 的 `tauri-plugin-single-instance = "2"`；`lib.rs` 里**第一个注册**的插件（见「单实例」） |
| `tauri.conf.json` 的 `$schema` | `https://schema.tauri.app/config/2` |
| 权限 | `capabilities/*.json` 的 `permissions`（v1 的 `tauri.allowlist` 在 v2 已不存在） |

v2 的 `app.security.csp` **不是** `null`：理由见下面「CSP 为什么长这样」。

## 图标是占位的

`icons/` 下六枚（`32x32.png`、`128x128.png`、`128x128@2x.png`、`icon.png`、
`icon.ico`、`icon.icns`）由 `scripts/gen-tauri-icons.mjs` 生成——纯色方块加一条
对角带，**不是**设计资源，只是为了满足 Tauri 打包时对图标的硬性要求。
换美术资源时直接覆盖这几个文件即可（`--force` 会重新生成占位图，别在真图标上跑）。

## CSP 为什么长这样

`app.security.csp`：

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
font-src https://fonts.gstatic.com;
img-src 'self' data: http://127.0.0.1:* http://localhost:*;
connect-src 'self' ipc: http://ipc.localhost http://localhost:* http://127.0.0.1:* ws://localhost:*
```

逐条的理由（都是照着这个应用**实际**加载的东西写的，不是抄模板）：

- `default-src 'self'`：兜底只认自己。桌面形态下页面来源是
  `http://tauri.localhost`（Windows）/ `tauri://localhost`（macOS、Linux），
  静态资源就是打包进去的那些。
- `script-src 'self'`：**没有** `'unsafe-inline'`、**没有** `'unsafe-eval'`。
  构建产物是外链 JS；`apps/web/index.html` 里那段启动壳是唯一的内联 `<script>`，
  但 Tauri 构建时会把它的内容算成 `'sha256-…'` 加进 CSP（`tauri-codegen` 的
  `inject_script_hashes`），所以仍然不需要放开 `'unsafe-inline'`。
- `style-src` 需要 `'unsafe-inline'`：界面用了 React 的 `style={{…}}`（内联 style
  属性在 CSP 里也归这一档）。这是当前代码的真实需要，不是想当然。
  `https://fonts.googleapis.com` 是那支字体样式表（见下）。
- `font-src https://fonts.gstatic.com`：字体文件的真正来源。
- `img-src 'self' data: http://127.0.0.1:* http://localhost:*`：图片只允许从
  页面自己、内联 data、**以及本机 API** 来。后一段是打包形态下两种图的
  唯一来源：项目 logo（`/api/projects/:id/logo`）与 README 代理图
  （`/api/img?u=…`，走 `apps/server/src/lib/image-proxy.ts` 的主机白名单 +
  `readmeImages` 开关）。**特意不放 `https:`**：网络图必须从代理走，
  这条是让「绕开代理直连图床」在 CSP 这一层就失败，而不是只靠应用自觉。
- `connect-src`：`ipc:` / `http://ipc.localhost` 是 Tauri v2 自己的 IPC 通道
  （少了它前端的 Tauri 调用全废）；`http://localhost:*` / `http://127.0.0.1:*` 是
  **API 服务**。端口写的是**通配**而不是钉死 36379：端口可以通过 `GIT_NEST_PORT`
  覆盖（见 README），钉死会让「改了端口」和「CSP 拦住了」同时发生，
  而后者不会告诉你原因。
  `ws://localhost:*` 是给 dev 形态的 vite HMR 用的：CSP 的 scheme 匹配不认
  `http:` → `ws:`，少这一条，桌面壳里的热更新会静默失效（打包形态用不到它）。

### 一处需要你知道的取舍：远程字体

`apps/web/index.html` 里有 Google Fonts（`fonts.googleapis.com` /
`fonts.gstatic.com`）那两条链接，是**之前就有的**、刻意做成非阻塞的（首屏不等它，
加载不到就用 `index.css` 里的回退字体）。上面这份 CSP **放行了它**，也就是保留了
「桌面应用启动时会往外部发一个请求」这件事。

- 保留：dev 与打包后看起来一致。
- 想要更严（桌面应用不联网取字体），删掉 `style-src` 里的
  `https://fonts.googleapis.com` 和整条 `font-src` 即可，界面回退到系统字体，
  其余不受影响。

切回 `all` 的那一下由启动壳脚本在样式表 `load` 之后做，**不是** `onload=` 属性：
release 的 CSP 会挡内联事件属性，而 Tauri 只给 `<script>` 元素算 hash，不给属性算。
dev 没有 CSP，所以这个差别只在打包后现形。

这件事没有默认答案，所以在这里写明，而不是留在配置里让人猜。

### 外部链接：不在 webview 里导航

README 与 remote 里的外链都由前端 `components/ExternalLink` 拦下来：先弹确认，再
`invoke('plugin:shell|open', { path })`，交给系统默认浏览器（`mailto:` 交给邮件客户端）。
所以 `capabilities/main-window.json` 里有 `shell:allow-open`；shell 插件的默认 open
scope 只放行 `http(s)://`、`mailto:`、`tel:`，`file:` / `javascript:` 这类地址在插件
那一层也会被拒。`shell` 插件本来就在（sidecar 用它），这里只多开了一条 open。

### 打开本地目录

详情页路径后面的文件夹图标走自定义命令 `open_directory`（`src/lib.rs`）：只接受**绝对
路径**且 `is_dir()` 为真，再交给 `open` crate 打开系统文件管理器。**没有**把 shell 的
open scope 放宽到本地路径——放宽等于把「打开任意文件」的权限交给页面。权限定义在
`permissions/open-directory.toml`，capability 引用 `allow-open-directory`。

## 数据放在哪：**永远在 exe 旁边**

```
<exe 所在目录>\git-nest-data\
  git-nest.db      ← 清单数据库
  EBWebView\       ← WebView2 的用户数据（Chromium 那套缓存/存储）
  logs\
    git-nest.log   ← 壳与 sidecar 的日志（见下）
```

- 便携版 = 把整个目录拷走，数据跟着走 ✓
- 安装版 = **装在哪个目录，数据就在哪个目录** ✓
- **`GIT_NEST_DATA_DIR`** 是唯一的**显式覆盖**（逃生口），优先级最高
- **写不进去就大声失败并中止启动** ✗（不再有「悄悄退回 `%LOCALAPPDATA%`」那一档）——
  报错里会写清想写哪儿、为什么写不了、三条出路（换可写目录 / 设 `GIT_NEST_DATA_DIR` / 用便携版）；
  那一刻日志系统还没起来，所以它同时会尽力落一份
  `<exe 目录>\git-nest-startup-error.log`（写不成再试 `%TEMP%`）

报错里的安装位置按**事实**写：NSIS `currentUser` 安装版实际装到 `%LOCALAPPDATA%\git-nest\`
（可写、不弹 UAC）；**MSI 当前不交付**，若将来启用需自行确认安装目录可写（它默认装到
Program Files 这类只读位置）。旧文案里「NSIS 默认装到 `%LOCALAPPDATA%\Programs`」是错的，
已改掉并有单测钉着。

### 出问题时先看日志

`<数据根>\logs\git-nest.log`。**用户在资源管理器里双击启动时没有控制台**，
这份文件是唯一的线索来源；它同时收壳自己的消息和 **sidecar（Node）的 stdout/stderr**。

这条是付过代价的：装了 MSI 之后界面报「后端没启动」，而真正说明原因的那几行
（`Error: EISDIR: illegal operation on a directory, lstat 'D:'`）是 **Node** 打出来的
——当时壳只会 `eprintln!`，双击启动就等于什么都没有，只有从终端跑才看得见。
现在两处都写进这个文件。

**为什么需要一个可写的安装位置**：这条规则意味着 exe 目录必须可写。
`C:\Program Files\...` 对非提权进程是**只读**的，所以：

| 安装包 | 默认装到哪 | 可写？ |
|---|---|---|
| NSIS（`*-setup.exe`） | `%LOCALAPPDATA%\git-nest\`（`installMode: currentUser`；本机构建脚本落点） | ✓ 不需要管理员/UAC |
| MSI（`*.msi`） | `Program Files`（WiX 不支持每用户，我核过内嵌 schema） | ✗ → 安装向导里**改目录**，或设 `GIT_NEST_DATA_DIR` |

**当前产品定位是个人工具、便携优先**：数据永远在 exe 旁；**当前发布只正式支持便携版**（`dist/git-nest-portable/`，见上文）。
上表的 NSIS `currentUser` 安装形态与 MSI 问题描述保留给未来安装版：NSIS `currentUser` 装到可写的 `%LOCALAPPDATA%` 才满足 exe 旁数据；
MSI 只能 per-machine、默认装 Program Files（普通用户只读），未来若启用必须先单独解决安装目录/数据根问题。

**另一条必须知道的原因**：`WEBVIEW2_USER_DATA_FOLDER` 被设成 `<数据根>\EBWebView`，
而它**必须在建窗之前**设好（WebView2 在建 environment 的那一刻读它）。
这台机器上 WebView2 的默认位置（C 盘 `%LOCALAPPDATA%`）**建不起 environment**，
窗口直接崩在 `WindowsError(0x8000FFFF, "灾难性故障")`——把数据挪到 exe 旁边
顺带把这个问题一起解决了。实测证据与三组对照见 [`SIDECAR.md`](./SIDECAR.md) 的 3.2 / 3.3。

dev 形态下 exe 在 `src-tauri/target/debug/`，所以数据落在
`src-tauri/target/debug/git-nest-data/`（`target/` 已在 `.gitignore` 里）。

## 界面怎么知道 API 在哪（打包形态下唯一挡住「能用」的事）

浏览器里开发时，`/api` 是相对路径、由 vite 代理转到 36379——**代理是 dev server 的功能**。
打包后没有 dev server、没有代理，页面的来源变成 Tauri 的自定义协议，
相对路径 `/api` 会打到 **webview 自己身上**，一个请求都到不了服务端。
所以地址在打包形态下必须由壳给：

- 壳在**页面加载之前**注入 `globalThis.__GIT_NEST_API_BASE__`；
- 前端所有 `/api` 拼接都走 `apps/web/src/lib/api.ts` 的 `apiUrl()`（唯一收口）；
- 拿不到注入值（浏览器开发、全部现有测试）→ 退回相对路径，行为与从前**一模一样**。

### 为什么窗口在 Rust 里建，而不是写在 `tauri.conf.json` 的 `app.windows`

**只为了注入时机。** 另一条路（配置里建窗口 + `setup` 里 `window.eval(...)` 补注入）
不可靠：`setup` 时页面已经开始加载，而界面一挂载就发请求，两者在赛跑——
打包后偶发「第一个请求打错地址」，这种时序 bug 极难复现。
`WebviewWindowBuilder::initialization_script` 是**页面任何脚本之前**执行，不存在赛跑。

代价：窗口的标题/尺寸/居中从 JSON 搬到了 `src/lib.rs`（形状与原来的配置相同：
1280×840、最小 960×600、居中、可缩放）。

### 为什么不是构建期用 Vite `define` 钉死端口

端口可被 `GIT_NEST_PORT` 覆盖。构建期钉死会制造一个很难查的组合故障：
用户改了端口 → 服务端监听新端口、前端还在打旧端口 → 报「连不上后端」，
而那条报错**不会告诉你是端口没跟上**。这与下面 CSP 的 `connect-src` 只写 host、
不写端口是同一个道理：地址是**运行期事实**，不该在构建期定稿。

这件事**不需要任何 capability / 权限**：初始化脚本是壳在建窗口时自己提供的，
不是前端调用 Tauri 的命令，不经过 IPC 与 ACL。

## 页面起不来时，窗口不能没有关闭按钮

窗口是 `decorations(false)` 建的，最小化/最大化/关闭按钮是**前端画的**：
`apps/web/index.html` 的启动壳先画一套（HTML 一到就能拖能关，不等 React），
React 的 `components/TitleBar.tsx` 挂载后接手。所以「页面没加载成功」（HTML 没送到、
JS 崩了、构建坏了、启动方式不对）会留下一个**连关闭按钮都没有**的窗口——只能从
任务栏右键关（实测踩过）。

兜底是壳侧的一条看门狗（`src/lib.rs` 的 `watch_title_bar`）：

- 启动壳画出标题栏时先调一次 `app_mounted` 上报（`index.html` 的内联脚本）；
- React 挂载后 `notifyAppMounted()` 再报一次兜底（`apps/web/src/lib/platform.ts`，
  浏览器环境里是静默 no-op）；两次上报都幂等；
- 壳建窗后等 **15 秒**：收到上报，什么都不做（成功路径零变化）；超时没收到，
  `set_decorations(true)` 把系统标题栏还回来，并在日志里写明原因。

壳里有两条自定义命令（`app_mounted` 与 `open_directory`），所以每条都多了一样东西：
`permissions/*.toml`。Tauri 2 不给应用自己的命令自动生成权限——「自定义命令 +
capability 引用 `allow-xxx`」中间必须有那份定义，否则编译期就报
`Permission allow-xxx not found`。

## sidecar（Node 服务）现在到哪一步了

选了 **A：把 Node 当 sidecar 打进包**（理由与差距逐条见
[`SIDECAR.md`](./SIDECAR.md)）。

## 目录里都有什么

```
build.rs                       生成端口常量 + gen/app.config.json，然后调 tauri_build
src/main.rs                    一行入口，调 lib 的 run()
src/lib.rs                     壳的组装 + 单实例聚焦已有窗口 + 建窗并注入 API 地址 + sidecar 的拉起/关停 + 数据目录
capabilities/main-window.json  v2 的权限声明（替代 v1 的 allowlist）
permissions/                   自定义命令的权限定义（app_mounted / open_directory）
tauri.conf.json                v2 配置（$schema 指 config/2）；窗口不在这里（见上）
gen/                           生成物（app.config.json、schemas），进 .gitignore
binaries/                      sidecar 产物，进 .gitignore
icons/                         占位图标
```
