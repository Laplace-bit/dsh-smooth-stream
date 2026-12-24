const tool = '[data-chat-flow-kind="tool-call"]'
const flow = '[data-chat-flow], [data-slot="conversation.chat.flow"]'

// 直接对 Host 的行做动画，不增加会破坏 :empty 和工具折叠逻辑的包装层。
export function installToolRowEntrance(enabled: () => boolean) {
  const seen = new WeakSet<Element>()
  const animations = new Set<Animation>()
  const observer = new MutationObserver(records => {
    if (document.hidden || !enabled()) return
    const rows = new Set<HTMLElement>()
    for (const { target, addedNodes } of records) {
      if (!addedNodes.length || !(target instanceof HTMLElement)) continue
      for (const node of addedNodes) {
        if (!(node instanceof HTMLElement)) continue
        if (node.matches(tool)) rows.add(node)
        if (node.matches('[data-chat-group-key]')) {
          node.querySelectorAll<HTMLElement>(tool).forEach(row => rows.add(row))
        }
      }
      if (target.matches(tool)) {
        rows.add(target)
      } else if (target.matches('[data-slot="conversation.chat.node"]') && target.parentElement?.matches(tool)) {
        rows.add(target.parentElement)
      }
    }
    const pending: HTMLElement[] = []
    const running = new Map<Element, boolean>()
    for (const row of rows) {
      if (!row.isConnected || seen.has(row) || row.closest('[hidden], [data-turn-process-hidden]')) continue
      const transcript = row.closest('[data-conversation-scroll]') ?? row.closest('[data-chat-transcript]') ?? row.closest(flow)
      if (!transcript) continue
      if (!running.has(transcript)) running.set(transcript, !!transcript.querySelector('[data-chat-running]:not([data-holding])'))
      if (!running.get(transcript)) continue
      if (row.checkVisibility?.({ contentVisibilityAuto: true, visibilityProperty: true }) === false) continue
      if (!row.animate || !row.getBoundingClientRect().height) continue
      seen.add(row)
      pending.push(row)
    }
    for (const row of pending) {
      // 单行也可能紧跟思考折叠。只裁剪绘制区域，不回缩宿主已测量的布局。
      const animation = row.animate([
        { clipPath: 'inset(0 0 100% 0)', opacity: 0 },
        { clipPath: 'inset(0 0 0% 0)', opacity: 1 },
      ], { duration: 280, easing: 'cubic-bezier(.3,0,.2,1)' })
      animations.add(animation)
      animation.onfinish = animation.oncancel = () => animations.delete(animation)
    }
  })
  observer.observe(document, { childList: true, subtree: true })
  return () => {
    observer.disconnect()
    for (const animation of animations) animation.cancel()
    animations.clear()
  }
}
