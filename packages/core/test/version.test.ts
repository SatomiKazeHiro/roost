import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { APP_NAME, APP_VERSION } from '../src/index.ts'

/**
 * 版本号只有一个事实来源（`packages/core/src/version.ts`）。
 *
 * 发版时最容易漏的就是「代码里改了、package.json / Cargo.toml / tauri.conf.json
 * 没跟上」——诊断包里会写着旧版本号，按它排查会找错构建。这里把同步这件事钉在测试里：
 * 改版本号却漏了任何一处，这条就红。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function readJson(relative: string): { version?: unknown } {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relative), 'utf8')) as { version?: unknown }
}

function cargoPackageVersion(): string {
  const toml = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.toml'), 'utf8')
  // 只认 [package] 段里的 version（依赖的 version 字段不算）
  const match = /^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m.exec(toml)
  if (!match?.[1]) throw new Error('读不到 src-tauri/Cargo.toml 的 [package] version')
  return match[1]
}

describe('APP_VERSION', () => {
  it('是 x.y.z 形状的字符串', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(APP_NAME).toBe('git-nest')
  })

  it('与根 / 各 workspace 包的 package.json 一致', () => {
    for (const file of [
      'package.json',
      'packages/core/package.json',
      'apps/server/package.json',
      'apps/web/package.json',
    ]) {
      expect(readJson(file).version, file).toBe(APP_VERSION)
    }
  })

  it('与 Rust 壳（Cargo.toml / tauri.conf.json）一致', () => {
    expect(cargoPackageVersion()).toBe(APP_VERSION)
    expect(readJson('src-tauri/tauri.conf.json').version).toBe(APP_VERSION)
  })
})
