/**
 * 思考正文自身的贴底滚动，跑在共享的文档时钟上。
 *
 * 限高的思考框内部可以滚动，每次揭示提交都可能让它变高，滚动容器必须
 * 始终停在最新一行。具体决策在 `thinkTailGlide.ts`，这里只负责把它接到 DOM。
 *
 * 为什么用共享时钟而不是私有 rAF 链：私有链总是排在会话跟随引擎之后执行，
 * 而跟随引擎会在自己一帧的末尾写入 port 的 transform、margin 和 scrollTop。
 * 贴底的几何读取因此落在刚被写脏的 DOM 上，浏览器不得不在同一帧里再做一次
 * 布局。放到共享时钟后，测量发生在协调器的 READ 阶段（任何任务写入之前），
 * 滚动写入发生在它的 WRITE 阶段（所有写入之后）：每帧一次布局而不是两次，
 * 整个文档也只有一条 rAF 链，而不是每个思考正文各一条。
 */

import { useEffect, useRef, type RefObject } from 'react'
import { FrameCoordinator } from './FrameCoordinator.ts'
import { thinkTailFrame } from './thinkTailGlide.ts'

export interface ThinkTailGlideOptions {
  /** 承载思考正文的限高滚动框。 */
  readonly elementRef: RefObject<HTMLElement | null>
  /** 正文是否仍在流式输出：只有运行中的正文才拥有自己的阅读位置。 */
  readonly active: boolean
  /** 读者是否要求减少动效。 */
  readonly reduced: boolean
  /** 实时流是否仍拥有这个滚动容器。 */
  readonly followActiveRef: { readonly current: boolean }
  /** 读者是否已经接管了滚动位置。 */
  readonly userScrolledRef: { readonly current: boolean }
}

interface TailGeometry {
  readonly scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
}

/**
 * 流式输出期间让思考正文始终贴住尾部。
 */
export function useThinkTailGlide(options: ThinkTailGlideOptions): void {
  const { elementRef, active, reduced, followActiveRef, userScrolledRef } = options
  const geometryRef = useRef<TailGeometry | null>(null)
  const writeRef = useRef<number | null>(null)

  useEffect(() => {
    if (!active) return
    const el = elementRef.current
    if (el === null) return
    const coordinator = FrameCoordinator.forDocument(el.ownerDocument)
    let dirty = false
    const invalidate = () => {
      if (dirty || !followActiveRef.current || userScrolledRef.current) return
      dirty = true
      coordinator.requestRead()
    }
    const taskId = coordinator.registerTask({
      onRead: () => {
        if (!dirty) return
        dirty = false
        if (!followActiveRef.current || userScrolledRef.current) return
        // 只做测量。READ 阶段排在所有任务写入之前，因此这是本帧唯一一次
        // 不跟在写入之后的几何读取。
        geometryRef.current = {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }
      },
      onSimulate: (_dt, now) => {
        // 到帧执行时再检查一次：流可能已经停止、思考块可能已经折叠，或者
        // 读者在调度之后滚走了。排队中的帧不能把位置抢回来。
        const geometry = geometryRef.current
        geometryRef.current = null
        if (geometry === null || !followActiveRef.current || userScrolledRef.current) return false
        const frame = thinkTailFrame(
          { lastMs: 0, velocity: 0, scrollHeight: 0 },
          {
            scrollTop: geometry.scrollTop,
            scrollHeight: geometry.scrollHeight,
            clientHeight: geometry.clientHeight,
            reduced,
          },
          now,
        )
        writeRef.current = frame.write
        // 保留一个热帧，连续提交时不必隔帧重建时钟。无新变化时下一帧即休眠。
        return true
      },
      onWrite: () => {
        const write = writeRef.current
        writeRef.current = null
        if (write !== null) el.scrollTop = write
      },
    })
    // 限高后容器不再变高，需同时监听正文追加；同帧的多次变化只读一次。
    const mutations = new MutationObserver(invalidate)
    mutations.observe(el, { childList: true, characterData: true, subtree: true })
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(invalidate)
    resize?.observe(el)
    const fonts = el.ownerDocument.fonts
    fonts?.addEventListener('loadingdone', invalidate)
    el.addEventListener('load', invalidate, true)
    invalidate()
    return () => {
      mutations.disconnect()
      resize?.disconnect()
      fonts?.removeEventListener('loadingdone', invalidate)
      el.removeEventListener('load', invalidate, true)
      coordinator.unregisterTask(taskId)
      writeRef.current = null
      geometryRef.current = null
    }
  }, [elementRef, active, reduced, followActiveRef, userScrolledRef])
}
