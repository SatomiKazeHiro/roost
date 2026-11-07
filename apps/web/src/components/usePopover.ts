import { useEffect, useId, useRef, useState, type RefObject } from 'react'

/**
 * 「一枚触发控件 + 点开才出现的浮层」的共用机制。`Select` 与 `IconPicker` 各有一份的
 * 年代结束了——portal、坐标计算、滚动重定位、关闭规则曾抄了两遍，坑也踩了两遍。
 * antd 的思路也一样：Select / DatePicker / Tooltip 底下共用一个
 * `@rc-component/trigger`，对齐这类问题「由底层解，不由每个组件自己解」。
 *
 * ## 为什么必须是 portal + JS 算坐标（而不是 CSS 挂触发点下面）
 *
 * 调用方常在**可滚动的容器**里（设置弹窗的内容区就是），`position: absolute`
 * 挂在触发点下面的浮层会被那一层 `overflow` **裁掉**（浮层两百多像素高，而触发点
 * 常常就在容器底部）。纯 CSS 的出路要么被裁、要么是 Chromium 才有的 Anchor
 * Positioning——跨浏览器前提下只有 portal 到 `document.body` + `fixed` 坐标这一条路。
 *
 * ## 坐标：量「整块控件」，向上翻用 bottom 锚定
 *
 * - **anchor 是用户眼里「那个控件」的整块**（带边框的那一层），不是里面某枚按钮：
 *   浮层与它左对齐、同宽；量里面那枚按钮的话，浮层会窄一截、左边缘也偏
 *   （「面板和输入框没对齐」就是这么来的）。
 * - **下面放不下就向上翻**：向上时用 `bottom` 锚定，于是不必知道浮层实际多高
 *   （搜索结果少的时候它是矮的）。
 *
 * ## 滚动/缩放：重新定位，绝不关闭
 *
 * 曾有一版选的是「滚一下就关掉」，理由是不用跟 rAF 节流——**那个取舍是错的，成本算
 * 在了错的一侧**：重算一帧一次微不足道，而「滚一下就得重新点开重新找」代价在用户身上。
 * 另一版把监听挂在捕获阶段却让**浮层自己网格里的滚动**也触发了重算——现在
 * `event.target` 落在浮层（或 anchor）里就整个忽略（锚点没变，根本不需要动）；
 * 外部滚动只重算坐标，一帧最多一次。
 *
 * ## 关闭只有四条
 *
 * Escape（捕获阶段 `stopPropagation`——弹窗自己也在听 Escape，不拦会两个一起关）、
 * 点外面、点中某项（调用方在 `pick` 里关）、再点触发控件（调用方在 toggle 里关）。
 * 后两条是组件自己的行为，这个 hook 只管前两条。
 */
export interface PopoverPos {
  top?: number
  bottom?: number
  left: number
  width: number
}

interface UsePopoverOptions {
  /** 定位基准：用户眼里「那个控件」的整块（量它的 rect，浮层与它左对齐） */
  anchorRef: RefObject<HTMLElement | null>
  /**
   * 关闭后焦点还给谁；不给就回到 `anchorRef`。一屏里 anchor 与真正接焦点的元素
   * 可能不是同一个（`Select`：anchor 是带边框的整块，焦点还给里面那枚按钮）。
   */
  focusRef?: RefObject<HTMLElement | null>
  panelRef: RefObject<HTMLElement | null>
  /**
   * 浮层固定宽度；不给则**与触发控件同宽**（再窄不低于 `minWidth`）。
   * 选项文字比控件长还是短，要「同宽」还是「固定宽」，由调用方按场景定。
   */
  width?: number
  /** 浮层再窄也留这么宽（只在不给 `width` 时生效） */
  minWidth?: number
  /** 下方空间小于这个值就尝试向上翻（传浮层最大高度的估计值） */
  flipHeight: number
  /** 控件与浮层之间的缝 */
  gap?: number
  /** 离窗口边缘至少留多少 */
  margin?: number
}

export function usePopover(options: UsePopoverOptions) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<PopoverPos | null>(null)
  const panelId = useId()
  /*
    options 从 ref 里读，不进 effect 的依赖：进了的话，每次渲染都要把四个 document
    监听拆一遍再装一遍——用户正拖着鼠标，装拆之间那一小段窗口里事件是没人接的。
  */
  const optionsRef = useRef(options)
  optionsRef.current = options

  const close = (restoreFocus = true) => {
    setOpen(false)
    if (restoreFocus) {
      ;(optionsRef.current.focusRef ?? optionsRef.current.anchorRef).current?.focus()
    }
  }

  useEffect(() => {
    if (!open) return

    const { anchorRef, panelRef, width, minWidth = 176, flipHeight, gap = 4, margin = 8 } =
      optionsRef.current

    const reposition = () => {
      const rect = anchorRef.current?.getBoundingClientRect()
      if (!rect) return
      const room = window.innerWidth - 2 * margin
      // 可以比控件宽（选项文字更长时读得全），但**左边缘一定与控件齐**
      const w = Math.min(width ?? Math.max(minWidth, rect.width), room)
      const below = window.innerHeight - rect.bottom
      // 下面放不下就向上翻。**翻的是上下，横向一个字都不动**
      const up = below < flipHeight + gap && rect.top > below
      const left = Math.min(
        Math.max(margin, rect.left),
        Math.max(margin, window.innerWidth - w - margin),
      )
      setPos(
        up
          ? { bottom: window.innerHeight - rect.top + gap, left, width: w }
          : { top: rect.bottom + gap, left, width: w },
      )
    }
    reposition()

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      /*
        开着就关，不要求焦点在浮层里：浮层开着时用户的 Escape 几乎一定是冲它来的
        （焦点进别处的路上，「点外面」那条已经先关了）。`stopPropagation` 拦在捕获
        阶段——弹窗自己也在 document 上听 Escape，不拦会把**两个**一起关掉。
      */
      e.stopPropagation()
      close()
    }
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      // 点外面也关。焦点跟着点击走，不抢回来——抢了等于跟用户对着干
      close(false)
    }
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        reposition()
      })
    }
    const onScroll = (e: Event) => {
      /*
        **浮层内部（或触发控件）的滚动整个忽略**：锚点没动，什么都不用做。
        这条就是一个 bug 的正面修法——不是「不许关/不许算」，而是「根本不需要动」。
      */
      const target = e.target as Node | null
      if (
        target &&
        (panelRef.current?.contains(target) === true || anchorRef.current?.contains(target) === true)
      ) {
        return
      }
      schedule()
    }

    document.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', schedule)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [open])

  return { open, setOpen, close, pos, panelId }
}
