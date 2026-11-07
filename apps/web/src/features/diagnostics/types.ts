/**
 * 命令日志的数据形状。服务端在 `apps/server` 的 `recentCommands`（内存，
 * 最近 1000 条）；这里只声明界面用到的字段。
 */

export interface CommandLogEntry {
  at: string
  /** 发起者：auto-fetch / check / pull / status */
  label: string
  args: string[]
  cwd: string
  code: number
  ms: number
  timedOut: boolean
}

export interface CommandsResponse {
  entries: CommandLogEntry[]
  total: number
  lastAutoFetch: {
    at: string
    projects: number
    checked: number
    skipped: number
    failed: number
  } | null
}
