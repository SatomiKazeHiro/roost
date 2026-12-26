import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Eraser } from 'lucide-react'
import { Dialog } from '@/components/Dialog'
import { Button, ErrorNote } from '@/components/ui'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ApiError, api } from '@/lib/api'
import { useUiStore } from '@/store/ui'
import type { CommandLogEntry, CommandsResponse } from './types'

/**
 * 命令日志弹窗：**这个软件自己跑了哪些 git 命令**。
 *
 * 用户的原话：「你可以自动 fetch，但你要记录所有执行过的命令下来，方便查看」。
 * 它是自动联网的配套——它自己动过什么，必须查得到。
 *
 * 它**不是设置**（原来住在设置弹窗里，一展开就把整个设置撑满，还要在关闭时
 * 保住摘要请求）——入口挪到左侧导航条，与设置解耦。日志在服务端内存里
 * （最近 1000 条，重启清空）。它是排查工具，不是审计系统。
 */

/** 界面只需要看最近这些；几百个仓库跑过一轮之后全量会很吵。 */
const SHOW = 50

export function CommandsLogDialog() {
  const open = useUiStore((s) => s.commandsLogOpen)
  const close = useUiStore((s) => s.closeCommandsLog)
  const qc = useQueryClient()
  const [banner, setBanner] = useState<string | null>(null)
  /** 清空日志也要问一句：它丢的是记录（不是用户的数据，所以不涂红，但会丢东西） */
  const [confirmingClear, setConfirmingClear] = useState(false)

  const { data, isPending, error } = useQuery({
    queryKey: commandKeys.all,
    queryFn: () => api.get<CommandsResponse>(`/commands?limit=${SHOW}`),
    // 弹窗关着时一个请求都不发；轮询也只在你看着它的时候跑
    enabled: open,
    refetchInterval: open ? 5_000 : false,
  })

  const clear = useMutation({
    mutationFn: () => api.del('/commands'),
    onSuccess: () => qc.invalidateQueries({ queryKey: commandKeys.all }),
    onError: (e) => setBanner(e instanceof ApiError ? e.message : '清不掉'),
  })

  if (!open) return null

  const readFailed = error instanceof ApiError ? error.message : error ? '服务端没应答' : null

  return (
    <>
      {confirmingClear ? (
        <ConfirmDialog
          title="清空命令日志？"
          description="清掉的是这份记录本身（服务端内存里最近 1000 条，重启也会清）。它是排查工具，不是审计系统——清掉之后这段时间的痕迹就没了；正在跑的任务不受影响。"
          confirmText="清空"
          /* 丢的是记录，不是用户的数据：拦一下，但不涂红 */
          danger={false}
          loading={clear.isPending}
          onConfirm={() => clear.mutate(undefined, { onSettled: () => setConfirmingClear(false) })}
          onClose={() => setConfirmingClear(false)}
        />
      ) : null}
      <Dialog
        title="命令日志"
        description="这个软件自己跑过的 git 命令（内存里最近 1000 条，重启清空）。只读，不改任何文件。"
        size="wide"
        /* 只读排查信息：关掉不影响任何事，不挡标题栏与窗口控件 */
        tier="light"
        actions={
          <Button onClick={() => setConfirmingClear(true)} disabled={clear.isPending}>
            <Eraser size={14} aria-hidden />
            清空
          </Button>
        }
        onClose={close}
      >
        {banner ? (
          <div className="mb-3">
            <ErrorNote message={banner} />
          </div>
        ) : null}

        {isPending ? (
          <p className="font-mono text-[12px] text-ink-3">读取中…</p>
        ) : readFailed ? (
          <ErrorNote message={`读不到命令日志：${readFailed}`} />
        ) : !data || data.entries.length === 0 ? (
          <p className="text-[12.5px] text-ink-3">
            还没有命令记录。跑一轮检查或者等自动 fetch 之后就有了。
          </p>
        ) : (
          <>
            <p className="mb-2 font-mono text-[11px] text-ink-3">
              最近 {data.entries.length} 条（共 {data.total} 条，新的在前）
            </p>
            <ul className="max-h-96 divide-y divide-line-soft overflow-y-auto border border-line-soft">
              {data.entries.map((e, i) => (
                <CommandRow key={`${e.at}-${i}`} entry={e} />
              ))}
            </ul>
          </>
        )}
      </Dialog>
    </>
  )
}

const commandKeys = {
  all: ['commands'] as const,
}

function CommandRow({ entry }: { entry: CommandLogEntry }) {
  // 非零退出不一定是错误（「没有上游」就是预期内的非零），所以只标出来、不报警
  const bad = entry.timedOut || entry.code !== 0
  return (
    <li className="px-3 py-1.5" title={`${entry.cwd}\n退出码 ${entry.code}，用了 ${entry.ms}ms`}>
      <div className="flex items-baseline gap-2">
        <span className="w-16 shrink-0 font-mono text-[11px] text-ink-3">
          {timeOf(entry.at)}
        </span>
        <span className="w-20 shrink-0 truncate font-mono text-[11px] text-ink-3">
          {entry.label || '—'}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">
          git {entry.args.join(' ')}
        </span>
        <span className={`shrink-0 font-mono text-[11px] ${bad ? 'text-signal-ahead' : 'text-ink-3'}`}>
          {entry.timedOut ? '超时' : entry.code === 0 ? `${entry.ms}ms` : `退出 ${entry.code}`}
        </span>
      </div>
      <div className="truncate pl-[9.5rem] font-mono text-[11px] text-ink-3">{entry.cwd}</div>
    </li>
  )
}

function timeOf(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}
