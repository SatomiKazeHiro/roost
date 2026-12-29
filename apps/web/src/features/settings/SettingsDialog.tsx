import { Dialog } from '@/components/Dialog'
import { useUiStore } from '@/store/ui'
import { AgentSection } from './AgentSection'
import { CategorySection } from './CategorySection'
import { CommandsSection } from './CommandsSection'
import { DataSection } from './DataSection'
import { GitSection } from './GitSection'
import { NumberField, SettingGroup, SettingRow } from './SettingRow'
import { TagSection } from './TagSection'
import { useSaveSettings, useSettings } from './queries'

/**
 * 设置。**只有这一个界面**——原来它是一整页（`/settings`），现在是一个弹窗：
 * 在清单页改个数字不该离开你正在看的东西。旧路由已经删掉。
 *
 * 分区**按「这个设置能对你机器做什么」分**，共四组，各说各话：
 *
 * 1. 清单：怎么整理这张表（分类、标签、导入前确认）。只写本机 SQLite。
 * 2. 联网检查与更新：什么时候联网、动什么文件。自动做的事必须留痕——
 *    跑过的命令在左侧导航条的「命令日志」里查，那是排查工具，不住在这里。
 * 3. Agent 对话：用户主动发消息时才调用的模型 API（BYOK，Base URL / Key / 模型名）
 *    与发送本机路径的隐私开关；不做后台自动调用。
 * 4. 数据：记录 / 标签 / 分类的导出与导入、数据库备份（整库快照 + 自动留份）、
 *    回收站入口、数据库结构指纹。只读写本机数据库与数据目录下的 `exports/`、
 *    `backups/`，不联网、不动任何仓库；导出**不含派生状态**（检查结论 / 回收站），
 *    导入不覆盖已有项目。
 *
 * 每组内部的排版只有两种行：**单控件行**（左文字右控件，SettingRow）与
 * **通栏块**（名单/表单，自己带标题）。每行归一类——「有什么塞什么」
 * 是这套排版要避免的东西。
 */
export function SettingsDialog() {
  const open = useUiStore((s) => s.settingsOpen)
  const closeSettings = useUiStore((s) => s.closeSettings)
  const save = useSaveSettings()
  const { data: settings } = useSettings()

  if (!open) return null

  return (
    <Dialog
      title="设置"
      description="存在本机数据库里，不进任何会被提交的文件。改动立刻生效，不用重启服务。"
      size="wide"
      /* 改动实时保存，关掉不丢东西：不挡标题栏与窗口控件 */
      tier="light"
      onClose={closeSettings}
    >
      <div className="dialog-rows">
        <SettingGroup
          title="清单"
          note="只写本机的清单，不联网、不读仓库内容。「扫描目录」在它自己的弹窗里——工具条上那一枚按钮直接开它。"
        >
          <CategorySection />
          <TagSection />
          {settings ? (
            <SettingRow
              name="确认阈值"
              desc="一次加入清单超过这么多个，先问一句再动手"
              note="1–200"
            >
              <NumberField
                label="确认阈值"
                min={1}
                max={200}
                value={settings.confirmThreshold}
                onCommit={(v) => save.mutate({ confirmThreshold: v })}
              />
            </SettingRow>
          ) : null}
        </SettingGroup>

        {/*
          这一组是**唯一会让仓库联网**的。那条边界写在这一组的说明里，
          因为它横跨下面每一行——单拎到某一行下面反而会被读成「只对这一项成立」。
        */}
        <SettingGroup
          title="联网检查与更新"
          note="这一组会让仓库联网。只 fetch 远程引用，绝不碰工作区——更新永远由你勾选后触发，并且只做 fast-forward。"
        >
          <GitSection />
          <CommandsSection />
        </SettingGroup>

        <SettingGroup
          title="Agent 对话"
          note="只有你在 Agent 里发送消息时才会调用下面配置的模型 API；不做后台自动巡检。仓库信息只通过工具按需发送，scanDirs 等设置永不发送。"
        >
          <AgentSection />
        </SettingGroup>

        {/*
          「数据」这一组自己带 `SettingGroup`（说明跨导出 / 导入 / 回收站三行，
          放在组说明里比拆到每一行更清楚）。它和上面两组一样只碰本机——
          导出写到数据目录的 `exports/`，不联网、不动仓库。
        */}
        <DataSection />
      </div>
    </Dialog>
  )
}
