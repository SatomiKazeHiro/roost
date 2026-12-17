import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { ATTENTION_VALUES, builtinCategoryList, type ProjectListItem } from '@git-nest/core'
import { server } from '@/test/mocks/server'
import { useUiStore } from '@/store/ui'
import { FilterPanel } from './FilterPanel'

/**
 * 左栏「分类」那一段显示的是**配置里的 label**，不是 key。
 *
 * 由来：分类从编译期的枚举变成用户可以自己加的名单之后，那一段一度还在用静态的
 * 翻译表 → 用户建一个叫「AI 项目」的分类（key 是服务端生成的 `ai`），左栏里就会
 * 出现 `ai` 这种 key。这条用例就是钉这件事：**看到的是名字，不是标识符**。
 *
 * 夹具刻意让两者不同（`zebra` / 「AI 项目」），并且额外断言 key **不该**出现在
 * 界面上——只断言「有 AI 项目」的话，一个既显示 key 又显示 label 的实现也能过。
 */
const project = (category: string): ProjectListItem =>
  ({
    id: 1,
    name: 'one',
    path: 'D:/repos/one',
    remoteUrl: null,
    isOwn: false,
    category,
    record: '',
    addedAt: '2026-10-01T00:00:00Z',
    sortOrder: 1,
    tags: [],
    latestCheck: null,
    lastAttempt: null,
    attention: 'unchecked',
    hasLogo: false,
    projectType: null,
  }) as ProjectListItem

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <FilterPanel />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  useUiStore.getState().clearFilters()
  useUiStore.setState({ showArchived: false })
})

describe('FilterPanel · 分类那一行', () => {
  it('显示配置里的 label；key 不出现在界面上', async () => {
    server.use(
      http.get('/api/categories', () =>
        HttpResponse.json({
          categories: [
            ...builtinCategoryList(),
            { key: 'zebra', label: 'AI 项目', icon: null, builtin: false, projectCount: 1 },
          ],
        }),
      ),
      http.get('/api/projects', () =>
        HttpResponse.json({ projects: [project('zebra')], total: 1 }),
      ),
    )

    renderPanel()

    expect(await screen.findByRole('button', { name: /AI 项目/ })).toBeTruthy()
    expect(screen.queryByText('zebra')).toBeNull()
  })

  /** 「分类」那一段：第 0 枚以外的条目按钮都在这里面找 */
  async function categorySection() {
    const heading = await screen.findByRole('heading', { name: '分类' })
    const section = heading.closest('section')
    expect(section, '找不到「分类」那一段').not.toBeNull()
    return within(section as HTMLElement)
  }

  it('一个分类都还没用时：不显示「未分类」桶，空段说「还没有分类」', async () => {
    server.use(
      http.get('/api/categories', () => HttpResponse.json({ categories: builtinCategoryList() })),
      http.get('/api/projects', () =>
        HttpResponse.json({
          projects: [project(''), { ...project(''), id: 2 }],
          total: 2,
        }),
      ),
    )

    renderPanel()

    const section = await categorySection()
    /*
      此刻「未分类」和「全部仓库」装着同一批项目，它是全部桶的复制品，还占一枚特殊
      图标——不如让这一段坦白说「还没有分类」。配置里那四个内置分类没有项目用着，
      本来就不显示（这一段数的是项目，不是配置）。
    */
    expect(section.queryByRole('button', { name: /未分类/ })).toBeNull()
    expect(section.getByText('还没有分类')).toBeTruthy()
  })

  it('有了真实分类后：「未分类」桶出现，点它筛的是空串（不是「未分类」这三个字）', async () => {
    server.use(
      http.get('/api/categories', () =>
        HttpResponse.json({
          categories: [
            ...builtinCategoryList(),
            { key: 'zebra', label: 'AI 项目', icon: null, builtin: false, projectCount: 1 },
          ],
        }),
      ),
      http.get('/api/projects', () =>
        HttpResponse.json({
          projects: [project('zebra'), { ...project(''), id: 2 }],
          total: 2,
        }),
      ),
    )

    renderPanel()

    const section = await categorySection()
    fireEvent.click(await section.findByRole('button', { name: /未分类/ }))
    expect(useUiStore.getState().filters.category).toBe('')
  })
})

/**
 * 分类那一行的**图标**。
 *
 * 用户的原始疑问是「设置里有图标、左栏却没有」——根因是那个 `Item` 从来没收到图标。
 * 这里钉住它的两种结局：认得出就画（一个 svg），认不出就**什么都不画**
 * （不塞占位图，那会让人以为这个分类本来就有个图标）。
 *
 * 只断言 svg 的有无、不断言是哪一个组件：那是 `icons.tsx` 那张表的事，
 * 换了图标不该让左栏的用例跟着红。
 */
describe('FilterPanel · 分类项的图标', () => {
  const withIcon = (icon: string | null) => {
    server.use(
      http.get('/api/categories', () =>
        HttpResponse.json({
          categories: [
            ...builtinCategoryList(),
            { key: 'zebra', label: 'AI 项目', icon, builtin: false, projectCount: 1 },
          ],
        }),
      ),
      http.get('/api/projects', () =>
        HttpResponse.json({ projects: [project('zebra')], total: 1 }),
      ),
    )
  }

  it('认得出图标：那一项里画出来', async () => {
    withIcon('brain')
    renderPanel()

    const row = await screen.findByRole('button', { name: /AI 项目/ })
    expect(row.querySelector('svg')).not.toBeNull()
  })

  it('**未知 key 不渲染任何东西**（名单外的名字不塞占位图）', async () => {
    withIcon('not-a-real-icon')
    renderPanel()

    const row = await screen.findByRole('button', { name: /AI 项目/ })
    expect(row.querySelector('svg')).toBeNull()
  })

  it('没设图标同样什么都不画', async () => {
    withIcon(null)
    renderPanel()

    const row = await screen.findByRole('button', { name: /AI 项目/ })
    expect(row.querySelector('svg')).toBeNull()
  })
})

/**
 * 「仓库状态」那一组的**集合守恒**。
 *
 * 由来：`ATTENTION_SQL` 把分叉判成 `decide`，而面板只画了四个桶（没有 `decide`）。
 * 后果不是"少一个选项"，而是两件更糟的事：
 * 1. 分叉的仓库行上挂着「需要确认」药丸，**面板里没有任何入口能筛出它**；
 * 2. 各桶计数加起来**小于**「全部仓库」，而它们看着仍像在报告全量。
 *
 * 所以这里**不写死那五个名字**，而是从 core 的 `ATTENTION_VALUES` **枚举**：
 * 将来再加一个取值，这三条会直接红，而不是等用户在界面上发现少了一档。
 * 断言的也是结构（数量、可达集合、计数守恒），不是中文标签——标签会改。
 */
describe('FilterPanel · 仓库状态那一组', () => {
  /** 每个桶各一个项目 */
  const onePerBucket = () =>
    ATTENTION_VALUES.map((attention, i) => ({ ...project(''), id: i + 1, attention }))

  function serveBuckets() {
    server.use(
      http.get('/api/categories', () => HttpResponse.json({ categories: builtinCategoryList() })),
      http.get('/api/projects', () =>
        HttpResponse.json({ projects: onePerBucket(), total: ATTENTION_VALUES.length }),
      ),
    )
  }

  /** 「仓库状态」那一段的按钮：第 0 枚是「全部仓库」，其余逐个对应一个 attention 取值 */
  async function statusGroupButtons() {
    const heading = await screen.findByRole('heading', { name: '仓库状态' })
    const section = heading.closest('section')
    expect(section, '找不到「仓库状态」那一段').not.toBeNull()
    return within(section as HTMLElement).getAllByRole('button')
  }

  /** 条目按钮末尾那个数字就是计数（标签里没有阿拉伯数字，取尾数不会取错） */
  const countOf = (button: HTMLElement) =>
    Number((button.textContent ?? '').replace(/\s/g, '').match(/(\d+)$/)?.[1])

  it('桶的数量 = Attention 的取值数 + 「全部仓库」', async () => {
    serveBuckets()
    renderPanel()

    const buttons = await statusGroupButtons()
    expect(
      buttons.map((b) => b.textContent),
      '这一组必须与 ATTENTION_VALUES 一一对应：少一个桶 = 那个状态永远筛不出来，且计数不加等于全部',
    ).toHaveLength(ATTENTION_VALUES.length + 1)
  })

  it('每个 Attention 取值都能被单独筛到（点一下筛、再点取消）', async () => {
    serveBuckets()
    renderPanel()

    const buttons = await statusGroupButtons()
    const reachable: string[] = []

    /*
      每枚按钮点两下：第一下按这个桶筛，第二下取消（顺带把「点一下筛、再点取消」
      这条行为也走了一遍）。**不直接改 store** —— 那是在 act 之外触发重渲染，
      会刷一屏 act 警告，而且测的也不是用户能做的动作。
    */
    for (const button of buttons.slice(1)) {
      fireEvent.click(button)
      const picked = useUiStore.getState().filters.attention
      if (picked) reachable.push(picked)

      fireEvent.click(button)
      expect(useUiStore.getState().filters.attention, '再点一下应当取消').toBeNull()
    }

    expect(
      reachable.sort(),
      '有 Attention 取值在面板里没有入口——它在行上有药丸，却筛不出来',
    ).toEqual([...ATTENTION_VALUES].sort())
  })

  it('各桶计数加等于「全部仓库」', async () => {
    serveBuckets()
    renderPanel()

    const buttons = await statusGroupButtons()
    const total = countOf(buttons[0] as HTMLElement)
    const sum = buttons.slice(1).reduce((acc, b) => acc + countOf(b), 0)

    expect(sum, '各桶计数加不等于总数 = 有状态没被任何桶装着').toBe(total)
    expect(total).toBe(ATTENTION_VALUES.length)
  })
})

/**
 * 「显示归档」开关（第 2 批）：归档默认不出现；打开后列表查询带上
 * `includeArchived=1`（计数也随之包含归档），关掉又回到默认口径。
 * 它是视图开关，不进 filters ——「清掉筛选」不该把它又藏回去。
 */
describe('FilterPanel · 显示归档', () => {
  it('默认关闭；勾上后带 includeArchived=1 重新取数，且不算「有筛选」', async () => {
    const requested: string[] = []
    server.use(
      http.get('/api/categories', () => HttpResponse.json({ categories: builtinCategoryList() })),
      http.get('/api/projects', ({ request }) => {
        requested.push(new URL(request.url).search)
        return HttpResponse.json({ projects: [project('tools')], total: 1 })
      }),
    )
    renderPanel()
    await screen.findByRole('button', { name: /可更新/ })
    expect(requested).toHaveLength(1)
    expect(requested[0]).not.toContain('includeArchived')

    const toggle = screen.getByLabelText('显示归档') as HTMLInputElement
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    await waitFor(() => expect(requested.some((q) => q.includes('includeArchived=1'))).toBe(true))
    expect(useUiStore.getState().showArchived).toBe(true)
    // 它不是 filters 里的筛选条件
    expect(useUiStore.getState().filters).toEqual({
      q: '',
      category: null,
      tag: null,
      own: null,
      attention: null,
      sort: null,
      dir: null,
    })

    fireEvent.click(screen.getByLabelText('显示归档'))
    await waitFor(() => expect(useUiStore.getState().showArchived).toBe(false))
  })
})
