/**
 * 桌面发布物的**运行时布局**（JS 侧的唯一描述）。
 *
 * 便携版与未来的安装版共用同一份布局——安装器只是把这份布局复制到目标目录，
 * 并把数据根指到合适的位置。所以这里不写「便携版专用」的路径；`build-portable.mjs`
 * 只是按这份布局装配一个可以直接拷走的目录：
 *
 * ```
 * <app dir>/
 *   git-nest.exe                      Tauri 壳（前端已内嵌）
 *   git-nest-server.exe               随包 Node 运行时（Tauri externalBin）
 *   binaries/node-resources/git-nest-server/
 *     index.mjs                       服务本体
 *     node_modules/...                better-sqlite3 原生模块与 loader
 * ```
 *
 * 运行时由壳在 exe 旁创建 `<app dir>/git-nest-data/`（数据库 + WebView2 + 日志）。
 * 未来安装版如果要让数据去系统目录，改 `src-tauri/src/lib.rs` 的 `choose_data_root`
 * 即可——git/UI/打包脚本都不必跟着改；`GIT_NEST_DATA_DIR` 已是现成的逃生口。
 *
 * 注意：`git-nest-server.exe` 与 `binaries/node-resources/...` 的命名/路径必须与
 * `src-tauri/src/lib.rs`（`sidecar_exe_name` / `launcher_path`）和 `tauri.conf.json`
 * 保持一致；改布局时三处一起改，别让打包脚本自己发明一套。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const isWindows = process.platform === 'win32'
export const exeSuffix = isWindows ? '.exe' : ''

/** 壳可执行文件名（Tauri productName）。 */
export const shellExeName = `git-nest${exeSuffix}`
/** 随包 Node 运行时在发布目录里的名字（externalBin 会去掉 target triple）。 */
export const sidecarRuntimeName = `git-nest-server${exeSuffix}`
/** 服务资源相对 `<app dir>` 的路径（与 launcher_path 一致）。 */
export const sidecarResourcesRel = path.join('binaries', 'node-resources', 'git-nest-server')
/** 壳在 exe 旁创建的数据目录名。 */
export const dataDirName = 'git-nest-data'
/** 便携版默认输出目录（`dist/` 已 gitignore）。 */
export const portableOutDir = path.join(repoRoot, 'dist', 'git-nest-portable')

/** 构建机 target triple；与 `build-sidecar.mjs` 用同一种方式取，避免两处不一致。 */
export function hostTriple() {
  const result = spawnSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`跑 rustc --print host-tuple 失败：${result.stderr || result.error}`)
  }
  return result.stdout.trim()
}

/** 随包 Node 运行时的源文件（由 `build-sidecar.mjs` 生成在 src-tauri/binaries/）。 */
export function sidecarRuntimeSource(triple = hostTriple()) {
  return path.join(repoRoot, 'src-tauri', 'binaries', `git-nest-server-${triple}${exeSuffix}`)
}

/** 服务资源源目录（由 `build-sidecar.mjs` 生成在 src-tauri/binaries/）。 */
export function sidecarResourcesSource() {
  return path.join(repoRoot, 'src-tauri', 'binaries', 'node-resources', 'git-nest-server')
}

/** 默认 release 构建目录（Tauri 的 target/release）。 */
export function releaseDir() {
  return path.join(repoRoot, 'src-tauri', 'target', 'release')
}
