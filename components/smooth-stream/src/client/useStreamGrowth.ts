import { useLayoutEffect, useRef } from 'react'

// 推理与正文分属不同的 React 行，必须共用同一条高度下限。
// 在收缩发生前保留布局空间，避免浏览器先钳制 scrollTop 再被跟随器拉回。
interface FloorHolder {
  acquire: () => () => void
  /** Release the held floor while an explicit disclosure collapse shrinks the flow. */
  yieldForCollapse: () => () => void
}
const floors = new WeakMap<HTMLElement, FloorHolder>()

function holdBottom(body: HTMLElement) {
  const port = body.closest<HTMLElement>('[data-conversation-scroll]')
  const flow = port?.querySelector<HTMLElement>('[data-chat-transcript]')
    ?? port?.querySelector<HTMLElement>('[data-chat-flow]')
  if (!port || !flow) return
  const existing = floors.get(flow)
  if (existing) return existing.acquire()

  let users = 0
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  let original = flow.style.minHeight
  let owned = ''
  let peak = 0
  let width = port.clientWidth
  let height = port.clientHeight
  let suspended = false
  // While a disclosure owns a height transition its contraction is intentional:
  // the viewport must stay at the shrinking floor instead of leaving a blank
  // band of held space under the conversation until the stream ends.
  let collapses = 0
  const reset = () => {
    if (owned && flow.style.minHeight === owned) flow.style.minHeight = original
    owned = ''
    peak = 0
  }
  const interrupt = () => {
    suspended = true
    reset()
  }
  let measured = 0
  const pin = () => {
    if (collapses > 0) {
      // Keep the baseline moving down with the collapsing content; pinning
      // resumes only after the transition has handed control back.
      peak = measured
      return
    }
    if (document.hidden || !height || port.scrollHeight <= height) return
    if (port.scrollHeight - height - port.scrollTop > 2) return
    if (suspended || measured <= peak || (owned && owned !== flow.style.minHeight)) return
    if (!owned) original = flow.style.minHeight
    peak = measured
    flow.style.minHeight = `${peak}px`
    owned = flow.style.minHeight
  }
  const observer = new ResizeObserver(entries => {
    const resized = width !== port.clientWidth || height !== port.clientHeight
    width = port.clientWidth
    height = port.clientHeight
    if (resized || suspended || document.hidden || !height || port.scrollHeight <= height) {
      measured = 0
      suspended = false
      return reset()
    }
    const entry = entries.find(item => item.target === flow)
    if (!entry) return
    measured = getComputedStyle(flow).boxSizing === 'border-box'
      ? entry.borderBoxSize[0]?.blockSize ?? 0 : entry.contentRect.height
    pin()
  })
  // Host 可能在尺寸回调之后才执行贴底。
  port.addEventListener('scroll', pin, { passive: true })
  observer.observe(flow)
  observer.observe(port)
  const events = ['wheel', 'pointerdown', 'touchstart', 'keydown']
  for (const event of events) port.addEventListener(event, interrupt, { passive: true, capture: true })
  const acquire = () => {
    clearTimeout(releaseTimer)
    users++
    return () => {
      if (--users) return
      // 跨过最后一行的 160ms 收尾及相邻 step 的挂载间隙。
      releaseTimer = setTimeout(() => {
        observer.disconnect()
        port.removeEventListener('scroll', pin)
        for (const event of events) port.removeEventListener(event, interrupt, true)
        reset()
        floors.delete(flow)
      }, 420)
    }
  }
  const yieldForCollapse = () => {
    collapses += 1
    reset()
    let active = true
    return () => {
      if (!active) return
      active = false
      collapses = Math.max(0, collapses - 1)
    }
  }
  floors.set(flow, { acquire, yieldForCollapse })
  return acquire()
}

/**
 * Let an in-progress disclosure collapse take the layout floor with it.
 * Returns a disposer to call once the transition has finished (or was cancelled).
 */
export function yieldStreamFloorFor(inside: Element | null): () => void {
  if (inside === null) return () => {}
  const port = inside.closest<HTMLElement>('[data-conversation-scroll]')
  const flow = port?.querySelector<HTMLElement>('[data-chat-transcript]')
    ?? port?.querySelector<HTMLElement>('[data-chat-flow]')
  const holder = flow === null || flow === undefined ? undefined : floors.get(flow)
  return holder === undefined ? () => {} : holder.yieldForCollapse()
}

// Host 负责贴底时，限制外层每帧新增的高度，内层仍按自然高度排版。
// 不改 scrollTop，也不对整个会话做 transform，避免与手动滚动竞争。
export function useStreamGrowth(active: boolean, enabled: boolean) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const pending = useRef<number | null>(null)
  useLayoutEffect(() => {
    const body = bodyRef.current
    const host = body?.parentElement
    const from = pending.current
    pending.current = null
    if (!enabled || !body || !host || typeof ResizeObserver === 'undefined') return
    // Only extend a live stream. Never animate previously loaded history.
    if (!active && from === null) return
    const releaseBottom = holdBottom(body)
    const { maxHeight, overflow } = host.style
    let target = body.getBoundingClientRect().height
    let shown = from === null || document.hidden ? target : Math.min(from, target)
    let width = body.clientWidth
    let velocity = 0
    let last = 0
    let frame = 0
    const paint = () => {
      host.style.maxHeight = `${shown}px`
      host.style.overflow = 'clip'
    }
    const tick = (now: number) => {
      frame = 0
      const dt = Math.min(40, Math.max(0, now - last))
      last = now
      // 临界阻尼的解析解。连续换行只更新目标，保留当前速度，不重启动画。
      const gap = target - shown
      const rate = 0.024
      const decay = Math.exp(-rate * dt)
      const slope = rate * gap - velocity
      shown = target - Math.max(0, (gap + slope * dt) * decay)
      velocity = (velocity + rate * slope * dt) * decay
      if (document.hidden || target - shown < 0.25) {
        shown = target
        velocity = 0
      } else {
        frame = requestAnimationFrame(tick)
      }
      paint()
    }
    let released = false
    let releaseTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleRelease = () => {
      if (active) return
      clearTimeout(releaseTimer)
      releaseTimer = setTimeout(() => {
        if (frame && !document.hidden) scheduleRelease()
        else release()
      }, 480)
    }
    const follow = () => {
      if (frame || target <= shown) return
      last = performance.now()
      frame = requestAnimationFrame(tick)
    }
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || released) return
      const size = entry.contentRect
      // A scrollbar appearing during a wrap can narrow the body by a few pixels.
      const reflow = Math.abs(width - size.width) > 24
      width = size.width
      target = size.height
      // 不重播窗口缩放、折叠或后台恢复造成的布局变更。
      if (reflow || document.hidden || target <= shown) {
        cancelAnimationFrame(frame)
        frame = 0
        velocity = 0
        shown = target
        paint()
      } else follow()
      scheduleRelease()
    })
    const release = () => {
      if (released) return
      released = true
      clearTimeout(releaseTimer)
      releaseBottom?.()
      observer.disconnect()
      cancelAnimationFrame(frame)
      host.style.maxHeight = maxHeight
      host.style.overflow = overflow
    }
    paint()
    follow()
    observer.observe(body)
    scheduleRelease()
    return () => {
      pending.current = released ? null : shown
      release()
    }
  }, [active, enabled])
  return bodyRef
}
