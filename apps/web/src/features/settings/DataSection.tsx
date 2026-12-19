import { useRef, useState, type ChangeEvent } from 'react'
import { DatabaseBackup, Download, LoaderCircle, Trash2 } from 'lucide-react'
import { Button, ErrorNote } from '@/components/ui'
import { OpenDirectoryButton } from '@/components/OpenDirectoryButton'
import {
  useBackups,
  useCreateBackup,
  useExportData,
  useImportData,
  useSchema,
  useTrash,
  type BackupInfo,
  type ExportResult,
  type ImportResult,
} from '@/features/data/queries'
import { ApiError } from '@/lib/api'
import { formatBytes, formatRelative } from '@/lib/format'
import { useUiStore } from '@/store/ui'
import { LogsBlock } from './LogsBlock'
import { SettingGroup, SettingRow } from './SettingRow'

/**
 * 设置 →「数据」组：导出 / 导入、数据库备份、回收站入口、数据库结构指纹、排查与日志。
 *
 * 这一组存在的理由：**记录、标签、分类是你自己多年攒下来的资产**，而它们只存在
 * 本机数据目录的 SQLite 里。所以这里给五件事：
 * 1. **导出**：把资产写成文件到数据目录的 `exports/`（整个目录拷走就是一份备份）。
 *    JSON 才是恢复用的格式，Markdown 只供人阅读；
 * 2. **导入**：从 JSON 恢复。合并、不覆盖已有项目、不要求仓库目录此刻还在——
 *    换机器 / 重装系统时目录可能还没扫回来，但记录不该因此进不来；
 * 3. **数据库备份**：整库快照（含检查结论、基线、改写告警、回收站），运行中也能
 *    安全做；迁移前 / 导入前 / 彻底删除回收站项目前由服务端自动留一份。恢复要
 *    在应用关闭时替换 `git-nest.db`，所以这里**只备份、不提供应用内一键恢复**；
 * 4. **回收站**：移出清单的项目先落在那里，可以恢复；入口与清单页撤销条打开的是
 *    同一个全局弹窗（`features/data/TrashDialog`）。
 * 5. **排查与日志**：日志目录 / 文件列表与诊断包导出（`LogsBlock`）。它是排查工具，
 *    不是日常数据操作，所以放在本组最底部，不打断上面几项的顺序。
 *
 * **不含派生状态**：检查结论、待确认改写、回收站都不进导出——项目重新扫一遍就能
 * 再查，记录扫不回来。数据库结构指纹与「排查与日志」放在最后：前者是给排查迁移 /
 * 版本不一致用的，读不到就如实说读不到，不拿一个假指纹冒充成功；后者是排查工具，
 * 放在最底部，不打断导出 / 导入 / 备份 / 回收站的阅读顺序。
 */

/** skipped 列表最多展示前几条：导入几百个项目时，全列出来只会把设置撑得没法看 */
const SHOW_SKIPPED = 5
/** 指纹截短显示，全量放 `title` */
const FINGERPRINT_SHORT = 12

function failureMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback
}

function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

function shortFingerprint(fingerprint: string): string {
  if (!fingerprint) return '—'
  return fingerprint.length > FINGERPRINT_SHORT
    ? `${fingerprint.slice(0, FINGERPRINT_SHORT)}…`
    : fingerprint
}

/**
 * 保留策略的 reason 机器名 → 人读短名。
 *
 * 只用于把 `GET /api/data/backups` 返回的 `retention` 拼成一句「每种原因各保留
 * 最近几份」；备份条目自己的 `label` 由服务端给，界面直接显示，不在这里重拼。
 * 数字不写死：策略是服务端的事实，前端照它说。
 */
const RETENTION_LABEL: Record<string, string> = {
  manual: '手动',
  'pre-migration': '迁移前',
  'pre-import': '导入前',
  'pre-purge': '清空回收站前',
}

function retentionSummary(retention: Record<string, number> | undefined): string {
  if (!retention) return ''
  const parts = Object.entries(retention).map(
    ([reason, count]) => `${RETENTION_LABEL[reason] ?? reason} ${count} 份`,
  )
  return parts.length > 0 ? `（${parts.join('、')}）` : ''
}

export function DataSection() {
  const openTrash = useUiStore((s) => s.openTrash)
  const exportData = useExportData()
  const importData = useImportData()
  const createBackup = useCreateBackup()
  const backups = useBackups()
  const { data: trash, error: trashError } = useTrash()
  const schema = useSchema()

  const fileRef = useRef<HTMLInputElement>(null)
  const [exportingFormat, setExportingFormat] = useState<'json' | 'markdown' | null>(null)
  const [exported, setExported] = useState<ExportResult | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [imported, setImported] = useState<ImportResult | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [backedUp, setBackedUp] = useState<BackupInfo | null>(null)
  const [backupError, setBackupError] = useState<string | null>(null)

  const runExport = (format: 'json' | 'markdown') => {
    setExportError(null)
    setExported(null)
    setExportingFormat(format)
    exportData.mutate(format, {
      onSuccess: (result) => {
        setExported(result)
        setExportError(null)
      },
      onError: (e) => {
        setExported(null)
        setExportError(`导出失败：${failureMessage(e, '服务端没应答')}`)
      },
      onSettled: () => setExportingFormat(null),
    })
  }

  const onPickFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget
    const file = input.files?.[0]
    /*
      选完立刻清空：文件选择框对「同一个文件」不一定会再次触发 change，
      清空之后用户才能把同一份导出文件连选两次（例如第一次导错了，改完再来一次）。
      file 对象已经拿到，清空 input 不影响后面读它。
    */
    input.value = ''
    if (!file) return

    setImported(null)
    setImportError(null)

    let text: string
    try {
      text = await file.text()
    } catch {
      setImportError(`读不了这个文件：${file.name}`)
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      // 解析失败就**不发请求**：服务端收到的只会是一段没法校验的文本，让本地就拦下来
      setImportError('这个文件不是合法的 JSON。请选择由「导出 JSON」得到的文件。')
      return
    }

    importData.mutate(parsed, {
      onSuccess: (result) => {
        setImported(result)
        setImportError(null)
      },
      onError: (e) => {
        setImported(null)
        setImportError(`导入失败：${failureMessage(e, '服务端没应答')}`)
      },
    })
  }

  const runBackup = () => {
    setBackupError(null)
    setBackedUp(null)
    createBackup.mutate(undefined, {
      onSuccess: ({ backup }) => setBackedUp(backup),
      onError: (e) => {
        // 409（没有可用目录）与 500（备份失败）都走这里：服务端的 message 已是人话，
        // 原样显示，不假装成功。
        setBackedUp(null)
        setBackupError(`备份失败：${failureMessage(e, '服务端没应答')}`)
      },
    })
  }

  const trashCount = trash?.length ?? 0
  const backupList = backups.data?.items
  const backupDir = backups.data?.dir
  /** `dir === null`：当前数据库没有文件路径（内存库 / 测试），备份不可用 */
  const backupUnavailable = backups.data?.dir === null
  const backupsErrorText =
    backups.error instanceof ApiError
      ? backups.error.message
      : backups.error
        ? '服务端没应答'
        : null
  const schemaError =
    schema.error instanceof ApiError
      ? schema.error.message
      : schema.error
        ? '服务端没应答'
        : null
  const schemaMismatch = schema.data
    ? !schema.data.ok ||
      Boolean(
        schema.data.storedFingerprint && schema.data.storedFingerprint !== schema.data.fingerprint,
      )
    : false

  return (
    <SettingGroup
      title="数据"
      note="记录、标签、分类是你自己的资产——只写本机数据库与数据目录，不联网、不动任何仓库。导出文件写到数据目录的 exports/（整个目录拷走就是一份备份）；JSON 才是恢复用的格式，Markdown 只供阅读。检查结论与回收站属于派生状态，不进导出；导入不覆盖已有项目，也不要求仓库目录此刻还在。"
    >
      <SettingRow
        name="导出"
        desc="把记录、标签与分类写成一份文件"
        note="JSON 用于恢复，Markdown 供阅读；不会覆盖已有文件"
      >
        <Button onClick={() => runExport('json')} disabled={exportData.isPending}>
          {exportingFormat === 'json' ? (
            <LoaderCircle size={13} aria-hidden className="animate-spin" />
          ) : (
            <Download size={13} aria-hidden />
          )}
          {exportingFormat === 'json' ? '正在导出…' : '导出 JSON'}
        </Button>
        <Button onClick={() => runExport('markdown')} disabled={exportData.isPending}>
          {exportingFormat === 'markdown' ? (
            <LoaderCircle size={13} aria-hidden className="animate-spin" />
          ) : (
            <Download size={13} aria-hidden />
          )}
          {exportingFormat === 'markdown' ? '正在导出…' : '导出 Markdown'}
        </Button>
      </SettingRow>

      {exportError ? (
        <div className="border-b border-line-soft px-4 py-2.5">
          <ErrorNote message={exportError} />
        </div>
      ) : null}

      {exported ? (
        <div className="border-b border-line-soft px-4 py-2.5" data-testid="export-result">
          <p className="text-[13px] text-ink">
            已导出 {exported.format === 'markdown' ? 'Markdown' : 'JSON'}：
            <span className="font-mono text-[12.5px]">{fileNameOf(exported.path)}</span>
          </p>
          <p className="mt-0.5 text-[12.5px] text-ink-2">
            {exported.projects} 个项目 · {exported.categories} 个分类 · {exported.tags} 个标签 ·{' '}
            {formatBytes(exported.bytes)}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-x-1 text-[12px] text-ink-3">
            <span
              className="select-all break-all font-mono text-[11.5px] text-ink-2"
              title="完整路径，可选中复制"
            >
              {exported.path}
            </span>
            <OpenDirectoryButton path={exported.dir} />
          </p>
        </div>
      ) : null}

      <SettingRow
        name="导入"
        desc="从导出 JSON 恢复记录、标签与分类"
        note="选一个由「导出 JSON」得到的文件；合并进现有清单"
      >
        {/*
          原生文件输入，藏起来用按钮触发：视觉上与其它设置行一致，能力不依赖桌面壳
          （浏览器 / 桌面壳都能用）。`aria-label` 留给读屏与测试；`tabIndex={-1}`
          让它不抢键盘焦点——真正可聚焦、可点的入口是旁边那枚按钮。
        */}
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          aria-label="选择要导入的 JSON 文件"
          className="hidden"
          tabIndex={-1}
          disabled={importData.isPending}
          onChange={(e) => void onPickFile(e)}
        />
        <Button onClick={() => fileRef.current?.click()} disabled={importData.isPending}>
          {importData.isPending ? (
            <LoaderCircle size={13} aria-hidden className="animate-spin" />
          ) : null}
          {importData.isPending ? '正在导入…' : '导入 JSON…'}
        </Button>
      </SettingRow>

      {importError ? (
        <div className="border-b border-line-soft px-4 py-2.5">
          <ErrorNote message={importError} />
        </div>
      ) : null}

      {imported ? (
        <div className="border-b border-line-soft px-4 py-2.5" data-testid="import-result">
          <p className="text-[13px] text-ink">
            {`导入完成：新增 ${imported.projectsCreated} 个项目，跳过 ${imported.projectsSkipped} 个；新建分类 ${imported.categoriesCreated} 个、标签 ${imported.tagsCreated} 个。`}
          </p>
          {imported.skipped.length > 0 ? (
            <>
              <p className="mt-1.5 text-[12px] text-ink-3">
                跳过的项目（保留清单里已有的记录）：
              </p>
              <ul className="mt-1 flex flex-col gap-0.5">
                {imported.skipped.slice(0, SHOW_SKIPPED).map((s, i) => (
                  <li key={`${s.path}-${i}`} className="text-[12px] text-ink-2">
                    <span className="break-all font-mono">{s.path}</span>
                    <span className="text-ink-3"> — {s.reason}</span>
                  </li>
                ))}
              </ul>
              {imported.skipped.length > SHOW_SKIPPED ? (
                <p className="mt-1 text-[11.5px] text-ink-3">
                  还有 {imported.skipped.length - SHOW_SKIPPED} 条未列出。
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {/*
        数据库备份：整库快照（不是导出 JSON）——含记录、分类、标签、检查结论、基线、
        待确认改写告警与回收站。恢复必须在应用关闭时替换 git-nest.db 并清掉 -wal /
        -shm，所以**只提供备份与打开目录，不提供应用内一键恢复**；自动触发点由
        服务端完成，界面负责说清楚并让列表跟上。
      */}
      <div className="border-b border-line-soft px-4 py-2.5" data-testid="backup-block">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1">
            <h3 className="text-[13.5px] font-medium text-ink">数据库备份</h3>
            <p className="mt-0.5 text-[12.5px] leading-[1.55] text-ink-2">
              {'整库快照（不是上面的导出 JSON）：项目记录、分类、标签、检查结论、基线、待确认改写告警与回收站都在里面。运行中也能安全备份——由 SQLite 一致性快照产出，不依赖 '}
              <span className="font-mono text-[11.5px]">-wal</span>
              {' 文件。'}
            </p>
          </div>
          <Button
            onClick={runBackup}
            disabled={createBackup.isPending || backupUnavailable}
            title={
              backupUnavailable
                ? '当前数据库没有文件路径，无法备份'
                : '把当前整个数据库做成一份快照（运行中也能安全做）'
            }
          >
            {createBackup.isPending ? (
              <LoaderCircle size={13} aria-hidden className="animate-spin" />
            ) : (
              <DatabaseBackup size={13} aria-hidden />
            )}
            {createBackup.isPending ? '正在备份…' : '立即备份数据库'}
          </Button>
        </div>

        <div className="mt-2 flex flex-col gap-1 text-[12.5px] leading-[1.6] text-ink-2">
          <p>
            <span className="font-medium text-ink">自动备份：</span>
            {`启动时若有待应用的数据库迁移（升级前）、导入 JSON 前、彻底删除回收站项目前，服务端会先自动留一份（同一批连续彻底删除共用一份）；备份失败时对应操作会被取消并显示原因。每种原因各自保留最近若干份${retentionSummary(backups.data?.retention)}，更旧的自动裁剪；没有定时备份。`}
          </p>
          <p>
            <span className="font-medium text-ink">恢复步骤（不做应用内一键恢复）：</span>
            {'先关闭应用 → 用备份文件替换数据目录里的 '}
            <span className="font-mono text-[11.5px]">git-nest.db</span>
            {'（同时删掉 '}
            <span className="font-mono text-[11.5px]">git-nest.db-wal</span>
            {' 与 '}
            <span className="font-mono text-[11.5px]">git-nest.db-shm</span>
            {'）→ 重新打开应用。恢复必须在应用关闭时手动完成，避免运行中的进程把库写坏；所以这里只负责备份与打开目录，不给恢复按钮。'}
          </p>
        </div>

        {backupError ? (
          <div className="mt-2">
            <ErrorNote message={backupError} />
          </div>
        ) : null}

        {backedUp ? (
          <p className="mt-2 text-[13px] text-ink" data-testid="backup-result">
            已备份：<span className="break-all font-mono text-[12.5px]">{backedUp.name}</span>
          </p>
        ) : null}

        {backupDir ? (
          <p className="mt-2 flex flex-wrap items-center gap-x-1 text-[12px] text-ink-3">
            <span>备份目录：</span>
            <span
              className="select-all break-all font-mono text-[11.5px] text-ink-2"
              title="完整路径，可选中复制"
            >
              {backupDir}
            </span>
            <OpenDirectoryButton path={backupDir} />
          </p>
        ) : null}

        {backups.isPending ? (
          <p className="mt-2 font-mono text-[12px] text-ink-3">读取中…</p>
        ) : backupsErrorText ? (
          <div className="mt-2 flex flex-col items-start gap-2">
            <ErrorNote message={`读不到备份列表：${backupsErrorText}`} />
            <Button onClick={() => void backups.refetch()} disabled={backups.isFetching}>
              {backups.isFetching ? '重试中…' : '重试'}
            </Button>
          </div>
        ) : backupUnavailable ? (
          <div
            className="mt-2 border border-dashed border-line px-4 py-3"
            data-testid="backups-unavailable"
          >
            <p className="text-[13px] font-semibold text-ink">备份不可用</p>
            <p className="mt-0.5 text-[12.5px] leading-[1.6] text-ink-2">
              {'当前数据库没有文件路径（例如测试或内存数据库），无法创建或列出数据库备份；「立即备份数据库」已禁用。改用文件型数据库启动后，这里会自动可用。'}
            </p>
          </div>
        ) : backupList && backupList.length > 0 ? (
          <div className="mt-2">
            <p className="text-[11.5px] text-ink-3">
              共 {backupList.length} 份（新的在前）；更旧的由保留策略自动裁剪，不需要手动删除。
            </p>
            <ul
              className="mt-1.5 flex max-h-64 flex-col gap-1 overflow-y-auto pr-1"
              data-testid="backup-list"
              aria-label="数据库备份列表"
            >
              {backupList.map((item) => (
                <BackupRow key={item.path || item.name} item={item} />
              ))}
            </ul>
          </div>
        ) : (
          <div className="mt-2 border border-dashed border-line px-4 py-3" data-testid="backups-empty">
            <p className="text-[13px] font-semibold text-ink">还没有数据库备份</p>
            <p className="mt-0.5 text-[12.5px] leading-[1.6] text-ink-2">
              {'点上面的「立即备份数据库」现在留一份；启动时遇到待应用的迁移、导入 JSON 前、彻底删除回收站项目前，也会自动留一份。'}
            </p>
          </div>
        )}
      </div>

      <SettingRow
        name="回收站"
        desc="移出清单的项目先放在这里，可以恢复或彻底删除"
        note="彻底删除只删清单里的记录，磁盘上的仓库始终不动"
      >
        <Button
          onClick={openTrash}
          title={trashError ? '打开回收站（暂时读不到数量）' : '打开回收站'}
        >
          <Trash2 size={13} aria-hidden />
          {trashCount > 0 ? `回收站（${trashCount}）` : '回收站'}
        </Button>
      </SettingRow>

      <SettingRow
        name="数据库结构"
        desc="表结构与迁移的指纹；排查版本 / 迁移不一致时看"
        note="只读；读不到会如实说"
      >
        {schema.isPending ? (
          <span className="font-mono text-[12px] text-ink-3">…</span>
        ) : schemaError || !schema.data ? (
          <span
            className="font-mono text-[12px] text-signal-bad"
            title={`读不到结构指纹：${schemaError ?? '服务端没应答'}`}
          >
            读不到结构指纹
          </span>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5">
            <span className="font-mono text-[12px] text-ink" title={schema.data.fingerprint}>
              {shortFingerprint(schema.data.fingerprint)}
            </span>
            <span
              className="text-[11.5px] text-ink-3"
              title={`已应用 ${schema.data.applied.length} 个 / 代码里有 ${schema.data.migrations.length} 个迁移`}
            >
              {schema.data.migrations.length} 个迁移
            </span>
            {schemaMismatch ? (
              <span
                className="font-mono text-[11.5px] text-signal-bad"
                title="库里的结构指纹与当前程序算出来的不一致，迁移可能没跑完或版本对不上"
              >
                不一致
              </span>
            ) : null}
          </div>
        )}
      </SettingRow>

      {/*
        排查与日志：放在本组最底部。块本身带标题与说明（`LogsBlock`），这里只负责挂载；
        日志读取与诊断包导出都在块内（`features/data/queries.ts` 的 `useLogsInfo` /
        `useCreateDiagnostics`），不在这一层再拼一遍请求。
      */}
      <LogsBlock />
    </SettingGroup>
  )
}

/**
 * 备份列表的一行：label + 文件名（等宽，title 给全路径）+ 相对时间（title 给 ISO）
 * + 大小。**没有删除 / 恢复按钮**：保留策略自动裁剪；恢复必须关闭应用后手动替换
 * 数据库文件（见区块说明）。
 */
function BackupRow({ item }: { item: BackupInfo }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-[3px] border border-line-soft bg-panel px-2.5 py-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="text-[12.5px] font-medium text-ink">{item.label}</span>
        <span className="break-all font-mono text-[11.5px] text-ink-2" title={item.path}>
          {item.name}
        </span>
      </div>
      <span className="shrink-0 whitespace-nowrap text-[11.5px] text-ink-3">
        <span title={item.createdAt}>{formatRelative(item.createdAt)}</span>
        <span> · </span>
        <span title={`${item.size} 字节`}>{formatBytes(item.size)}</span>
      </span>
    </li>
  )
}
