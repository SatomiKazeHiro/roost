import { useId, useState } from 'react'
import { Download, LoaderCircle } from 'lucide-react'
import { OpenDirectoryButton } from '@/components/OpenDirectoryButton'
import { Button, ErrorNote, Textarea } from '@/components/ui'
import {
  useCreateDiagnostics,
  useLogsInfo,
  type DiagnosticsResult,
  type LogFileInfo,
  type LogsInfo,
} from '@/features/data/queries'
import { ApiError } from '@/lib/api'
import { formatBytes, formatRelative } from '@/lib/format'

/**
 * 设置 →「数据」里的「排查与日志」区块：看日志目录 / 文件、导出诊断包。
 *
 * ## 为什么放在设置里、而不是让用户去翻文件
 *
 * 排障线索现在分三处：前端错误（`clientLog` 上报）、服务端结构化日志
 * （`logs/app.log`）、壳与服务输出（`logs/git-nest.log`）。让一个只想「报个 bug」
 * 的人去数据目录里找这三样东西，等于把排查成本全推给用户；而且日志有上限、会自动
 * 轮转，手动翻容易拿到过期或残缺的一段。
 *
 * 这里只做两件诚实的事：
 * 1. **如实展示**：日志目录在哪、现在有哪些文件（大小 / 更新时间 / 总占用）、
 *    服务端当前的轮转上限；`dir === null` 就说「日志目录不可用」，读失败就给错误
 *    与重试，不拿空列表假装「还没有日志」。
 * 2. **一键导出诊断包**：把环境 / 结构指纹 / 设置 / 计数 / 最近任务摘要 / 命令日志 /
 *    两份日志尾部 / 用户写的现象说明打包成一个文件；生成后显示完整路径、可打开所在
 *    目录。用户只要把文件发给开发者，不必手动翻日志。
 *
 * 文案里把「包含什么、为什么有上限」说清楚：用户会把它发给别人，知道里面有什么才
 * 敢发。诊断包只写到本机数据目录，不会自动上传。
 *
 * 放置位置：数据组最底部（导出 / 导入 / 数据库备份 / 回收站 / 结构指纹之后）——
 * 它是排查工具，不是日常数据操作，不该插断上面几项的阅读顺序。
 */

/** 与服务端校验一致：问题说明最多 1000 字；前端先拦，避免白发一条 422。 */
export const DIAGNOSTICS_NOTE_MAX = 1000

/** 失败提示的固定前缀（任务约定：`导出诊断包失败：<原因>`）。 */
const DIAGNOSTICS_FAILED_PREFIX = '导出诊断包失败：'

/**
 * 把失败原因拼成界面上那一句。
 *
 * 服务端的 500 message 自己已经带了「导出诊断包失败：」前缀（`diagnostics_failed`），
 * 而 409 / 网络错误的 message 没有；两种情况都只显示一次前缀，不叠成
 * 「导出诊断包失败：导出诊断包失败：…」。
 */
function diagnosticsFailureText(error: unknown, fallback: string): string {
  const detail = error instanceof ApiError ? error.message : fallback
  return detail.startsWith(DIAGNOSTICS_FAILED_PREFIX) ? detail : `${DIAGNOSTICS_FAILED_PREFIX}${detail}`
}

function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

function totalBytes(files: LogFileInfo[]): number {
  return files.reduce((sum, file) => sum + (Number.isFinite(file.size) ? file.size : 0), 0)
}

/**
 * 轮转策略这句话：数字来自服务端 `limits`，不在前端写死（策略变了界面自动跟上）。
 * 读不到 limits 时只给一句不含数字的诚实说明，不编一个上限。
 */
function limitsSentence(limits: LogsInfo['limits'] | undefined): string {
  if (
    !limits ||
    !Number.isFinite(limits.maxBytes) ||
    limits.maxBytes <= 0 ||
    !Number.isFinite(limits.keepFiles) ||
    limits.keepFiles <= 0
  ) {
    return '日志有上限、超出自动轮转裁剪，不需要手动清理。'
  }
  return `日志有上限：单份最多 ${formatBytes(limits.maxBytes)}、保留最近 ${limits.keepFiles} 份，超出自动轮转裁剪，不需要手动清理。`
}

/** 日志文件列表的一行：文件名（等宽，可断行）+ 相对时间（title 给 ISO）+ 大小。 */
function LogFileRow({ file }: { file: LogFileInfo }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-[3px] border border-line-soft bg-panel px-2.5 py-1.5">
      <span className="break-all font-mono text-[11.5px] text-ink-2">{file.name}</span>
      <span className="shrink-0 whitespace-nowrap text-[11.5px] text-ink-3">
        <span title={file.updatedAt}>{formatRelative(file.updatedAt)}</span>
        <span> · </span>
        <span title={`${file.size} 字节`}>
          {Number.isFinite(file.size) ? formatBytes(file.size) : '—'}
        </span>
      </span>
    </li>
  )
}

export function LogsBlock() {
  const logs = useLogsInfo()
  const createDiagnostics = useCreateDiagnostics()
  const noteId = useId()
  const noteHelpId = useId()
  const noteErrorId = useId()

  const [note, setNote] = useState('')
  const [diagnosticsResult, setDiagnosticsResult] = useState<DiagnosticsResult | null>(null)
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null)

  const logsErrorText =
    logs.error instanceof ApiError
      ? logs.error.message
      : logs.error
        ? '服务端没应答'
        : null

  const data = logs.data
  const files = data?.files ?? []
  /**
   * 不能导出诊断包：日志目录不可用（没有可打包的日志）或服务端明确说没有诊断包目录。
   * 两种情况都提前禁用并说明原因，而不是等用户点了才吃 409；未知（加载中 / 读失败）时
   * 不禁用，交给服务端裁决。
   */
  const logsDirUnavailable = data?.dir === null
  const diagnosticsDirUnavailable = data?.diagnosticsDir === null
  const diagnosticsUnavailable = logsDirUnavailable || diagnosticsDirUnavailable
  const noteTooLong = note.length > DIAGNOSTICS_NOTE_MAX
  const diagnosticsPending = createDiagnostics.isPending

  const runDiagnostics = () => {
    // 按钮在超长 / 不可用 / 忙碌时都禁用；这里再守一道，防程序化触发绕过 disabled
    if (noteTooLong || diagnosticsUnavailable || diagnosticsPending) return
    setDiagnosticsError(null)
    setDiagnosticsResult(null)
    createDiagnostics.mutate(note, {
      onSuccess: (created) => {
        setDiagnosticsResult(created)
        setDiagnosticsError(null)
      },
      onError: (cause) => {
        // 409（没有可用目录）/ 500（生成失败）都走这里：服务端 message 已是人话，原样显示
        setDiagnosticsResult(null)
        setDiagnosticsError(diagnosticsFailureText(cause, '服务端没应答'))
      },
    })
  }

  const exportDisabled = diagnosticsPending || diagnosticsUnavailable || noteTooLong
  const exportTitle = diagnosticsUnavailable
    ? logsDirUnavailable
      ? '当前没有可用的日志目录，无法导出'
      : '当前没有可用的诊断包目录，无法导出'
    : noteTooLong
      ? `问题说明最多 ${DIAGNOSTICS_NOTE_MAX} 字，请删短一些`
      : '把环境、结构指纹、设置、计数、命令日志与两份日志尾部打包成一份文件'

  return (
    <div
      className="border-b border-line-soft px-4 py-2.5 last:border-b-0"
      data-testid="logs-block"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-medium text-ink">排查与日志</h3>
          <p className="mt-0.5 text-[12.5px] leading-[1.55] text-ink-2">
            出问题时先别急着手动翻日志：在下面写一句现象，点「导出诊断包」把这一包交给开发者即可定位。
          </p>
        </div>
      </div>

      <div className="mt-2 flex flex-col gap-1 text-[12.5px] leading-[1.6] text-ink-2">
        <p>
          <span className="font-medium text-ink">日志：</span>
          {'服务端结构化事件写在 '}
          <span className="font-mono text-[11.5px]">logs/app.log</span>
          {'，壳与服务输出写在 '}
          <span className="font-mono text-[11.5px]">logs/git-nest.log</span>
          {'（都在日志目录）。'}
          {limitsSentence(data?.limits)}
        </p>
        <p>
          <span className="font-medium text-ink">诊断包含什么：</span>
          {'运行环境、数据库结构指纹、当前设置、数据计数、最近任务摘要、命令日志、两份日志的尾部，以及你在下面写的说明。诊断包只写到本机数据目录，不会自动上传；把它发给开发者就能定位，不必手动翻日志。'}
        </p>
      </div>

      {logs.isPending ? (
        <p className="mt-2 font-mono text-[12px] text-ink-3" data-testid="logs-loading">
          读取日志信息中…
        </p>
      ) : logsErrorText ? (
        <div className="mt-2 flex flex-col items-start gap-2" data-testid="logs-error">
          <ErrorNote message={`读不到日志信息：${logsErrorText}`} />
          <Button onClick={() => void logs.refetch()} disabled={logs.isFetching}>
            {logs.isFetching ? '重试中…' : '重试'}
          </Button>
        </div>
      ) : data ? (
        <>
          {data.dir === null ? (
            <div
              className="mt-2 border border-dashed border-line px-4 py-3"
              data-testid="logs-unavailable"
            >
              <p className="text-[13px] font-semibold text-ink">日志目录不可用</p>
              <p className="mt-0.5 text-[12.5px] leading-[1.6] text-ink-2">
                {'当前没有可用的日志目录（例如测试或内存数据库），读不到日志文件，也无法打开日志目录，「导出诊断包」也暂时不可用；改用文件型数据目录启动后，这里会自动可用。'}
              </p>
            </div>
          ) : (
            <>
              <p className="mt-2 flex flex-wrap items-center gap-x-1 text-[12px] text-ink-3">
                <span>日志目录：</span>
                <span
                  className="select-all break-all font-mono text-[11.5px] text-ink-2"
                  title="完整路径，可选中复制"
                >
                  {data.dir}
                </span>
                <OpenDirectoryButton path={data.dir} />
              </p>

              {files.length === 0 ? (
                <div
                  className="mt-2 border border-dashed border-line px-4 py-3"
                  data-testid="logs-empty"
                >
                  <p className="text-[13px] font-semibold text-ink">还没有日志文件</p>
                  <p className="mt-0.5 text-[12.5px] leading-[1.6] text-ink-2">
                    服务端刚启动时可能还没写入；下一次操作或出错后会出现在这里。
                  </p>
                </div>
              ) : (
                <div className="mt-1.5">
                  <p className="text-[11.5px] text-ink-3">
                    共 {files.length} 个日志文件，合计 {formatBytes(totalBytes(files))}。
                  </p>
                  <ul
                    className="mt-1 flex flex-col gap-1"
                    data-testid="log-file-list"
                    aria-label="日志文件列表"
                  >
                    {files.map((file) => (
                      <LogFileRow key={file.name} file={file} />
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </>
      ) : null}

      <div className="mt-3 border-t border-line-soft pt-2.5">
        <label htmlFor={noteId} className="block text-[12.5px] font-medium text-ink">
          这次遇到的问题（可选）
        </label>
        <Textarea
          id={noteId}
          aria-describedby={noteTooLong ? `${noteHelpId} ${noteErrorId}` : noteHelpId}
          aria-invalid={noteTooLong ? true : undefined}
          rows={3}
          maxLength={DIAGNOSTICS_NOTE_MAX}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="例如：点「现在跑一轮」后清单一直显示落后 3 个，刷新也还是。"
          className="mt-1"
        />
        <div className="mt-1 flex items-center justify-between gap-2">
          <p id={noteHelpId} className="text-[11.5px] leading-[1.5] text-ink-3">
            写给开发者看的现象描述；不写也能导出（留空即可）。
          </p>
          <span
            className={`shrink-0 font-mono text-[11.5px] ${
              noteTooLong ? 'text-signal-bad' : 'text-ink-3'
            }`}
          >
            {note.length} / {DIAGNOSTICS_NOTE_MAX}
          </span>
        </div>
        {noteTooLong ? (
          <p id={noteErrorId} role="alert" className="mt-1 text-[11.5px] text-signal-bad">
            问题说明最多 {DIAGNOSTICS_NOTE_MAX} 字（现在 {note.length} 字），请删短一些再导出。
          </p>
        ) : null}

        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button onClick={runDiagnostics} disabled={exportDisabled} title={exportTitle}>
            {diagnosticsPending ? (
              <LoaderCircle size={13} aria-hidden className="animate-spin" />
            ) : (
              <Download size={13} aria-hidden />
            )}
            {diagnosticsPending ? '正在生成…' : '导出诊断包'}
          </Button>
          <span className="text-[11.5px] text-ink-3">
            {diagnosticsUnavailable
              ? logsDirUnavailable
                ? '日志目录不可用，暂时无法导出。'
                : '诊断包目录不可用，暂时无法导出。'
              : '只写到本机数据目录，不会自动上传。'}
          </span>
        </div>

        {diagnosticsError ? (
          <div className="mt-2">
            <ErrorNote message={diagnosticsError} />
          </div>
        ) : null}

        {diagnosticsResult ? (
          <div className="mt-2" data-testid="diagnostics-result">
            <p className="text-[13px] text-ink">
              已生成：
              <span className="break-all font-mono text-[12.5px]">
                {fileNameOf(diagnosticsResult.path)}
              </span>
              {Number.isFinite(diagnosticsResult.bytes) ? (
                <span className="text-[11.5px] text-ink-3">
                  （{formatBytes(diagnosticsResult.bytes)}）
                </span>
              ) : null}
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-x-1 text-[12px] text-ink-3">
              <span
                className="select-all break-all font-mono text-[11.5px] text-ink-2"
                title="完整路径，可选中复制"
              >
                {diagnosticsResult.path}
              </span>
              <OpenDirectoryButton path={diagnosticsResult.dir} />
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )
}
