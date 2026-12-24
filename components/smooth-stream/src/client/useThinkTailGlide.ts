/** Read and advance the reasoning tail on the shared document clock. */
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
    let previous = { lastMs: 0, velocity: 0, scrollHeight: 0 }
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
        const frame = thinkTailFrame(previous, { ...geometry, reduced }, now)
        previous = frame
        writeRef.current = frame.write
        if (frame.again) invalidate()
        return frame.again
      },
      onWrite: () => {
        const write = writeRef.current
        writeRef.current = null
        if (write !== null && followActiveRef.current && !userScrolledRef.current) el.scrollTop = write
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
