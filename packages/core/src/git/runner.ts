import { execFile } from 'node:child_process'
import { classifyError } from './errors.ts'

/**
 * 所有 git 调用都从这里走。硬规则：
 *
 * 1. **不弹凭证交互，但保留已配置的 credential helper**（系统 GCM / `gh auth setup-git`
 *    / 用户自己的 helper）：私有 HTTPS 仓库靠 helper 里已存好的凭据才能工作。
 *    只关交互（`credential.interactive=false` + `GIT_TERMINAL_PROMPT=0` + `GIT_ASKPASS`
 *    + `GCM_INTERACTIVE=never`），不再用 `-c credential.helper=` 把 helper 链清空——
 *    那会把已存凭据一并排除，私有 HTTPS 仓库就永远拿不到凭据。
 *    没有可用凭据时 helper 链返回空，git 立刻报错（归因 auth），同样不会挂死。
 * 2. 单命令硬超时，默认 120s
 * 3. 用 execFile + argv 数组传参，不走 shell：路径与 ref 一律不用手动加引号，
 *    也就不存在引号被绕过导致的命令注入
 * 4. 探测命令逐个执行、单独判退出码：「没有上游」「detached HEAD」是预期内的非零退出
 */

export const DEFAULT_TIMEOUT_MS = 120_000

export interface RunOptions {
  /** 仓库目录，等价于 `git -C <dir>` */
  cwd: string
  timeoutMs?: number
  env?: Record<string, string>
  /**
   * 谁发起的这次调用（`auto-fetch` / `check` / `pull` / `status` …）。
   * 只进命令日志，不影响行为。见 `CommandLogEntry.label`。
   */
  label?: string
}

export interface GitResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

/**
 * 每次调用都要带的配置。
 *
 * **故意不包含 `-c credential.helper=`**：以前那条是为了「不挂死」加上的，但它会让
 * 系统凭据管理器（Git Credential Manager）与 `gh auth setup-git` 配的 host 级 helper
 * 一起失效——已登录的用户也会在私有 HTTPS 仓库上永远认证失败。实际上关交互不需要
 * 清 helper：`credential.interactive=false` 就足以让 git 与遵守约定的 helper 不提问，
 * 再配合 `GIT_TERMINAL_PROMPT=0`/`GCM_INTERACTIVE=never`（见 `GIT_ENV_GATES`）即可。
 * 没有已存凭据时 helper 返回空，git 会立即失败，不会卡住。
 */
export const GIT_CONFIG_ARGS: readonly string[] = [
  '-c',
  'credential.interactive=false',
  // core.askPass= 与 GIT_ASKPASS=echo 是「git 自己不要弹框」的双保险
  '-c',
  'core.askPass=',
  // Windows 上 MAX_PATH 约 260 字符，深目录仓库会超；临时打开长路径支持
  '-c',
  'core.longpaths=true',
]

/**
 * 不弹交互的闸门。**故意在 `options.env` 之后合并**（见 `buildGitEnv`），
 * 调用方（或将来某个 `options.env`）不能把它们覆盖掉——否则
 * `{ GIT_TERMINAL_PROMPT: '1' }` 一个参数就能把整个批量检查拖到超时。
 *
 * - `GIT_TERMINAL_PROMPT=0`：git 不读终端
 * - `GIT_ASKPASS=echo` + `-c core.askPass=`：不弹 askpass 窗口
 * - `GCM_INTERACTIVE=never`：Git Credential Manager 明确禁止任何 GUI/TTY 交互
 *   （老版本 GCM 认 `never`，新版本把它映射为「不提示」；即使它还没读到
 *   `credential.interactive=false`，这一条也能兜住）
 * - `LC_ALL=C`：归因逻辑是按英文文案写的
 */
export const GIT_ENV_GATES = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: 'echo',
  GCM_INTERACTIVE: 'never',
  LC_ALL: 'C',
} as const

/** 把固定配置项 + `-C <cwd>` + 业务参数拼成最终 argv（纯函数，测试可直接断言）。 */
export function buildGitArgs(cwd: string, args: readonly string[]): string[] {
  return [...GIT_CONFIG_ARGS, '-C', cwd, ...args]
}

/**
 * 最终子进程环境：`process.env` → 调用方 `options.env` → 闸门（最后，不可覆盖）。
 * 纯函数，方便测试直接验证闸门的优先级。
 */
export function buildGitEnv(extra?: Record<string, string>): Record<string, string | undefined> {
  return {
    ...process.env,
    ...extra,
    ...GIT_ENV_GATES,
  }
}

/**
 * 起了多少次 git 子进程。
 *
 * Windows 上每条 git 命令要几百毫秒，所以「一个仓库要跑几条命令」直接决定
 * 批量操作的耗时。状态读取一度是每个仓库 6–7 条，这里留个计数器给测试用，
 * 免得以后又悄悄涨回去。
 */
let spawnCount = 0

export function gitSpawnCount(): number {
  return spawnCount
}

export function resetGitSpawnCount(): void {
  spawnCount = 0
}

/**
 * 命令日志：**最近执行过的 git 命令，记在内存里，供排查用**。
 *
 * 为什么要有它：这个软件会**自己联网**（自动 fetch）。自动做的事如果不留痕，
 * 用户没法知道它到底跑了什么、什么时候跑的、有没有失败。日志只记「执行过什么」，
 * 不是审计系统——重启就没了，也只留最近 `COMMAND_LOG_LIMIT` 条。
 *
 * `label` 是「谁发起的」（比如 `auto-fetch` / `check` / `status`）。没有它就只是
 * 一堆看不出上下文的命令，等于没记。
 */
export interface CommandLogEntry {
  at: string
  /** 发起者：auto-fetch / check / pull / status … 未知时为空串 */
  label: string
  /** 去掉固定配置项之后的实参（那些每条都一样，记了只是噪音） */
  args: string[]
  /** 仓库目录 */
  cwd: string
  code: number
  ms: number
  timedOut: boolean
}

const COMMAND_LOG_LIMIT = 1000
const commandLog: CommandLogEntry[] = []

/** 最近执行的命令，**新的在后**。 */
export function recentCommands(): readonly CommandLogEntry[] {
  return commandLog
}

export function clearCommandLog(): void {
  commandLog.length = 0
}

/**
 * 命令观察者：每条命令记进命令日志**之后**回调一次（服务端拿它写排障日志的
 * `git.command` 事件）。
 *
 * 为什么用观察者而不是让 runner 直接依赖服务端日志：
 * - core 是两端共用的，浏览器安全那一侧不能碰 `node:fs`；日志格式/落盘是 server 的事；
 * - 观察者可以随时装/卸（`setCommandObserver(null)`），也方便测试。
 *
 * **硬约束：观察者绝不能影响 git 结果**。`record` 里调用它时整段 try/catch 吞掉，
 * 哪怕观察者抛错、写日志磁盘满，`runGit` 仍按真实退出码/输出 resolve。
 * 回调是同步的：它只应该做「塞进内存队列/环形缓冲」这类极轻的事（服务端默认级别下
 * 连磁盘都不写）；不要在这里 `await` 任何东西——`record` 没有等待它的语义。
 */
export type CommandObserver = (entry: CommandLogEntry) => void

let commandObserver: CommandObserver | null = null

/** 设置（或清掉，传 `null`）命令观察者。后设置的覆盖先设置的。 */
export function setCommandObserver(observer: CommandObserver | null): void {
  commandObserver = observer
}

/**
 * 环形缓冲的裁剪：超出上限就**就地**丢掉最旧的。
 *
 * 抽成纯函数是为了能真的测到它：原来这条性质是靠「起 1010 次真实 git 子进程」
 * 验的，Windows 上单次 100ms 上下，整条测试跑满 120 秒预算（实测 118.9 秒），
 * 机器一忙就翻红——而它测的只是这几行。现在纯函数零进程，集成那条只留一次调用。
 */
export function trimCommandLog<T>(entries: T[], limit: number = COMMAND_LOG_LIMIT): void {
  if (entries.length > limit) entries.splice(0, entries.length - limit)
}

function record(entry: CommandLogEntry): void {
  commandLog.push(entry)
  // 环形缓冲：只留最近 N 条，长时间跑的服务也不会无限涨
  trimCommandLog(commandLog)
  /*
    观察者放在记录之后、且整段吞异常：它只是「顺便告诉别人一声」，
    不能反过来改变 git 调用的结果，也不能让一次日志故障变成一次 git 失败。
  */
  if (commandObserver !== null) {
    try {
      commandObserver(entry)
    } catch {
      // 故意吞掉：观察者故障不是 git 故障（见 CommandObserver 的注释）
    }
  }
}

export function runGit(args: string[], options: RunOptions): Promise<GitResult> {
  spawnCount += 1
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const startedAt = Date.now()
  // 用 -C 而不是 spawn 的 cwd：cwd 走的是 OS 的 SetCurrentDirectory，
  // 路径超过 MAX_PATH 时会直接 spawn 失败（ENOENT），而 -C 是把路径交给 git 自己处理。
  // 跨平台通用，也和 github-kb 的做法一致。
  const finalArgs = buildGitArgs(options.cwd, args)

  return new Promise<GitResult>((resolve) => {
    execFile(
      'git',
      finalArgs,
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        env: buildGitEnv(options.env),
      },
      (error, stdout, stderr) => {
        const out = stdout.toString()
        const err = stderr.toString()
        const finish = (code: number, timedOut: boolean) => {
          record({
            at: new Date().toISOString(),
            label: options.label ?? '',
            args,
            cwd: options.cwd,
            code,
            ms: Date.now() - startedAt,
            timedOut,
          })
          resolve({ code, stdout: out, stderr: err, timedOut })
        }
        if (!error) return finish(0, false)

        const killed = (error as { killed?: boolean }).killed === true
        const code = typeof (error as { code?: unknown }).code === 'number'
          ? ((error as { code: number }).code)
          : 1
        finish(killed ? 124 : code, killed)
      },
    )
  })
}

/** 探针：只关心成功与否与输出，失败时返回 null 而不是抛错。 */
export async function probe(
  args: string[],
  options: RunOptions,
): Promise<{ ok: true; stdout: string } | { ok: false; result: GitResult }> {
  const result = await runGit(args, options)
  if (result.code === 0) return { ok: true, stdout: result.stdout }
  return { ok: false, result }
}

/** 把失败的 git 结果转成带归因的错误对象。 */
export function toGitError(result: GitResult, fallbackMessage: string) {
  return classifyError({
    timedOut: result.timedOut,
    code: result.code,
    stderr: result.stderr,
    stdout: result.stdout,
    message: fallbackMessage,
  })
}
