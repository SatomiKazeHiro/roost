import type { FastifyPluginAsync } from 'fastify'
import type { ZodType } from 'zod'
import { detectProjectType } from '@git-nest/core/git'
import {
  batchProjectsSchema,
  createCategorySchema,
  createProjectSchema,
  createTagSchema,
  idParamSchema,
  labelProblemMessage,
  listProjectsQuerySchema,
  setProjectTagsSchema,
  updateCategorySchema,
  updateProjectSchema,
  type CreateTagInput,
  type ProjectDetail,
} from '@git-nest/core'
import type { DB } from '../db/index.ts'
import { logEvent } from '../lib/app-log.ts'
import { HttpError, badRequest, conflict, fromZodError, notFound } from '../lib/errors.ts'
import { dirExists, toAbsolutePath } from '../lib/paths.ts'
import { getRemoteUrl, clearStatusCache } from '../lib/git.ts'
import { clearRepoState } from '../repos/repo-state.ts'
import {
  getProject,
  insertProject,
  listProjects,
  pathExists,
  setProjectFlags,
  updateProject,
} from '../repos/projects.ts'
import { moveProjectToTrash } from '../repos/trash.ts'
import { createTag, listTags, setProjectTags, tagUsageCount, deleteTag } from '../repos/tags.ts'
import {
  categoryByKey,
  categoryLabelProblem,
  createCategory,
  deleteCategory,
  isAssignableCategory,
  listCategories,
  updateCategory,
} from '../repos/categories.ts'
import { scanLogos, scanProjectLogo } from '../lib/logo-scan.ts'

type InferOutput<S> = S extends ZodType<infer O, unknown> ? O : never

/** 所有请求体 / 查询参数的唯一入口：校验失败 → 422 + 逐字段说明。 */
export function parse<S extends ZodType>(schema: S, input: unknown): InferOutput<S> {
  const result = schema.safeParse(input)
  if (!result.success) throw fromZodError(result.error)
  return result.data as InferOutput<S>
}

export const projectRoutes = (db: DB): FastifyPluginAsync => {
  const app: FastifyPluginAsync = async (fastify) => {
    fastify.get('/projects', async (req) => {
      const q = parse(listProjectsQuerySchema, req.query ?? {})
      // `includeArchived` 在 schema 里是 '1' 字符串（查询参数）；repo 层要布尔
      const projects = listProjects(db, { ...q, includeArchived: q.includeArchived === '1' })
      /*
        顺手把 logo 结论算好（只算 README 指纹变了的那些，见 `lib/logo-scan.ts`）。
        放在列表这一趟里，而不是让每一行自己去请求：前端要靠一个布尔决定
        「这一行到底要不要显示图」，而那个布尔只有这里能给。
      */
      const logos = await scanLogos(db, projects)
      const types = await Promise.all(projects.map((p) => detectProjectType(p.path)))
      return {
        projects: projects.map((p, index) => ({
          ...p,
          hasLogo: logos.has(p.id),
          projectType: types[index] ?? null,
        })),
        // 这一轮还没有分页，total 就等于全部命中数；下一轮加 page/perPage 时
        // 只要把它换成真实的 COUNT，前后端都不用再动别的地方。
        total: projects.length,
      }
    })

    /**
     * 清单批量手动设置（第 2 批）：分类 / 标签 / 暂停 / 归档。
     *
     * 分类与标签只由用户显式选值（不做按目录猜分类）；标签是**整体替换**。
     * 在一个事务里改完，避免「分类改了、标签没改」的半截状态。不存在的 id
     * 不报 400（选择集可能刚被移出/归档），在 `missing` 里如实报出来。
     */
    fastify.post('/projects/batch', async (req) => {
      const input = parse(batchProjectsSchema, req.body)
      const ids = [...new Set(input.ids)]
      if (input.category !== undefined && !isAssignableCategory(db, input.category)) {
        throw badRequest(`没有这个分类：${input.category}`)
      }
      const existing = ids.filter((id) => getProject(db, id) !== null)
      const missing = ids.filter((id) => !existing.includes(id))

      const tx = db.transaction(() => {
        for (const id of existing) {
          if (input.category !== undefined) updateProject(db, id, { category: input.category })
          if (input.tagNames !== undefined) setProjectTags(db, id, input.tagNames)
          if (input.paused !== undefined || input.archived !== undefined) {
            setProjectFlags(db, id, {
              ...(input.paused !== undefined ? { paused: input.paused } : {}),
              ...(input.archived !== undefined ? { archived: input.archived } : {}),
            })
          }
        }
      })
      tx()
      clearStatusCache()
      logEvent('info', 'project.batch_updated', {
        ids,
        updated: existing.length,
        missing: missing.length,
        fields: Object.keys(input),
      })
      return { updated: existing, missing }
    })

    fastify.get('/projects/:id', async (req) => {
      const { id } = req.params as { id: string }
      const project = getProject(db, idParamSchema.parse(id))
      if (!project) throw notFound('项目')
      return {
        project: {
          ...project,
          hasLogo: (await scanProjectLogo(db, project)) !== null,
          projectType: await detectProjectType(project.path),
        },
      }
    })

    fastify.post('/projects', async (req, reply) => {
      const input = parse(createProjectSchema, req.body)
      const abs = toAbsolutePath(input.path)

      if (!dirExists(abs)) {
        throw badRequest(`目录不存在：${abs}`)
      }
      if (pathExists(db, abs)) {
        throw conflict('这个路径已经在清单里了')
      }
      /*
        分类的存在性在这里判，不在 schema 里：schema 是浏览器安全的那一份、拿不到库，
        而分类现在是**用户可以自己加**的表里的一行。空串（未分类）永远合法。
      */
      if (!isAssignableCategory(db, input.category)) {
        throw badRequest(`没有这个分类：${input.category}`)
      }

      const project = await createFromInput(db, input, abs)
      /*
        不记 record 正文（用户写的内容只进本机库）；远程地址也只记 **host**——
        完整 URL 可能带凭据/私有仓库路径，而排障只需要知道连的是哪家主机。
      */
      logEvent('info', 'project.created', {
        projectId: project.id,
        name: project.name,
        path: project.path,
        category: project.category,
        isOwn: project.isOwn,
        hasRemote: project.remoteUrl !== null,
        remoteHost: remoteHostOf(project.remoteUrl),
        hasRecord: project.record.trim() !== '',
      })
      return reply.code(201).send({ project })
    })

    fastify.patch('/projects/:id', async (req) => {
      const { id } = req.params as { id: string }
      const projectId = idParamSchema.parse(id)
      const patch = parse(updateProjectSchema, req.body)

      const existing = getProject(db, projectId)
      if (!existing) throw notFound('项目')
      const fields = Object.keys(patch)

      // 改 path = 把这个项目重新指到另一个目录，先确认那个目录真的在
      let repointed = false
      if (patch.path !== undefined) {
        const abs = toAbsolutePath(patch.path)
        if (!dirExists(abs)) throw badRequest(`目录不存在：${abs}`)
        if (pathExists(db, abs, projectId)) throw conflict('这个路径已经在清单里了')
        // **只在真的换了目录时**才算「重新指路」。编辑资料每次都带 path（哪怕只改
        // 名字），拿它跟库里那条比一次，才不会「改个名字把检查结论弄丢」。
        repointed = abs !== existing.path
        patch.path = abs
      }

      if (patch.category !== undefined && !isAssignableCategory(db, patch.category)) {
        throw badRequest(`没有这个分类：${patch.category}`)
      }

      if (!updateProject(db, projectId, patch)) throw notFound('项目')
      /*
        换目录 = 换了一本账。

        `repo_state` 是按项目存的一行（"一个仓库一行"），里面是旧目录那个仓库的
        检查时间 / 判决 / 基线 SHA / 待拉的提交。留着它，界面上就会出现「这个目录
        25 分钟前联网查过」这种不成立的话，清单那一列也会继续显示旧仓库的 ↓N。
        所以真换了路径就把它清掉，下一次检查从头记。

        派生状态（`repo_state`、作用域基线、待确认告警）由 `clearRepoState` 一起清掉：
        旧目录的结论与告警不能挂在换过目录的项目上。旧的检查流水表已删除。
      */
      if (repointed) clearRepoState(db, projectId)
      clearStatusCache()
      // 只记改了哪些字段 + 是否换目录；记录正文/新值不进日志
      logEvent('info', 'project.updated', { projectId, fields, repointed })
      return { project: getProject(db, projectId) }
    })

    /**
     * 移出清单 = **移进回收站**（第 3 批）：整行快照（含标签/派生表/待确认告警）留在
     * `project_trash`，可 `POST /api/trash/:id/restore` 恢复。
     *
     * **只动 DB，绝不动磁盘上的仓库**；恢复走 `routes/data.ts`（同一份 `repos/trash.ts`）。
     */
    fastify.delete('/projects/:id', async (req) => {
      const { id } = req.params as { id: string }
      const projectId = idParamSchema.parse(id)
      const row = db.prepare('SELECT name, path FROM projects WHERE id = ?').get(projectId) as
        | { name: string; path: string }
        | undefined
      const moved = moveProjectToTrash(db, projectId)
      if (!moved) throw notFound('项目')
      clearStatusCache()
      /*
        同一动作两条事件：`project.moved_to_trash` 归「项目写操作」一条线，
        `trash.moved` 归「回收站生命周期」一条线；按任一线索翻日志都能看到它。
      */
      logEvent('info', 'project.moved_to_trash', {
        projectId,
        trashId: moved.trashId,
        name: row?.name ?? null,
      })
      logEvent('info', 'trash.moved', {
        trashId: moved.trashId,
        projectId,
        originalId: moved.originalId,
        name: row?.name ?? null,
        path: row?.path ?? null,
      })
      return { removed: projectId, trashId: moved.trashId }
    })

    fastify.put('/projects/:id/tags', async (req) => {
      const { id } = req.params as { id: string }
      const projectId = idParamSchema.parse(id)
      const { tagNames } = parse(setProjectTagsSchema, req.body)
      if (!getProject(db, projectId)) throw notFound('项目')
      setProjectTags(db, projectId, tagNames)
      logEvent('info', 'project.tags_updated', {
        projectId,
        count: tagNames.length,
        tagNames,
      })
      return { project: getProject(db, projectId) }
    })
  }
  return app
}

export const tagRoutes = (db: DB): FastifyPluginAsync => async (fastify) => {
  fastify.get('/tags', async () => {
    const usage = tagUsageCount(db)
    return {
      tags: listTags(db).map((t) => ({ ...t, projectCount: usage.get(t.name) ?? 0 })),
    }
  })

  fastify.post('/tags', async (req, reply) => {
    const input: CreateTagInput = parse(createTagSchema, req.body)
    if (listTags(db).some((t) => t.name === input.name.trim())) {
      throw conflict('同名标签已存在')
    }
    const tag = createTag(db, { name: input.name.trim(), color: input.color ?? null })
    logEvent('info', 'tag.created', { tagId: tag.id, name: tag.name, color: tag.color })
    return reply.code(201).send({ tag })
  })

  fastify.delete('/tags/:id', async (req) => {
    const { id } = req.params as { id: string }
    const tagId = idParamSchema.parse(id)
    if (!deleteTag(db, tagId)) throw notFound('标签')
    logEvent('info', 'tag.deleted', { tagId })
    return { ok: true }
  })
}

/**
 * 分类。**风格跟着标签那一组走**（本仓库的资源接口都在这个文件里，
 * 只有按域拆出去的 `routes/updates.ts` 那几个例外）。
 *
 * 内置项（`builtin`）不能改名、不能删：它们的 key 写在每个项目的
 * `projects.category` 里，是软件自己的四个桶，不是用户的数据。
 */
export const categoryRoutes = (db: DB): FastifyPluginAsync => async (fastify) => {
  fastify.get('/categories', async () => ({ categories: listCategories(db) }))

  fastify.post('/categories', async (req, reply) => {
    const input = parse(createCategorySchema, req.body)
    const problem = categoryLabelProblem(db, input.label)
    if (problem) throw conflict(labelProblemMessage(problem))
    const category = createCategory(db, input)
    logEvent('info', 'category.created', {
      key: category.key,
      label: category.label,
      icon: category.icon,
    })
    return reply.code(201).send({ category })
  })

  fastify.patch('/categories/:key', async (req) => {
    const { key } = req.params as { key: string }
    const existing = categoryByKey(db, key)
    if (!existing) throw notFound('分类')
    if (existing.builtin) throw conflict('内置分类不能改名或改图标')

    const patch = parse(updateCategorySchema, req.body)
    // 改名才查；只改图标不碰名字。**把自己排除在外**：改成它当前的名字（或只改
    // 大小写、只加空格）必须放行
    if (patch.label !== undefined) {
      const problem = categoryLabelProblem(db, patch.label, key)
      if (problem) throw conflict(labelProblemMessage(problem))
    }
    if (!updateCategory(db, key, patch)) throw notFound('分类')
    logEvent('info', 'category.updated', { key, fields: Object.keys(patch) })
    return { category: categoryByKey(db, key) }
  })

  /**
   * 删掉一个分类。**引用它的项目退回未分类**（不是跟着一起删）。
   * 响应里的 `moved` 是给确认框用的：删之前界面得先知道会影响几个项目。
   */
  fastify.delete('/categories/:key', async (req) => {
    const { key } = req.params as { key: string }
    const existing = categoryByKey(db, key)
    if (!existing) throw notFound('分类')
    if (existing.builtin) throw conflict('内置分类不能删除')

    const result = deleteCategory(db, key)
    logEvent('info', 'category.deleted', {
      key,
      removed: result.removed,
      moved: result.moved,
    })
    return result
  })
}

async function createFromInput(
  db: DB,
  input: {
    name: string
    isOwn: boolean
    category: string
    remoteUrl: string | null
    record: string
    sortOrder?: number
  },
  absPath: string,
): Promise<ProjectDetail> {
  // 没填远程地址就从 git 里读，免得清单上写着「纯本地仓库」而实际有 origin
  const remoteUrl = input.remoteUrl ?? (await getRemoteUrl(absPath))

  const id = insertProject(db, {
    name: input.name,
    path: absPath,
    remoteUrl,
    isOwn: input.isOwn,
    category: input.category,
    record: input.record,
    ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
  })
  const project = getProject(db, id)
  if (!project) throw new HttpError(500, 'internal_error', '项目写入后读不回来')
  return project
}

/**
 * 远程地址 → 只取 host（排障日志用；**完整 URL 不进日志**）。
 * 支持 `https://user:pass@host/path` 与 `git@host:org/repo.git` 两种写法；取不出返回 null。
 */
function remoteHostOf(remoteUrl: string | null): string | null {
  if (remoteUrl === null) return null
  const raw = remoteUrl.trim()
  if (raw === '') return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw)
      return parsed.hostname === '' ? null : parsed.hostname
    } catch {
      return null
    }
  }
  // scp 风格：`[user@]host:path`（用户名/路径都不留）
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):/.exec(raw)
  return scp?.[1] ?? null
}
