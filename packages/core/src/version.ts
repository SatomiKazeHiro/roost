/**
 * 应用版本号——**代码里唯一的事实来源**。
 *
 * 它会出现在排障诊断包（`app.version`）、`app.started` 日志事件里，将来也会出现在
 * 「关于」页。发版时**必须同步改这几处**（`packages/core/test/version.test.ts`
 * 会逐个核对，漏改就红）：
 *
 * - 根 `package.json` 的 `version`；
 * - `apps/server/package.json`、`apps/web/package.json`、`packages/core/package.json`；
 * - `src-tauri/Cargo.toml` 的 `[package] version`；
 * - `src-tauri/tauri.conf.json` 的 `version`。
 *
 * 不放进某个应用自己的 package.json 再读：服务端以源码形式被引用，运行时读
 * package.json 既多一次 I/O，又会在打包后的 sidecar 里失效（文件不一定在旁边）；
 * 而 core 是 server 与 web 都依赖的那一层，放这里两端拿到的永远是同一个值。
 *
 * README / 发版说明里也应同步注明「改版本号要跟着改这几处」（文档由维护者随发版维护，
 * 不在代码内；`version.test.ts` 只能钉住上面这些文件）。
 */
export const APP_VERSION = '0.1.0'

/** 应用名（诊断包 `app.name`、日志里标识自己用；一般直接用 `git-nest`）。 */
export const APP_NAME = 'git-nest'
