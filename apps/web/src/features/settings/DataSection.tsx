import { useRef, useState, type ChangeEvent } from 'react'
import { Download, LoaderCircle, Trash2 } from 'lucide-react'
import { Button, ErrorNote } from '@/components/ui'
import { OpenDirectoryButton } from '@/components/OpenDirectoryButton'
import {
  useExportData,
  useImportData,
  useSchema,
  useTrash,
  type ExportResult,
  type ImportResult,
} from '@/features/data/queries'
import { ApiError } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { useUiStore } from '@/store/ui'
import { SettingGroup, SettingRow } from './SettingRow'

/**
 * 设置 →「数据」组：导出 / 导入、回收站入口、数据库结构指纹。
 *
 * 这一组存在的理由：**记录、标签、分类是你自己多年攒下来的资产**，而它们只存在
 * 本机数据目录的 SQLite 里。所以这里给三件事：
 * 1. **导出**：把资产写成文件到数据目录的 `exports/`（整个目录拷走就是一份备份）。
 *    JSON 才是恢复用的格式，Markdown 只供人阅读；
 * 2. **导入**：从 JSON 恢复。合并、不覆盖已有项目、不要求仓库目录此刻还在——
 *    换机器 / 重装系统时目录可能还没扫回来，但记录不该因此进不来；
 * 3. **回收站**：移出清单的项目先落在那里，可以恢复；入口与清单页撤销条打开的是
 *    同一个全局弹窗（`features/data/TrashDialog`）。
 *
 * **不含派生状态**：检查结论、待确认改写、回收站都不进导出——项目重新扫一遍就能
 * 再查，记录扫不回来。数据库结构指纹放在最下面：它是给排查迁移 / 版本不一致用的，
 * 读不到就如实说读不到，不拿一个假指纹冒充成功。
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

export function DataSection() {
  const openTrash = useUiStore((s) => s.openTrash)
  const exportData = useExportData()
  const importData = useImportData()
  const { data: trash, error: trashError } = useTrash()
  const schema = useSchema()

  const fileRef = useRef<HTMLInputElement>(null)
  const [exportingFormat, setExportingFormat] = useState<'json' | 'markdown' | null>(null)
  const [exported, setExported] = useState<ExportResult | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [imported, setImported] = useState<ImportResult | null>(null)
  const [importError, setImportError] = useState<string | null>(null)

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

  const trashCount = trash?.length ?? 0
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
    </SettingGroup>
  )
}
