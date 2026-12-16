import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { Button, ErrorNote } from '@/components/ui'
import { SettingRow } from './SettingRow'
import { ApiError, api } from '@/lib/api'
import { queryKeys } from '@/lib/queryKeys'
import { useRunAutoFetch } from '@/features/updates/autoFetch'
import type { CommandsResponse } from '@/features/diagnostics/types'

/**
 * 自动 fetch 的行为与上一轮结果。**命令日志不在这里**——它是排查工具，
 * 抽成了独立弹窗（`features/diagnostics/CommandsLogDialog`），入口在左侧导航条。
 *
 * 日志在服务端内存里（最近 1000 条，重启清空）。它是排查工具，不是审计系统。
 */

export function CommandsSection() {
  const [banner, setBanner] = useState<string | null>(null)
  const { data, error } = useQuery({
    queryKey: queryKeys.commands,
    queryFn: () => api.get<CommandsResponse>(`/commands`),
    /*
      这里只要 `lastAutoFetch` 那一格摘要，进页面取一次就够（本地服务，
      微不足道）——轮询住在日志弹窗里，只在用户看着日志的时候跑。
    */
  })

  /*
    「现在跑一轮」与工具条「刷新」共用同一个动作（`useRunAutoFetch`）：
    以前这里只失效命令日志，于是点完「现在跑一轮」清单里的数字还是旧的
    ——后台明明刚跑完，界面却要等下一次自动刷新。现在成功后清单/详情/状态、
    自动状态与命令日志一起失效。
  */
  const runNow = useRunAutoFetch()

  const last = data?.lastAutoFetch
  // 读不到日志时**不能**显示成「还没有命令记录」——那是在说一件假事：
  // 空的日志和查不出来的日志，用户要做的事完全不一样（等一轮 vs 去看服务端）
  const readFailed = error instanceof ApiError ? error.message : error ? '服务端没应答' : null

  return (
    <section>
      <SettingRow
        name="自动 fetch"
        desc="服务启动 30 秒后跑一轮，之后每 30 分钟一轮"
        note="让「落后多少 / 推不推荐更新」的数字保持新鲜；跑过什么命令在左侧导航条的日志里查"
      >
        <div className="flex items-center gap-2">
          <Button
            onClick={() => {
              setBanner(null)
              runNow.mutate(undefined, {
                onError: (e) => setBanner(e instanceof ApiError ? e.message : '跑不起来'),
              })
            }}
            disabled={runNow.isPending}
          >
            <RefreshCw size={14} aria-hidden className={runNow.isPending ? 'animate-spin' : ''} />
            {runNow.isPending ? '正在跑…' : '现在跑一轮'}
          </Button>
        </div>
      </SettingRow>

      {banner ? (
        <div className="py-3">
          <ErrorNote message={banner} />
        </div>
      ) : null}

      {/*
        上一轮的结果是**三个计数**，不是一句话。
        原来写成 `上轮：2 个有结论 / 0 跳过 / 0 失败`——用斜杠串起来的一行字，
        眼睛要顺着读完才知道哪一个是几。这里拆成三格，标签在上、数字在下：
        哪个数字对应哪件事不用读，读到就看见了。
      */}
      <SettingRow
        name="上一轮"
        desc="这轮自动 fetch 跑了哪些仓库"
        note="只读，不改任何文件"
      >
        {readFailed ? (
          <p className="font-mono text-[12px] text-signal-bad">读不到状态</p>
        ) : last ? (
          <div className="flex gap-4">
            <span className="self-end pb-0.5 text-[11.5px] text-ink-3">{agoOf(last.at)}</span>
            <Stat label="有结论" value={last.checked} />
            <Stat label="跳过" value={last.skipped} />
            <Stat label="失败" value={last.failed} bad={last.failed > 0} />
          </div>
        ) : (
          <p className="text-[12.5px] text-hint">还没跑过，等下一轮，或在上面手动跑一次</p>
        )}
      </SettingRow>
    </section>
  )
}

/** 一个计数：标签在上、数字在下。数字是等宽的，免得刷新时左右跳。 */
function Stat({ label, value, bad }: { label: string; value: number; bad?: boolean }) {
  return (
    <div>
      <p className="text-[11px] text-ink-3">{label}</p>
      <p className={`font-mono text-[18px] leading-tight ${bad ? 'text-signal-bad' : 'text-ink'}`}>
        {value}
      </p>
    </div>
  )
}

function agoOf(iso: string): string {
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return ''
  const mins = Math.round((Date.now() - t) / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}
