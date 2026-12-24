/** 长对话滚动时，让已完成的 turn 不参与 layout 与命中测试。 */

const MIN_TURNS = 12
const KEEP_LIVE_TURNS = 2
const FLOW_POLL_MS = 2000
// 测量刚完成的 turn 会强制遍历其全部富内容进行 layout。
// 把这项开销排除在发送飞行过程与回复最初几帧之外。
const ROW_SETTLE_MS = 750
const EXPAND_MARGIN_PX = 1200

interface OriginalStyle {
  contentVisibility: string
  containIntrinsicSize: string
  height: string
  overflow: string
  boxSizing: string
  naturalHeight: number
  collapsed: boolean
  children: Map<HTMLElement, string>
}

export function installLongTranscriptContainment(): () => void {
  if (typeof document === 'undefined') return () => {}

  let flow: HTMLElement | null = null
  let rowsRoot: HTMLElement | null = null
  let observer: MutationObserver | undefined
  let nearby: IntersectionObserver | undefined
  let pendingSync: number | undefined
  const styled = new Map<HTMLElement, OriginalStyle>()

  const restore = (row: HTMLElement): void => {
    const original = styled.get(row)
    if (original === undefined) return
    for (const [child, display] of original.children) child.style.display = display
    row.style.height = original.height
    row.style.overflow = original.overflow
    row.style.boxSizing = original.boxSizing
    row.style.contentVisibility = original.contentVisibility
    row.style.containIntrinsicSize = original.containIntrinsicSize
    nearby?.unobserve(row)
    styled.delete(row)
  }

  const expand = (row: HTMLElement, original: OriginalStyle): void => {
    if (!original.collapsed) return
    for (const [child, display] of original.children) child.style.display = display
    row.style.height = original.height
    row.style.overflow = original.overflow
    row.style.boxSizing = original.boxSizing
    row.style.contentVisibility = 'auto'
    original.collapsed = false
  }

  const collapse = (row: HTMLElement, original: OriginalStyle, measuredHeight?: number): void => {
    if (original.collapsed) return
    original.naturalHeight = Math.max(original.naturalHeight,
      measuredHeight ?? Math.ceil(row.getBoundingClientRect().height))
    row.style.containIntrinsicSize = `auto ${original.naturalHeight}px`
    original.children = new Map([...row.children]
      .filter((child): child is HTMLElement => child instanceof HTMLElement)
      .map(child => [child, child.style.display]))
    row.style.boxSizing = 'border-box'
    row.style.height = `${original.naturalHeight}px`
    row.style.overflow = 'hidden'
    row.style.contentVisibility = 'visible'
    for (const child of original.children.keys()) child.style.display = 'none'
    original.collapsed = true
  }

  const syncRows = (): void => {
    if (flow === null || rowsRoot === null) return
    const rows = [...rowsRoot.children].filter((child): child is HTMLElement =>
      child instanceof HTMLElement && child.hasAttribute('data-chat-turn'))
    const turns = [...new Set(rows.map(row => row.getAttribute('data-chat-turn')))]
    const liveTurns = new Set(turns.slice(-KEEP_LIVE_TURNS))
    const retained = new Set(rows.filter(row => !liveTurns.has(row.getAttribute('data-chat-turn'))))
    const scroller = flow.closest<HTMLElement>('[data-conversation-scroll]')
    // 少数超大回复的开销可能超过许多短 turn。保持最近两个 turn 处于活跃状态，
    // 但历史一旦跨越五页，也同样启用 containment。
    const tallHistory = turns.length > KEEP_LIVE_TURNS && scroller !== null
      && scroller.scrollHeight > scroller.clientHeight * 5
    if (turns.length < MIN_TURNS && !tallHistory) retained.clear()

    for (const row of styled.keys()) {
      if (!retained.has(row)) restore(row)
    }

    // 先读取所有尺寸再写样式，使启用过程只需一次 layout。
    const incoming = [...retained].filter(row => !styled.has(row))
    const rects = incoming.map(row => row.getBoundingClientRect())
    const port = scroller?.getBoundingClientRect()
    incoming.forEach((row, index) => {
      const rect = rects[index]
      const height = rowsRoot === flow ? Math.ceil(rect?.height ?? 0) : rect?.height ?? 0
      if (height === undefined || height <= 0) return
      const original: OriginalStyle = {
        contentVisibility: row.style.contentVisibility,
        containIntrinsicSize: row.style.containIntrinsicSize,
        height: row.style.height,
        overflow: row.style.overflow,
        boxSizing: row.style.boxSizing,
        naturalHeight: height,
        collapsed: false,
        children: new Map(),
      }
      styled.set(row, original)
      row.style.containIntrinsicSize = `auto ${height}px`
      row.style.contentVisibility = 'auto'
      // 旧的富 Codex turn 仍会在 Host 的 scroll-height layout 中留下数万个后代节点。
      // 在它们远离视口时保留已测量的行占位；在读者靠近前再展开。
      if (nearby !== undefined && rect !== undefined && port !== undefined &&
        (rect.bottom < port.top - EXPAND_MARGIN_PX || rect.top > port.bottom + EXPAND_MARGIN_PX)) {
        collapse(row, original, height)
      }
      nearby?.observe(row)
    })
  }

  const syncFlow = (): void => {
    const next = document.querySelector<HTMLElement>('[data-conversation-scroll] [data-chat-flow]')
    const nextRows = next?.querySelector<HTMLElement>(':scope > [data-slot="conversation.chat.flow"]') ?? next
    if (next === flow && nextRows === rowsRoot) return
    if (pendingSync !== undefined) window.clearTimeout(pendingSync)
    pendingSync = undefined
    observer?.disconnect()
    observer = undefined
    nearby?.disconnect()
    nearby = undefined
    for (const row of [...styled.keys()]) restore(row)
    flow = next
    rowsRoot = nextRows
    if (flow === null || typeof MutationObserver === 'undefined') return
    const scroller = flow.closest<HTMLElement>('[data-conversation-scroll]')
    // Host 现在把行放进 display:contents 槽中。其子元素仍具有普通行盒，
    // 需要相同的屏幕外展开策略。
    if (scroller !== null && typeof IntersectionObserver !== 'undefined') {
      nearby = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const row = entry.target as HTMLElement
          const original = styled.get(row)
          if (original === undefined) continue
          if (entry.isIntersecting) expand(row, original)
          else collapse(row, original)
        }
      }, { root: scroller, rootMargin: `${EXPAND_MARGIN_PX}px 0px` })
    }
    observer = new MutationObserver(() => {
      if (pendingSync !== undefined) window.clearTimeout(pendingSync)
      pendingSync = window.setTimeout(() => {
        pendingSync = undefined
        syncFlow()
        syncRows()
      }, ROW_SETTLE_MS)
    })
    observer.observe(flow, { childList: true })
    if (rowsRoot !== null && rowsRoot !== flow) observer.observe(rowsRoot, { childList: true })
    syncRows()
  }

  syncFlow()
  const poll = window.setInterval(syncFlow, FLOW_POLL_MS)
  return () => {
    window.clearInterval(poll)
    if (pendingSync !== undefined) window.clearTimeout(pendingSync)
    observer?.disconnect()
    nearby?.disconnect()
    for (const row of [...styled.keys()]) restore(row)
    flow = null
    rowsRoot = null
  }
}
