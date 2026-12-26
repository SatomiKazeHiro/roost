#!/usr/bin/env node
/**
 * 从品牌源图生成 Tauri 图标。
 *
 * 源图：`apps/web/public/brand/roost.svg`（主图标：蓝底白字 R，256×256 SVG）。
 * 产物：`src-tauri/icons/` 下 `tauri.conf.json` 的 `bundle.icon` 引用的 6 个文件。
 *
 * 用 Tauri CLI 的 `icon` 命令生成：先产到系统临时目录，再只拷需要的文件；
 * android / ios 等本项目不用的产物留在临时目录，不进仓库。
 *
 * 用法：pnpm desktop:icons
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { cpSync, mkdirSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(repoRoot, 'apps', 'web', 'public', 'brand', 'roost.svg')
const iconsDir = path.join(repoRoot, 'src-tauri', 'icons')
const tauriCli = createRequire(path.join(repoRoot, 'package.json')).resolve(
  '@tauri-apps/cli/tauri.js',
)
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'roost-icons-'))

const result = spawnSync(process.execPath, [tauriCli, 'icon', source, '-o', tmpDir], {
  stdio: 'inherit',
})
if (result.status !== 0) {
  console.error('生成 Tauri 图标失败')
  process.exit(result.status ?? 1)
}

mkdirSync(iconsDir, { recursive: true })
const files = ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.ico', 'icon.icns']
for (const name of files) {
  cpSync(path.join(tmpDir, name), path.join(iconsDir, name))
  console.log(`更新 src-tauri/icons/${name}`)
}
console.log('图标已从 apps/web/public/brand/roost.svg 重新生成')
