const tool = '[data-chat-flow-kind="tool-call"]'
const flow = '[data-chat-flow], [data-slot="conversation.chat.flow"]'

// 直接对 Host 的行做动画，不增加会破坏 :empty 和工具折叠逻辑的包装层。
export function installToolRowEntrance(enabled: () => boolean) {
  const seen = new WeakSet<Element>()
  const animations = new Map<Animation, Element>()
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
    const pending = []
    const busy = new Set(animations.values())
    const first = new Set<Element>()
    for (const row of rows) {
      if (!row.isConnected || seen.has(row) || row.closest('[hidden], [data-turn-process-hidden]')) continue
      const transcript = row.closest('[data-conversation-scroll]') ?? row.closest('[data-chat-transcript]') ?? row.closest(flow)
      if (!transcript?.querySelector('[data-chat-running]:not([data-holding])')) continue
      const height = row.getBoundingClientRect().height
      if (!height || !row.animate) continue
      seen.add(row)
      if (first.has(transcript)) busy.add(transcript)
      first.add(transcript)
      pending.push({ row, transcript, height, marginTop: getComputedStyle(row).marginTop })
    }
    for (const { row, transcript, height, marginTop } of pending) {
      // 并行工具与分批到达的读取行必须保留 Host 初次测量的高度。
      // 将一批已排版的行压回 0 会使浏览器钳制 scrollTop，打断原生跟随。
      const visualOnly = busy.has(transcript) || row.matches('[data-tool="read"]')
        || row.querySelector('[data-tool="read"]') !== null
      const animation = row.animate(visualOnly ? [
        { clipPath: 'inset(0 0 100% 0)', opacity: 0 },
        { clipPath: 'inset(0 0 0% 0)', opacity: 1 },
      ] : [
        { maxHeight: '0px', marginTop: '0px', overflow: 'clip', opacity: 0 },
        { maxHeight: `${height}px`, marginTop, overflow: 'clip', opacity: 1 },
      ], { duration: 280, easing: 'cubic-bezier(.3,0,.2,1)' })
      animations.set(animation, transcript)
      animation.onfinish = animation.oncancel = () => animations.delete(animation)
    }
  })
  observer.observe(document, { childList: true, subtree: true })
  return () => {
    observer.disconnect()
    for (const animation of animations.keys()) animation.cancel()
    animations.clear()
  }
}
