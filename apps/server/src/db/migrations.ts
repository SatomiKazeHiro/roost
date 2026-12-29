import { BUILTIN_CATEGORIES } from '@roost/core'

/**
 * Schema。**已经到了「用户数据要保」的阶段：新表 / 删表追加一条迁移，旧库启动时按序升级。**
 *
 * 历史：开发早期约定是「改结构 = 直接改 001 + 删本地库重建」（`004_project_record`
 * 就是那样来的）。但真实记录/标签/分类出现之后，删库不可接受：**新表 / 删表走追加
 * 迁移**（002–009 的新表、010 的回收站与删旧表都是这样），旧库启动时自动补上（新表
 * 只是 CREATE，不动已有行）。**改已有表的结构仍不要就地改**：那需要真正的数据搬运
 * 步骤，而不是在 001 里改一行。
 *
 * `schema_migrations` 按 id 增量执行；`schema_meta` 里另存迁移内容指纹（见 `db/schema.ts`）：
 * 已应用迁移的内容被改过、或库里出现当前程序不认识的迁移 id 时，启动会直接拒绝，
 * 绝不静默按错误的结构读写。所以**已经发布出去的 migration SQL 不要再改**——要改结构
 * 就追加新迁移（注释也算在指纹里）。
 */
export const migrations = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE projects (
        id          INTEGER PRIMARY KEY,
        name        TEXT NOT NULL,
        path        TEXT NOT NULL UNIQUE,          -- 本地绝对路径，仅存本地 DB，不外泄
        remote_url  TEXT,                          -- origin URL，可为空（纯本地项目）
        category    TEXT NOT NULL DEFAULT '',      -- 自由字符串，只管分组与筛选，不带行为
        is_own      INTEGER NOT NULL DEFAULT 0,    -- 我自己写的项目：只作展示/筛选（检查范围由 paused/archived 决定）
        record      TEXT NOT NULL DEFAULT '',      -- 你自己写的那段（怎么找到的、想法）
        added_at    TEXT NOT NULL,                 -- ISO 时间
        sort_order  INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE tags (
        id    INTEGER PRIMARY KEY,
        name  TEXT NOT NULL UNIQUE,
        color TEXT
      );

      CREATE TABLE project_tags (
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY (project_id, tag_id)
      );

      CREATE INDEX idx_projects_category ON projects(category);
      CREATE INDEX idx_project_tags_tag ON project_tags(tag_id);

      -- path 原有 UNIQUE 是区分大小写的，而 Windows 的文件系统不区分：
      -- 同一个目录可以用不同大小写写进清单两条（状态查两次、DELETE 只删一条）。
      -- 这里在库层再兜一道（应用层 pathExists 也按 lower 比较，两边语义一致）。
      -- 用部分索引：path 为空的记录不参与。
      CREATE UNIQUE INDEX idx_projects_path_ci
        ON projects(lower(path)) WHERE path IS NOT NULL;
    `,
  },
  {
    id: '002_settings',
    sql: `
      -- 键值设置：超时 / 并发 / 扫描目录那几个参数。本机单用户工具，不做正经的配置系统。
      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    id: '003_project_logos',
    sql: `
      -- 从仓库里认出来的 logo。**一张结论表**（和 project_transports / repo_state 同一类）：
      -- 存「选中了哪个文件」+「得出它时 README 的指纹」，**不存图片本身**
      -- （不变量：能从仓库自己读出来的不存）。
      --
      -- path 为 NULL = 识别过了、这个项目没有 logo。那是个结论，不是「还没算」——
      -- 分不开的话，每次打开清单都要把没有 logo 的项目重算一遍。
      -- stamp 与当前指纹不一致 = 结论过期（README 变了），下次请求时才重算。
      CREATE TABLE project_logos (
        project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        path       TEXT,
        stamp      TEXT NOT NULL,
        picked_at  TEXT NOT NULL
      );
    `,
  },
  {
    id: '004_categories',
    /*
      分类表。**加一张新表就追加一条**（改已有表的结构仍然是改 001 + 删库）。

      这里最关键的一点：种子的 key 与 `projects.category` 里**已经存着的值完全一样**
      （`knowledge-base` / `backups` / `experiments` / `tools`），所以这张表不涉及任何
      数据迁移——它只是给那些值补上「显示名 + 图标 + 是不是内置」。

      种子从 `BUILTIN_CATEGORIES` 生成而不是手写一遍：那份常量同时是前端的兜底来源，
      两处各写一份必然漂开（这个仓库已经吃过一次「同一个名字两处定义」的亏）。

      **故意没有指向 projects 的外键**：未分类在库里是**空串**，它不是这张表的一行，
      加了外键那种项目就写不进去。存在性校验因此落在应用层
      （`repos/categories.ts` 的 `isAssignableCategory`）。
    */
    sql: `
      CREATE TABLE categories (
        key        TEXT PRIMARY KEY,           -- 唯一标识；projects.category 存的就是它
        label      TEXT NOT NULL,              -- 显示名，用户分类可改
        icon       TEXT,                       -- 可选图标名
        builtin    INTEGER NOT NULL DEFAULT 0, -- 内置项不可改名、不可删
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX idx_categories_sort ON categories(sort_order);

      INSERT INTO categories (key, label, icon, builtin, sort_order) VALUES
        ${BUILTIN_CATEGORIES.map(
          (c) => `('${c.key}', '${c.label}', '${c.icon}', 1, ${c.sortOrder})`,
        ).join(',\n        ')};
    `,
  },
  {
    id: '005_categories_label_unique',
    /*
      分类显示名的唯一索引。**库层兜底**，与 `projects.path` 同一个两层结构：
      应用层那条规则（`categoryLabelProblem`）负责给「跟谁撞了」这种好消息，
      这一层负责兜**并发**——两个同名请求同时通过应用层检查时，只有一条能落库。

      ⚠️ **它压不掉「内部多空格」**：索引表达式是 `lower(trim(label))`，trim 只去两头，
      于是『AI  项目』与『AI 项目』在它眼里是两个不同的值。那一段由应用层的
      `normalizeCategoryLabel` 负责（**写入之前**就把内部连续空白压成一个）。
      两张网合起来才是完整的规则——只留索引会漏，只留应用层会让并发穿透。

      加它之前查过现有数据：本机库里只有内置四条，`lower(trim(label))` 无重复，
      所以建索引是安全的。真有违反的行时 SQLite 会直接报错、迁移失败——那时要做的是
      把那些行改掉，**不是**把索引去掉。
    */
    sql: `
      CREATE UNIQUE INDEX idx_categories_label_unique ON categories(lower(trim(label)));
    `,
  },
  {
    id: '006_project_transports',
    /*
      「这个项目走哪条传输方式走通过」——**一条结论，不是事实来源**。
      事实（origin 地址）永远从仓库自己读，这张表只记「上次哪条路通了」。

      为什么需要它：某个项目的 origin 是 HTTPS，`git fetch` 报连接被重置/443 连不上，
      而同一分钟别的 SSH 项目 fetch 成功。没有这张表，每次检查/自动 fetch 都要先把
      那条注定失败的 21 秒超时**再踩一遍**，才知道该换路；记住之后，换过去的
      那条路就是首选（见 core 的 `fetchWithFallback` 与 `FETCH_TIMEOUT` 那段注释）。

      **只记结论、不做任何 URL 改写**：不 `remote set-url`、不碰 `.git/config`。
      用户改了 remote（换仓库、换主机）时，core 会发现「记住的那条路与当前地址
      对不上」而退回规范顺序，不需要迁移或清理。

      transport 只有 'https' / 'ssh' 两种取值；没有记录 = 还没成功走过任何一条。
      外键级联：项目删了，这条结论跟着走。
    */
    sql: `
      CREATE TABLE project_transports (
        project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        transport  TEXT NOT NULL,   -- 'https' | 'ssh'
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '007_repo_state',
    /*
      每个仓库一行的「当前状态」——**主体业务表**。

      ## 为什么要它（这是 `docs/软件定位.md` §10 的第一行）

      在这张表之前，同一个事实有三种读法：清单的「差异」列现场读本地 refs、
      「状态」列从旧的检查流水里挑最新一行（相关子查询 + 解析 detail 的 JSON）、
      提交列表只在检查任务的内存里。三个都"对"，但**谁也不是权威**，于是每加一个
      字段都要在三处保证一致。

      现在：一个仓库一条数据，`sync()` 是唯一的写入者，读的人只读这一行。

      ## 与旧检查流水的分工

      - 这张表 = **当前值**（一个项目一行，覆盖写）；
      - 旧检查流水表 = **流水**（追加、只写不读）；它已经退出读路径，并在 010 里
        彻底删除——当前结论只住这一张表。

      `checked_at` 与 `attempt_at` 分开是刻意的：一次失败的同步**不该**把上一次
      好结论擦掉（那会让「上次看是最新」在断网时变成「没查过」），但失败本身要看得见
      ——于是好结论留在 `checked_at`/`status`/…，失败写进 `attempt_at`/`error`。

      `ahead`/`behind` 允许 NULL：读不出来与 0 是两件事（0 = 一样多，NULL = 没读到）。
    */
    sql: `
      CREATE TABLE repo_state (
        project_id   INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        checked_at   TEXT NOT NULL,               -- 最近一次**合格**同步的时间
        status       TEXT NOT NULL,               -- UpdateStatus（behind / up_to_date / …）
        ahead        INTEGER,                     -- NULL = 没读到，不是 0
        behind       INTEGER,
        verdict      TEXT,                        -- '推不推荐更新'那个结论；NULL = 没算出来
        can_pull     INTEGER NOT NULL DEFAULT 0,  -- 此刻是不是真有东西可拉
        upstream_sha TEXT,                        -- 下次判「作者改写历史」的基线
        incoming     TEXT NOT NULL DEFAULT '[]',  -- 要拉进来的前几条提交（JSON）
        attempt_at   TEXT NOT NULL,               -- 最近一次**尝试**（成功或失败）
        attempt_status TEXT NOT NULL,             -- 最近一次尝试得出的状态（失败时是 error / no_remote…）
        error        TEXT                         -- 最近一次尝试的失败原因（JSON）；NULL = 没失败
      );
    `,
  },
  {
    id: '008_rewrite_alerts_and_scoped_baselines',
    /*
      改写告警的持久化 + 带作用域的基线。

      ## 为什么 `repo_state.upstream_sha` 不够

      旧基线只是一个裸 SHA：在 main 上记的值拿去问 feature，答案必然是「不是祖先」，
      于是切分支就假警报；fork 仓库里 origin 与 upstream 两个 remote 还会抓错对象。
      新表把基线记成 `{remote, upstreamRef, sha}`——只对同一条上游分支生效
      （解析见 core 的 `upstream.ts`）。

      旧列保留只为了兼容既有读法与旧用例；新代码一律读 `upstream_baselines`。

      ## 为什么告警要单独一张表

      `rewritten` / `unrelated` 必须**只由用户点「我已确认，继续」解除**：
      下一轮 auto-fetch、再次检查、切分支、换 remote 都不能把它清掉。
      如果把它只存在 `repo_state` 的 verdict 里，下一次合格同步会按新基线重算、
      把 rewritten 覆盖回 safe（实测过：第二轮就自清）。所以告警独立成行，
      `acknowledged_at` 为空 = 仍待确认；`repo_state` 的 attention 与更新闸都看它。

      作用域字段也存下来：告警解除时要按它把基线推进到当时观察到的上游；
      用户换 remote 后旧告警仍保留（直到确认），但不会拿旧作用域去判新上游。
    */
    sql: `
      CREATE TABLE upstream_baselines (
        project_id   INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        remote       TEXT NOT NULL,               -- 当前分支跟踪的 remote 名（fork 可能是 upstream）
        upstream_ref TEXT NOT NULL,               -- 远程分支 ref，例如 refs/heads/main
        sha          TEXT NOT NULL,               -- 上次见过的上游提交
        updated_at   TEXT NOT NULL
      );

      CREATE TABLE rewrite_alerts (
        project_id      INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        remote          TEXT NOT NULL,
        upstream_ref    TEXT NOT NULL,
        baseline_sha    TEXT,                     -- 消失的旧基线；unrelated 且无基线时可为 NULL
        observed_sha    TEXT NOT NULL,            -- 产生/更新告警时看到的新上游
        verdict         TEXT NOT NULL,            -- 'rewritten' | 'unrelated'
        detected_at     TEXT NOT NULL,            -- 第一次检测到这次改写的时间
        acknowledged_at TEXT,                     -- NULL = 待确认；非空 = 已确认（只作记录）
        acknowledged_sha TEXT                     -- 确认时推进到的上游提交
      );

      CREATE INDEX idx_rewrite_alerts_pending
        ON rewrite_alerts(project_id) WHERE acknowledged_at IS NULL;
    `,
  },
  {
    id: '009_project_flags',
    /*
      每仓控制（第 2 批）：暂停自动检查 / 归档。

      ## 为什么是独立表而不是给 projects 加列

      `001` 里的 `projects` 是主体表，仓库的迁移约定是「加新表追加 migration；
      改旧表结构就删库重建」。用户已经有真实数据（记录/标签/分类/历史），
      为了两个布尔值删库不可接受；`ALTER TABLE ADD COLUMN` 又违背这份文件头
      的约定。追加一张**一对一的新表**两头都不牺牲：旧库直接建新表即可，
      没有这一行的项目按 `paused=0, archived=0` 处理（COALESCE）。

      ## 两个标志的语义（已拍板）

      - `paused`：留在清单里、仍可手动同步/更新；auto-fetch 与默认批量检查跳过；
      - `archived`：默认从主列表隐藏（`includeArchived=1` 可看），不参与自动检查、
        批量检查、批量更新；记录/标签/分类都保留，可恢复。

      `is_own` 不在这张表里：它不再是「跳过检查」的依据，只作展示与筛选。
    */
    sql: `
      CREATE TABLE project_flags (
        project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        paused     INTEGER NOT NULL DEFAULT 0,
        archived   INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX idx_project_flags_archived ON project_flags(archived);
    `,
  },
  {
    id: '010_data_safety',
    /*
      数据安全（第 3 批）：回收站快照 + 删掉只写不读的检查流水表。

      ## 为什么回收站是快照表，而不是给 projects 加 `deleted_at`

      移出清单现在要能撤销，而且撤销必须把用户真正在意的东西原样还回来：
      标签（含颜色）、分类、记录、加入时间、我自己的、排序、暂停/归档，以及**搜索
      与排序依赖的派生结论**（`repo_state`、作用域基线、待确认改写告警）。如果只是
      给 projects 加一列 `deleted_at`，项目就还在 subjects 表里；而删除项目时
      那些一对一/多对多的子表会被外键级联清掉，恢复时就得凭空重建——待确认告警
      一旦丢失，更新闸就悄悄松开了，那是这批最不能出的错。

      所以删除 = **在事务里把项目连同子表原始行整行快照进 project_trash，再删项目**；
      恢复 = 按快照原样写回（project_id 映射到新 id）。`original_id` 故意不是外键：
      项目行已经不存在了，它只是「原 id 空闲就沿用」的线索。磁盘上的仓库目录一个
      字节都不动。`project_logos` / `project_transports` 是能从仓库重算的结论，不进快照。

      ## 为什么 001 不再建 update_checks、010 还要 DROP

      `update_checks` 从来没有任何读路径（当前状态在 `repo_state`），却每次 sync
      都追加一行并定时裁剪——纯写放大。新库由 001 直接不建；旧库里它在这里删掉。
      `DROP TABLE IF EXISTS` 让新旧库走同一条路，也不会因为重复执行报错。
    */
    sql: `
      CREATE TABLE project_trash (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        original_id     INTEGER NOT NULL,          -- 删除前的 projects.id（恢复时 id 空闲就沿用）
        name            TEXT NOT NULL,
        path            TEXT NOT NULL,
        remote_url      TEXT,
        is_own          INTEGER NOT NULL DEFAULT 0,
        category        TEXT NOT NULL DEFAULT '',
        record          TEXT NOT NULL DEFAULT '',
        added_at        TEXT NOT NULL,
        sort_order      INTEGER NOT NULL DEFAULT 0,
        paused          INTEGER NOT NULL DEFAULT 0,
        archived        INTEGER NOT NULL DEFAULT 0,
        tags_json       TEXT NOT NULL DEFAULT '[]', -- [{name,color}]：名字 + 当时的颜色
        repo_state_json TEXT,                       -- 删除前 repo_state 原始行（JSON，可空）
        baseline_json   TEXT,                       -- 删除前 upstream_baselines 原始行（JSON，可空）
        alert_json      TEXT,                       -- 删除前 rewrite_alerts 原始行（JSON，可空）
        deleted_at      TEXT NOT NULL
      );

      CREATE INDEX idx_project_trash_deleted ON project_trash(deleted_at DESC);

      DROP TABLE IF EXISTS update_checks;
    `,
  },
  {
    id: '011_agent',
    /*
      Agent 对话（docs/AGENT.md）：会话与消息。

      - `agent_sessions`：全局线程，不绑定项目。标题取首条用户消息截断（可手动重命名），
        列表按最近更新倒序；删除是永久删除，消息靠外键级联清掉。
      - `agent_messages`：一行 = 对话里的一个条目。
        - role='user'：用户消息；
        - role='assistant'：模型回复（`content` 流式写入；`tool_calls_json` 保存本轮
          工具调用；`status` 记录 streaming/done/stopped/interrupted/error）；
        - role='tool'：工具结果（`tool_call_id` 对应 assistant 的 tool_calls；`tool_name`
          给界面显示折叠行与关键参数）。
        `kind` 区分普通文本、工具步骤与更新提议卡片；提议的仓库清单与执行结果放在
        `meta_json`（不改 verdict，也不落库新的「Agent 建议」字段）。
      - 会话与消息**不进 JSON 导出**；整库备份自动包含。
      - 服务重启时残留的 `streaming` 消息在启动时标为 `interrupted`（可重发）。

      只追加新表，不动 001–010 的已有表结构。
    */
    sql: `
      CREATE TABLE agent_sessions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        title      TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE agent_messages (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id      INTEGER NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        role            TEXT NOT NULL,                 -- 'user' | 'assistant' | 'tool'
        kind            TEXT NOT NULL DEFAULT 'text',  -- 'text' | 'tool_step' | 'proposal'
        content         TEXT NOT NULL DEFAULT '',
        tool_call_id    TEXT,
        tool_name       TEXT,
        tool_calls_json TEXT,                          -- [{id,name,arguments}]（assistant 的工具调用）
        status          TEXT NOT NULL DEFAULT 'done',  -- 'streaming' | 'done' | 'stopped' | 'interrupted' | 'error'
        error           TEXT,
        meta_json       TEXT,                          -- 展示附加信息（提议卡片清单与结果等）
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      CREATE INDEX idx_agent_messages_session ON agent_messages(session_id, id);
    `,
  },
] as const
