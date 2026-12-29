import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { Dialog } from './Dialog'

/**
 * 通用弹窗**自己该管**的那几件事。
 *
 * 它们以前散在各处、各有各的缺法：自制的那版没有 Escape、没有初始焦点、
 * 也不圈焦点——键盘用户 Tab 一下就跑到底下的清单里去了，而屏幕上没有任何
 * 东西提示过这件事。
 *
 * 这一层不认识任何业务，所以这里也不装业务：只拿几个按钮和输入框当内容。
 */

describe('Dialog · 关闭', () => {
  it('Escape 关闭', () => {
    const close = vi.fn()
    render(
      <Dialog title="标题" onClose={close}>
        <input aria-label="字段" />
      </Dialog>,
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('点遮罩关闭；点弹窗里面不关', () => {
    const close = vi.fn()
    render(
      <Dialog title="标题" onClose={close}>
        <p>正文</p>
      </Dialog>,
    )
    const panel = screen.getByRole('dialog')
    const mask = panel.parentElement as HTMLElement

    fireEvent.mouseDown(panel)
    expect(close, '点在面板里不该关').not.toHaveBeenCalled()

    fireEvent.mouseDown(mask)
    expect(close, '点在遮罩上该关').toHaveBeenCalledTimes(1)
  })
})

/**
 * `lightDismiss=false`：遮罩点击与 Escape 这类**顺手**的关闭动作全部禁用。
 *
 * 给表单弹窗用：编辑到一半误触遮罩，本地 state 里的草稿就全没了
 * （`closeForm` 连 `editingId` 一起清，重开也救不回来）。刻意动作——×、取消、
 * 保存——不受影响，那是用户真的想关。
 */
describe('Dialog · lightDismiss', () => {
  it('false 时遮罩和 Escape 都关不掉，关闭按钮照常', () => {
    const close = vi.fn()
    render(
      <Dialog title="标题" onClose={close} lightDismiss={false}>
        <p>正文</p>
      </Dialog>,
    )
    const panel = screen.getByRole('dialog')
    const mask = panel.parentElement as HTMLElement

    fireEvent.mouseDown(mask)
    expect(close, '点遮罩不该关').not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(close, 'Escape 也不该关').not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(close, '关闭按钮是刻意动作，照常').toHaveBeenCalledTimes(1)
  })
})

/**
 * 两套遮罩层级：
 * - 默认 `blocking` 盖住整扇窗口（含顶部标题栏），窗口控件不可用；
 * - `tier="light"` 从标题栏下方开始（`top-9` 对应 TitleBar 的 `h-9`），顶部拖拽与
 *   最小化 / 最大化 / 关闭始终可用。
 */
describe('Dialog · tier', () => {
  it('默认 blocking：遮罩铺满整窗（含标题栏）', () => {
    render(
      <Dialog title="标题" onClose={() => {}}>
        <p>正文</p>
      </Dialog>,
    )
    const mask = screen.getByRole('dialog').parentElement as HTMLElement
    expect(mask.getAttribute('data-dialog-tier')).toBe('blocking')
    expect(mask.className).toContain('inset-0')
    expect(mask.className).not.toContain('top-9')
  })

  it('light：遮罩从标题栏下方开始，不覆盖顶部', () => {
    render(
      <Dialog title="标题" tier="light" onClose={() => {}}>
        <p>正文</p>
      </Dialog>,
    )
    const mask = screen.getByRole('dialog').parentElement as HTMLElement
    expect(mask.getAttribute('data-dialog-tier')).toBe('light')
    expect(mask.className).toContain('top-9')
    expect(mask.className).toContain('bottom-0')
    expect(mask.className).not.toContain('inset-0')
  })
})

describe('Dialog · 焦点', () => {
  it('初始焦点落在内容区第一个输入框，而不是头部那枚关闭按钮', () => {
    render(
      <Dialog title="标题" onClose={() => {}}>
        <input aria-label="第一个字段" />
        <input aria-label="第二个字段" />
      </Dialog>,
    )
    expect(document.activeElement).toBe(screen.getByLabelText('第一个字段'))
  })

  it('Tab 圈在弹窗里：最后一个 Tab 回第一个', () => {
    render(
      <Dialog title="标题" onClose={() => {}}>
        <input aria-label="字段" />
      </Dialog>,
    )
    const closeButton = screen.getByRole('button', { name: '关闭' })
    const last = screen.getByLabelText('字段')

    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(closeButton)
  })

  it('Shift+Tab 反向：第一个回到最后一个', () => {
    render(
      <Dialog title="标题" onClose={() => {}}>
        <input aria-label="字段" />
      </Dialog>,
    )
    const closeButton = screen.getByRole('button', { name: '关闭' })
    const last = screen.getByLabelText('字段')

    closeButton.focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('关闭之后焦点还给打开它的那个控件（不掉到 body 上）', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>打开</button>
          {open ? (
            <Dialog title="标题" onClose={() => setOpen(false)}>
              <input aria-label="字段" />
            </Dialog>
          ) : null}
        </>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(document.activeElement).toBe(screen.getByLabelText('字段'))

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
  })
})

describe('Dialog · 嵌套', () => {
  it('两个叠着时，Escape 只关最上面那个', () => {
    const closeOuter = vi.fn()
    const closeInner = vi.fn()
    render(
      <Dialog title="外层" onClose={closeOuter}>
        <button>外层按钮</button>
        <Dialog title="内层" onClose={closeInner}>
          <button>内层按钮</button>
        </Dialog>
      </Dialog>,
    )

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(closeInner, '内层该关').toHaveBeenCalledTimes(1)
    expect(closeOuter, '外层不该跟着一起关').not.toHaveBeenCalled()
  })
})

describe('Dialog · 无障碍与槽', () => {
  it('可访问名来自那个可见的标题（不是另写一份 aria-label）', () => {
    render(
      <Dialog title="移出清单" description="只删记录，不动磁盘" onClose={() => {}}>
        <p>正文</p>
      </Dialog>,
    )
    const dialog = screen.getByRole('dialog', { name: '移出清单' })
    const describedBy = dialog.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)?.textContent).toBe('只删记录，不动磁盘')
  })

  it('footer 是底部固定的一条，不在会滚的内容区里', () => {
    render(
      <Dialog title="标题" footer={<button>确定</button>} onClose={() => {}}>
        <p>正文</p>
      </Dialog>,
    )
    expect(screen.getByRole('button', { name: '确定' }).closest('footer')).not.toBeNull()
    expect(screen.getByText('正文').closest('footer')).toBeNull()
  })
})

/**
 * 底部那条**标准按钮**带子。
 *
 * 它是「三段式」里最容易被各个弹窗各自重写一遍的部分：右边一枚主按钮、
 * 左边一枚次要按钮、固定在底部不跟着内容滚。以前这个仓库有四处各拼一遍
 * （两处移出清单、编辑资料、更新报告），拼法还各不相同——更新报告那份甚至
 * 塞在会滚的内容里，报告一长，动作就跟着滚出视野。
 */
describe('Dialog · 底部按钮条', () => {
  it('给了 confirm 就有那条带子，右边是主按钮', () => {
    const onConfirm = vi.fn()
    render(
      <Dialog title="标题" onClose={() => {}} confirm={{ text: '保存', onClick: onConfirm }}>
        <p>正文</p>
      </Dialog>,
    )
    const save = screen.getByRole('button', { name: '保存' })
    expect(save.closest('footer')).not.toBeNull()
    fireEvent.click(save)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('不给 cancel 也有一枚「取消」，默认就是关掉', () => {
    const onClose = vi.fn()
    render(
      <Dialog title="标题" onClose={onClose} confirm={{ text: '保存', onClick: () => {} }}>
        <p>正文</p>
      </Dialog>,
    )
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('cancel 可以换文案、换动作', () => {
    const onBack = vi.fn()
    render(
      <Dialog
        title="标题"
        onClose={() => {}}
        cancel={{ text: '留下', onClick: onBack }}
        confirm={{ text: '移出', onClick: () => {} }}
      >
        <p>正文</p>
      </Dialog>,
    )
    fireEvent.click(screen.getByRole('button', { name: '留下' }))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('cancel: false 就是不要它', () => {
    render(
      <Dialog
        title="标题"
        onClose={() => {}}
        cancel={false}
        confirm={{ text: '知道了', onClick: () => {} }}
      >
        <p>正文</p>
      </Dialog>,
    )
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
    expect(screen.getByRole('button', { name: '知道了' })).toBeTruthy()
  })

  it('loading 期间主按钮不可点（避免重复提交）', () => {
    render(
      <Dialog
        title="标题"
        onClose={() => {}}
        confirm={{ text: '保存', onClick: () => {}, loading: true }}
      >
        <p>正文</p>
      </Dialog>,
    )
    expect((screen.getByRole('button', { name: /保存/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('footer 自己画时，confirm 不生效（一种给法就够）', () => {
    render(
      <Dialog
        title="标题"
        onClose={() => {}}
        footer={<button>自定义</button>}
        confirm={{ text: '保存', onClick: () => {} }}
      >
        <p>正文</p>
      </Dialog>,
    )
    expect(screen.getByRole('button', { name: '自定义' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
  })

  it('两者都不给就没有底部那条——不留一条空带子', () => {
    const { container } = render(
      <Dialog title="标题" onClose={() => {}}>
        <p>正文</p>
      </Dialog>,
    )
    expect(container.querySelector('footer')).toBeNull()
  })

  it('xwide 加宽弹窗；bodyClassName 可以完全替换内容区的默认布局', () => {
    const { container } = render(
      <Dialog
        title="设置"
        size="xwide"
        bodyClassName="flex overflow-hidden p-0"
        onClose={() => {}}
      >
        <p>正文</p>
      </Dialog>,
    )
    expect(screen.getByRole('dialog').className).toContain('max-w-[57.5rem]')
    const body = container.querySelector('[data-dialog-body]') as HTMLElement
    expect(body.className).toContain('overflow-hidden')
    expect(body.className).toContain('p-0')
    expect(body.className).not.toContain('px-5')
  })
})
