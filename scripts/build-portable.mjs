#!/usr/bin/env node
/**
 * 把 release 构建装配成**可直接双击**的便携目录。
 *
 * 为什么单独有这一步，而不是让 Tauri 的 `--no-bundle` 直接产出可发布目录：
 * - `tauri build --no-bundle` 的暂存目录里，sidecar 运行时（随包 Node）与 resources
 *   的落点并不总是一份可拷贝的成品；正式布局应由一个显式脚本负责。
 * - 便携版与未来安装版共用同一份运行时布局（`scripts/lib/runtime-layout.mjs`）：
 *   exe + sidecar 运行时 + 服务资源。以后要做 NSIS/安装器，复制的是同一套东西，
 *   只是数据根与安装位置另行处理；不需要维护第二份「便携专用」运行时结构。
 * - 重新装配不会动 `git-nest-data/`（如果这个输出目录已经被拿来跑过）：
 *   构建产物是产物，用户数据不能被构建脚本顺手删掉。
 *
 * 用法（通常由 `pnpm desktop:portable` 调起）：
 *   pnpm desktop:portable
 * 可用环境变量：
 *   GIT_NEST_PORTABLE_OUT   输出目录，默认 `dist/git-nest-portable`
 *   GIT_NEST_TARGET_TRIPLE  目标 triple，默认 `rustc --print host-tuple`（与 build-sidecar 一致）
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import {
  dataDirName,
  hostTriple,
  isWindows,
  portableOutDir,
  releaseDir,
  repoRoot,
  shellExeName,
  sidecarResourcesRel,
  sidecarResourcesSource,
  sidecarRuntimeName,
  sidecarRuntimeSource,
} from './lib/runtime-layout.mjs'

const triple = process.env.GIT_NEST_TARGET_TRIPLE ?? hostTriple()
const outDir = process.env.GIT_NEST_PORTABLE_OUT
  ? path.resolve(process.env.GIT_NEST_PORTABLE_OUT)
  : portableOutDir

const tauriConfig = JSON.parse(readFileSync(path.join(repoRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'))
const version = tauriConfig.version ?? '0.0.0'
const productName = tauriConfig.productName ?? 'git-nest'
const platformLabel = isWindows ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux'
const runtimeRequirement = isWindows
  ? '只用系统的 WebView2 Runtime（Windows 11 自带；Windows 10 通常也已安装）。'
  : '只用系统 WebView（macOS 的 WKWebView / Linux 的 WebKitGTK），不需要额外运行时。'

const sources = {
  shell: path.join(releaseDir(), shellExeName),
  sidecarRuntime: sidecarRuntimeSource(triple),
  sidecarResources: sidecarResourcesSource(),
}
const missing = Object.entries(sources).filter(([, file]) => !existsSync(file))
if (missing.length > 0) {
  console.error('[portable] 缺少发布产物：')
  for (const [name, file] of missing) console.error(`  - ${name}: ${file}`)
  console.error('请先跑 `pnpm desktop:release`（或直接 `pnpm desktop:portable`，它会先构建）。')
  process.exit(1)
}

mkdirSync(outDir, { recursive: true })

/*
  只清理「本脚本负责的运行时文件」；保留 git-nest-data/ 与其它不认识的文件。
  这样反复构建不会带走用户数据，也给未来安装版/额外资源留出扩展位。
*/
const owned = [shellExeName, sidecarRuntimeName, 'binaries', 'README.txt']
for (const name of owned) {
  rmSync(path.join(outDir, name), { recursive: true, force: true })
}

// 1. 壳（前端已内嵌）
cpSync(sources.shell, path.join(outDir, shellExeName))

// 2. 随包 Node 运行时：Tauri 的 externalBin 会去掉 -<triple>，这里做同样的改名
cpSync(sources.sidecarRuntime, path.join(outDir, sidecarRuntimeName))

// 3. 服务本体与原生模块（保持与 launcher_path 一致的相对路径）
cpSync(sources.sidecarResources, path.join(outDir, sidecarResourcesRel), { recursive: true })

// 4. 给拿到文件夹的人看的说明（不替代仓库 README，只讲怎么用/怎么搬）
writeFileSync(
  path.join(outDir, 'README.txt'),
  [
    `${productName} ${version} — ${platformLabel} 便携版`,
    '='.repeat(52),
    '',
    `启动：直接双击 ${shellExeName}。首次启动会在本文件夹里创建 ${dataDirName}/`,
    '      （数据库、WebView 数据、日志）。',
    '',
    `数据：${dataDirName}/ 就在 exe 旁边，整个文件夹拷走即迁移。`,
    `      里面有：数据库、exports/（导出）、backups/（整库备份）、logs/（日志）、`,
    `      diagnostics/（诊断包）、EBWebView/ 与 image-cache/（可重建）。`,
    '      移动/备份前请先正常退出应用并复制整个数据目录；不要只拷贝单个可执行文件。',
    '      升级时保留数据目录，用新版本的其余文件覆盖。',
    '',
    '恢复备份：先关闭应用 → 用 backups/ 里的备份替换 git-nest.db，同时删掉',
    '      git-nest.db-wal 与 git-nest.db-shm → 重新打开应用。',
    '',
    '遇到问题：设置 → 数据 → 排查与日志 → 写一句当时在做什么 → 导出诊断包；',
    '      把 diagnostics/ 里生成的 json 文件发给开发者即可定位（只写本机，不会自动上传）。',
    '',
    '运行位置：建议把本目录放在普通可写位置（如 D:\\Software\\git-nest-portable），',
    '      不要直接从代码工作区/受限目录里运行；否则部分环境会限制子进程写仓库，',
    '      表现为所有仓库报 .git/FETCH_HEAD: Permission denied（把整个目录移出即可）。',
    '',
    '依赖：不需要安装 Node、pnpm 或终端；',
    `      ${runtimeRequirement}`,
    '',
    `不要删除 ${sidecarRuntimeName} 或 binaries/：`,
    '      前者是随包 Node 运行时，后者是服务本体与原生模块。',
    '',
    '当前发布形态：便携版。安装版（NSIS/安装器）尚未启用；两份产物共用同一',
    '运行时布局，未来安装版只会改变安装位置与数据根策略。',
    '',
    '本文件由 scripts/build-portable.mjs 生成，不要手改。',
    '',
  ].join('\r\n'),
)

function dirSize(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += dirSize(full)
    else total += statSync(full).size
  }
  return total
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const preservedData = existsSync(path.join(outDir, dataDirName))
console.log(`[portable] 输出：${path.relative(repoRoot, outDir)}（${mb(dirSize(outDir))}${preservedData ? '，保留已有 git-nest-data/' : ''}）`)
console.log(`[portable] 目标：${triple}`)
console.log(`[portable] 启动：${path.join(path.relative(repoRoot, outDir), shellExeName)}`)
