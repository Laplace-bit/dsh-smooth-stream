/**
 * 流式显现的性能守卫。
 *
 * 流式输出期间由 rAF 循环为 EMA 平滑的帧率监视器提供采样，并跟踪回复是否在屏幕内。
 * 返回的 `shouldHoldBack` 谓词仅在帧率低于阈值且回复位于屏幕外时为 true，
 * 正好对应规范中“FPS < 30 时跳过屏幕外 DOM 更新”的规则。
 * smoother 将该谓词用作其提交否决条件。
 */

import { useCallback, useEffect, useRef } from 'react'
import { debugRuntime } from './debugRuntime.ts'
import { FrameCoordinator } from './FrameCoordinator.ts'

const FPS_THRESHOLD = 30
const FPS_ALPHA = 0.12
const RECOVER_FRAMES = 6
const MAX_FRAME_MS = 100

interface MutableFps {
  emaMs: number
  lastMs: number
  healthyRun: number
  degraded: boolean
}

export function useFpsGuard(active: boolean): {
  ref: (element: HTMLElement | null) => void
  shouldHoldBack: () => boolean
} {
  const fpsRef = useRef<MutableFps>({ emaMs: 0, lastMs: 0, healthyRun: 0, degraded: false })
  const visibleRef = useRef(true)
  const elementRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!active) return
    let lastDebugReport = 0
    const frame = (now: number): boolean => {
      const fps = fpsRef.current
      if (fps.lastMs === 0) {
        fps.lastMs = now
        return true
      }
      const rawDelta = Math.max(1, now - fps.lastMs)
      debugRuntime.reportFrame(rawDelta, now)
      const delta = Math.min(MAX_FRAME_MS, rawDelta)
      fps.lastMs = now
      fps.emaMs = fps.emaMs === 0 ? delta : fps.emaMs + FPS_ALPHA * (delta - fps.emaMs)
      const currentFps = 1000 / fps.emaMs
      if (currentFps < FPS_THRESHOLD) {
        fps.healthyRun = 0
        fps.degraded = true
      } else if (fps.degraded) {
        fps.healthyRun += 1
        if (fps.healthyRun >= RECOVER_FRAMES) fps.degraded = false
      }
      if (now - lastDebugReport >= 100) {
        debugRuntime.reportFps(currentFps, fps.emaMs, fps.degraded)
        lastDebugReport = now
      }
      return true
    }
    // 帧率监视器不再拥有自己的 rAF 链：它依附共享的 document 时钟，
    // 且仅在回复流式输出时重新挂载。
    const coordinator = FrameCoordinator.forDocument()
    const taskId = coordinator.registerTask({ onSimulate: (_dtMs, now) => frame(now) })
    return () => {
      coordinator.unregisterTask(taskId)
      fpsRef.current = { emaMs: 0, lastMs: 0, healthyRun: 0, degraded: false }
      debugRuntime.clearFps()
    }
  }, [active])

  const observerRef = useRef<IntersectionObserver | null>(null)

  const ref = useCallback((element: HTMLElement | null) => {
    elementRef.current = element
    if (observerRef.current !== null) {
      observerRef.current.disconnect()
      observerRef.current = null
    }
    if (element === null || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) visibleRef.current = entry.isIntersecting
      },
      { rootMargin: '120px 0px' },
    )
    observer.observe(element)
    observerRef.current = observer
  }, [])

  useEffect(() => {
    // React 18 StrictMode 会重放 effect cleanup，而不会解绑 DOM ref。
    if (observerRef.current === null) ref(elementRef.current)
    return () => {
      observerRef.current?.disconnect()
      observerRef.current = null
    }
  }, [ref])

  const shouldHoldBack = useCallback(() => {
    return active && fpsRef.current.degraded && !visibleRef.current
  }, [active])

  return { ref, shouldHoldBack }
}
