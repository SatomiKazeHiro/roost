import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildGitArgs,
  buildGitEnv,
  GIT_CONFIG_ARGS,
  GIT_ENV_GATES,
  runGit,
  toGitError,
} from '../../src/git/runner.ts'
import { cleanup, git, tempDir } from '../helpers/repo.ts'

/**
 * 私有 HTTPS 仓库的凭据行为。
 *
 * 背景：runner 曾经给每条 git 命令加 `-c credential.helper=`，想靠「没有 helper」避免
 * 弹窗挂死——副作用是把系统 GCM 和 `gh auth setup-git` 的凭据一并清空，私有 HTTPS
 * 仓库永远认证失败。现在改成：**保留 helper 链，只关交互**。
 *
 * 这里钉三件事：
 * 1. 固定参数里不再有 `credential.helper=`，关交互的配置/环境变量都还在；
 * 2. 临时仓库本地配置的 helper 真的会被 `runGit` 调用，服务器收到它提供的 Basic 凭据
 *    （旧实现下 helper 被清空，这条必然失败——这就是回归证据）；
 * 3. 没有可用凭据时，对本机 401 服务快速失败、归因 auth、不挂死，且 `options.env`
 *    覆盖不了非交互闸门。
 *
 * 机器上可能装着 GCM 等系统 helper：这里用 GIT_CONFIG_NOSYSTEM + 空的 GIT_CONFIG_GLOBAL
 * 隔离系统配置，让「本地 helper 是否被调用」确定可复现。系统 GCM 的真实环境由
 * `apps/server/test/windows.test.ts` 的 401 场景守着，不依赖任何真实凭据或外网。
 */

const dirs: string[] = []
const servers: http.Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
  cleanup(...dirs.splice(0))
})

/** 一个隔离了系统/全局 git 配置的临时仓库（本地 helper 仍然生效）。 */
function isolatedRepo(): { repo: string; env: Record<string, string> } {
  const root = tempDir('git-nest-cred-')
  dirs.push(root)
  const emptyGlobal = path.join(root, 'empty.gitconfig')
  fs.writeFileSync(emptyGlobal, '', 'utf8')
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-b', 'main')
  return {
    repo,
    env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyGlobal },
  }
}

interface SeenRequest {
  url: string
  auth: string | null
}

/**
 * 只认 Basic 的假远程：
 * - 没带（或带错）Authorization → 401 + WWW-Authenticate: Basic；
 * - 带对了（expectedAuth 给了才判）→ 回一个空仓库的 smart HTTP 广告，让 `ls-remote`
 *   以退出码 0 结束——断言就不只是「服务器碰巧收到了 header」，而是「git 真的用
 *   helper 提供的凭据成功了」。
 */
async function startAuthServer(options: { expectedAuth?: string } = {}) {
  const seen: SeenRequest[] = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', auth: req.headers.authorization ?? null })
    if (!(req.url ?? '').startsWith('/private.git/info/refs')) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    if (options.expectedAuth && req.headers.authorization === options.expectedAuth) {
      res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' })
      res.end('001e# service=git-upload-pack\n00000000')
      return
    }
    res.writeHead(401, { 'www-authenticate': 'Basic realm="git"', 'content-type': 'text/plain' })
    res.end('Unauthorized')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const port = (server.address() as { port: number }).port
  return { seen, url: `http://127.0.0.1:${port}/private.git` }
}

describe('runGit 的固定参数与环境', () => {
  it('不再清空 credential.helper，但继续关掉交互', () => {
    // 旧实现每条命令都带 `-c credential.helper=`——私有 HTTPS 仓库不可用的根因。
    const args = buildGitArgs('/some/repo', ['fetch', 'origin'])
    expect(args).not.toContain('credential.helper=')
    expect(GIT_CONFIG_ARGS).not.toContain('credential.helper=')
    expect(args.join(' ')).not.toContain('credential.helper')
    // 关交互的三件套还在
    expect(args).toContain('credential.interactive=false')
    expect(args).toContain('core.askPass=')
    expect(args).toContain('core.longpaths=true')
    // 固定配置项在前，业务参数原样跟在 `-C <cwd>` 之后
    expect(args.slice(args.indexOf('-C'))).toEqual(['-C', '/some/repo', 'fetch', 'origin'])
  })

  it('options.env 覆盖不了非交互闸门（GCM_INTERACTIVE 等也在内）', () => {
    const env = buildGitEnv({
      GIT_TERMINAL_PROMPT: '1',
      GIT_ASKPASS: 'some-ui-prompt',
      GCM_INTERACTIVE: 'always',
      LC_ALL: 'zh_CN.UTF-8',
      MY_CUSTOM_FLAG: 'keep-me',
    })
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(env.GIT_ASKPASS).toBe('echo')
    expect(env.GCM_INTERACTIVE).toBe('never')
    expect(env.LC_ALL).toBe('C')
    expect(GIT_ENV_GATES).toMatchObject({ GCM_INTERACTIVE: 'never' })
    // 闸门之外的自定义 env 照常传下去
    expect(env.MY_CUSTOM_FLAG).toBe('keep-me')
  })
})

describe('私有 HTTPS 凭据：保留 helper，且不弹交互', () => {
  it('本地 credential.helper 会被调用，服务器收到它提供的 Basic 凭据', async () => {
    const { repo, env: isolated } = isolatedRepo()
    const user = 'helper-user'
    const pass = 'helper-secret'
    const expectedAuth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
    git(repo, 'config', 'credential.helper', `!f() { echo username=${user}; echo password=${pass}; }; f`)
    const { seen, url } = await startAuthServer({ expectedAuth })

    const result = await runGit(['ls-remote', url], {
      cwd: repo,
      env: { ...isolated },
      label: 'cred-helper',
      timeoutMs: 15_000,
    })

    // 旧实现带 `-c credential.helper=`：helper 被清空，服务器收不到 Basic，命令失败。
    expect(result.timedOut).toBe(false)
    expect(result.code).toBe(0)
    // 第一次不带凭据 → 401；helper 提供凭据后才带上 Authorization
    expect(seen[0]?.auth).toBeNull()
    expect(seen.some((r) => r.auth === expectedAuth)).toBe(true)
  })

  it('没有可用凭据时：401 快速失败、归因 auth、不挂死', async () => {
    const { repo, env: isolated } = isolatedRepo()
    const { seen, url } = await startAuthServer()

    const started = Date.now()
    const result = await runGit(['ls-remote', url], {
      cwd: repo,
      env: { ...isolated },
      label: 'cred-missing',
      timeoutMs: 20_000,
    })
    const elapsed = Date.now() - started

    expect(result.timedOut).toBe(false)
    expect(result.code).not.toBe(0)
    // 本地 401 应在几秒内结束；真挂住会拖到 20s 超时（timedOut=true）
    expect(elapsed).toBeLessThan(10_000)
    expect(toGitError(result, 'fetch 失败').kind).toBe('auth')
    // 没凭据就不该凭空造出 Authorization 头
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((r) => r.auth === null)).toBe(true)
  })

  it('options.env 想把交互打开也打不开：仍快速失败、归因 auth', async () => {
    const { repo, env: isolated } = isolatedRepo()
    const { seen, url } = await startAuthServer()

    const started = Date.now()
    const result = await runGit(['ls-remote', url], {
      cwd: repo,
      // 故意试图覆盖闸门（runner 必须把它们压回 GIT_ENV_GATES）
      env: {
        ...isolated,
        GIT_TERMINAL_PROMPT: '1',
        GIT_ASKPASS: 'nonexistent-askpass-program',
        GCM_INTERACTIVE: 'always',
      },
      timeoutMs: 20_000,
    })

    expect(result.timedOut).toBe(false)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(toGitError(result, 'fetch 失败').kind).toBe('auth')
    expect(seen.every((r) => r.auth === null)).toBe(true)
  })
})
