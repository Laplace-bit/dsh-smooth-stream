import { SEND_FLIGHT_MS, sendFlightEase, sendRetargetProgress } from './sendFlightGeometry.ts'

interface Offset { x: number; y: number }
interface RowSnapshot { element: HTMLElement; key: string | undefined; left: number; top: number }
interface Snapshot { rows: RowSnapshot[]; at: number; followingTail: boolean }

interface ScrollTimelineConstructor {
  new(options: { source: HTMLElement; axis: 'block' }): AnimationTimeline
}

export interface TranscriptShift {
  readonly active: boolean
  hold(): void
  refresh(settled?: boolean): void
  playAlongside(clock: Animation): void
  landing(rect: DOMRectReadOnly): DOMRectReadOnly
  scroll(): void
  finish(surface: HTMLElement): void
  adopt(surface: HTMLElement): void
  stop(): void
}

/** 在气泡时钟上移动可见的既有对话记录，但不移动新行。 */
export function createSendTranscript() {
  const snapshots = new Map<HTMLElement, Snapshot>()
  const active = new Map<HTMLElement, TranscriptShift>()

  const keyOf = (element: HTMLElement): string | undefined => {
    const anchor = element.getAttribute('data-chat-anchor-key')
    if (anchor !== null) return `anchor:${anchor}`
    const flow = element.getAttribute('data-chat-flow-key')
    return flow === null ? undefined : `flow:${flow}`
  }

  const surfacesOf = (port: HTMLElement): HTMLElement[] => {
    const root = port.querySelector<HTMLElement>('[data-chat-transcript]') ?? port.querySelector<HTMLElement>('[data-chat-flow]')
    if (root === null) return []
    const surfaces: HTMLElement[] = []
    const visit = (container: HTMLElement): void => {
      for (const child of container.children) {
        if (!(child instanceof HTMLElement)) continue
        // Host slot 和按 Turn 的 flow 可能是 display:contents。它们自身没有
        // paint box，但内含真正带锚点的消息。
        if (!child.hasAttribute('data-chat-anchor-key') && (
          child.hasAttribute('data-chat-flow') || child.getAttribute('data-slot') === 'conversation.chat.flow'
          || getComputedStyle(child).display === 'contents'
          || child.querySelector('[data-chat-anchor-key], [data-chat-flow]') !== null
        )) visit(child)
        else surfaces.push(child)
      }
    }
    visit(root)
    return surfaces
  }

  const capture = (emptyConversation = false): void => {
    snapshots.clear()
    if (emptyConversation) return
    for (const port of document.querySelectorAll<HTMLElement>('[data-conversation-scroll]')) {
      const viewport = port.getBoundingClientRect()
      const rows: RowSnapshot[] = []
      for (const child of surfacesOf(port)) {
        const rect = child.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue
        rows.push({ element: child, key: keyOf(child), left: rect.left, top: rect.top })
        if (rows.length >= 64) break
      }
      if (rows.length > 0) snapshots.set(port, { rows, at: Date.now(),
        followingTail: port.scrollHeight - port.clientHeight - port.scrollTop <= 64 })
    }
  }

  const prepare = (flow: HTMLElement): TranscriptShift | undefined => {
    const port = flow.closest<HTMLElement>('[data-conversation-scroll]')
    if (port === null) return undefined
    const snapshot = snapshots.get(port)
    if (snapshot === undefined || Date.now() - snapshot.at > 1000) return undefined
    snapshots.delete(port)
    active.get(port)?.stop()
    const scrollRange = Math.max(0, port.scrollHeight - port.clientHeight)
    let scrollTop = port.scrollTop, scrollLeft = port.scrollLeft
    const correctionRange = scrollRange + port.clientHeight * 4 + 10000
    // 原生平滑滚动与 scroll 事件可能在气泡已经在合成器上移动之后才到达。
    // 在 ScrollTimeline 上抵消原生滚动，使旧行即使在 JS 等待时也跟随气泡时钟。
    const Timeline = (window as Window & { ScrollTimeline?: ScrollTimelineConstructor }).ScrollTimeline
    let timeline: AnimationTimeline | undefined
    if (snapshot.followingTail && scrollRange > 0 && Timeline !== undefined
      && typeof CSS !== 'undefined' && CSS.supports('animation-range', '0px 100px')) {
      try { timeline = new Timeline({ source: port, axis: 'block' }) } catch {}
    }
    let landingTop = timeline === undefined ? scrollTop : scrollRange
    let replacements: Map<string, HTMLElement> | undefined
    const rows = snapshot.rows.flatMap(row => {
      let element: HTMLElement | undefined = row.element
      if (!element.isConnected || !port.contains(element)) {
        replacements ??= new Map(surfacesOf(port).flatMap(surface => {
          const key = keyOf(surface)
          return key === undefined ? [] : [[key, surface] as const]
        }))
        element = row.key === undefined ? undefined : replacements.get(row.key)
      }
      if (element === undefined || typeof element.animate !== 'function') return []
      const finalRect = element.getBoundingClientRect()
      const initial = { x: row.left - finalRect.left, y: row.top - finalRect.top + landingTop - scrollTop }
      return [{
        element,
        key: row.key,
        sourceLeft: row.left, sourceTop: row.top,
        initial,
        willChange: element.style.willChange,
        offsetAt: (time: number): Offset => {
          const remaining = 1 - sendFlightEase(time)
          return { x: initial.x * remaining, y: initial.y * remaining }
        },
        keyframes: undefined as Keyframe[] | undefined,
        animation: undefined as Animation | undefined,
        correction: undefined as Animation | undefined,
      }]
    })
    if (rows.length === 0) return undefined
    // 既有的工具组、其表头与 assistant 文本构成一个整体移动的
    // 对话记录。逐行 FLIP 增量会让原生折叠/行替换变成
    // 各自独立的轨迹，把“已编辑”项从文本处拉走。
    // 将可见组锚定到其最后一条持久消息，并共享其偏移量。
    const anchor = [...rows].reverse().find(row => row.element.hasAttribute('data-chat-flow-kind')) ?? rows[0]!
    const groupOffset = { ...anchor.initial }
    for (const row of rows) {
      Object.assign(row.initial, groupOffset)
    }
    // 只补偿本次发送尚未补齐的原生滚动。一旦
    // 到达落点，后续的回复/折叠滚动就归 Host 管，
    // 不得把消息再压回旧的尾部位置。
    const remainingScroll = (): number => Math.min(0, port.scrollTop - landingTop)
    const reachedLanding = (): boolean => remainingScroll() >= -0.5
    const correctionFrames = (): Keyframe[] => [
      { offset: 0, translate: `0px ${-landingTop}px` },
      { offset: landingTop / correctionRange, translate: '0px 0px' },
      { offset: 1, translate: '0px 0px' },
    ]
    if (timeline !== undefined) {
      try {
        const timing: KeyframeAnimationOptions & { rangeStart: string; rangeEnd: string } = {
          timeline, duration: 'auto', fill: 'both', composite: 'add',
          // 使用绝对偏移量，使反向位移始终等于 scrollTop，即使新内容
          // 或原生折叠改变了滚动总范围。
          rangeStart: '0px', rangeEnd: `${correctionRange}px`,
        }
        for (const row of rows) row.correction = row.element.animate(correctionFrames(), timing)
      } catch {
        for (const row of rows) {
          row.correction?.cancel()
          row.correction = undefined
          row.initial.y -= landingTop - scrollTop
        }
        timeline = undefined
        landingTop = scrollTop
      }
    }
    let clock: Animation | undefined
    let stopped = false
    let finished = false
    let releaseTimer: ReturnType<typeof setTimeout> | undefined
    let replacementsObserver: MutationObserver | undefined
    const handoff = new Map<HTMLElement, Animation>()
    let releasing = false
    const releaseMs = 160
    let releaseStart = 0
    let releaseOffset = 0
    let releaseClock: CSSNumberish | null = null
    const scrollCorrection = (element: HTMLElement): Animation => element.animate(correctionFrames(), {
      timeline, duration: 'auto', fill: 'both', composite: 'add',
      rangeStart: '0px', rangeEnd: `${correctionRange}px`,
    } as KeyframeAnimationOptions)
    const releaseCorrection = (element: HTMLElement): Animation => {
      const animation = element.animate([
        { translate: `0px ${releaseOffset}px` },
        { translate: '0px 0px' },
      ], { duration: releaseMs, easing: 'ease-out', fill: 'both', composite: 'add' })
      if (releaseClock !== null) animation.startTime = releaseClock
      else animation.currentTime = Math.min(releaseMs, performance.now() - releaseStart)
      return animation
    }
    const release = (): void => {
      if (stopped || releasing) return
      if (reachedLanding()) { shift.stop(); return }
      // Host 可能停在预测尾部以外的位置。用一次有界回归原生 layout
      // 替换保持的偏移量，绝不瞬跳。
      releasing = true
      releaseStart = performance.now()
      releaseOffset = remainingScroll()
      releaseClock = document.timeline?.currentTime ?? null
      for (const row of rows) {
        const previous = row.correction
        row.correction = releaseCorrection(row.element)
        previous?.cancel()
      }
      for (const [element, previous] of handoff) {
        handoff.set(element, releaseCorrection(element))
        previous.cancel()
      }
      releaseTimer = setTimeout(() => shift.stop(), releaseMs)
    }
    const progress = (): number => Math.max(0, Math.min(1, Number(clock?.currentTime ?? 0) / SEND_FLIGHT_MS))
    const frames = (offsetAt: (time: number) => Offset, from = 0): Keyframe[] => {
      const values: Keyframe[] = []
      const sample = (time: number, offset: number): Keyframe => {
        const value = offsetAt(time)
        // 叠加式的独立 translate 不会破坏输出跟随器的 transform。
        return { offset, translate: `${value.x}px ${value.y}px`, composite: 'add' }
      }
      if (from > 0) values.push(sample(from, 0))
      for (let index = 0; index <= 64; index++) {
        const time = from + (1 - from) * index / 64
        values.push(sample(time, time))
      }
      return values
    }
    type AnimatedRow = (typeof rows)[number]
    const animateRow = (row: AnimatedRow): void => {
      if (row.animation !== undefined) return
      row.element.style.willChange = row.willChange === '' || row.willChange === 'auto'
        ? 'translate' : `${row.willChange}, translate`
      row.keyframes ??= frames(row.offsetAt)
      const animation = row.element.animate(row.keyframes, { duration: SEND_FLIGHT_MS, easing: 'linear', fill: 'both' })
      row.animation = animation
      if (clock === undefined) {
        animation.pause()
        animation.currentTime = 0
      } else {
        const start = clock.startTime ?? document.timeline?.currentTime ?? null
        if (start !== null) animation.startTime = start
        else animation.currentTime = clock.currentTime
      }
      animation.addEventListener('cancel', () => {
        if (row.animation === animation) shift.stop()
      }, { once: true })
    }
    const detachRow = (row: AnimatedRow): void => {
      const animation = row.animation
      row.animation = undefined
      animation?.cancel()
      row.correction?.cancel()
      row.correction = undefined
      row.element.style.willChange = row.willChange
    }
    const reconcileRows = (records: MutationRecord[]): void => {
      if (stopped || rows.every(row => row.element.isConnected && port.contains(row.element))) return
      const missing = new Set(rows.filter(row => !row.element.isConnected || !port.contains(row.element))
        .map(row => row.key).filter((key): key is string => key !== undefined))
      if (!records.some(record => [...record.addedNodes].some(node => {
        if (!(node instanceof HTMLElement)) return false
        const ownKey = keyOf(node)
        return (ownKey !== undefined && missing.has(ownKey))
          || [...node.querySelectorAll<HTMLElement>('[data-chat-anchor-key], [data-chat-flow-key]')]
            .some(child => { const key = keyOf(child); return key !== undefined && missing.has(key) })
      }))) return
      // 仅当被捕获的 OUTER 表层被移除时才重建。流式文本
      // 和嵌套工具更新已经依附于该父级，无需重新扫描各行。
      const current = new Map(surfacesOf(port).flatMap(element => {
        const key = keyOf(element)
        return key === undefined ? [] : [[key, element] as const]
      }))
      for (const row of rows) {
        if (row.element.isConnected && port.contains(row.element)) continue
        const replacement = row.key === undefined ? undefined : current.get(row.key)
        if (replacement === undefined || replacement === row.element) continue
        detachRow(row)
        row.element = replacement
        row.willChange = replacement.style.willChange
        try {
          if (timeline !== undefined) row.correction = releasing ? releaseCorrection(replacement) : scrollCorrection(replacement)
          animateRow(row)
        } catch { shift.stop(); return }
      }
    }
    const shift: TranscriptShift = {
      get active() { return !stopped },
      hold() {
        if (stopped || clock !== undefined) return
        try { for (const row of rows) animateRow(row) } catch { shift.stop() }
      },
      refresh(settled = false) {
        if (stopped || clock !== undefined) return
        // 在 Host 完成折叠并挂载权威消息期间，让既有组保持在捕获时的位置。
        // 从这次测量中扣除我们自己保持的/滚动偏移量，然后只更新一个增量。
        const reference = anchor.element.isConnected ? anchor : rows.find(row => row.element.isConnected)
        if (reference === undefined) return
        const rect = reference.element.getBoundingClientRect()
        const held = reference.animation === undefined ? { x: 0, y: 0 } : reference.offsetAt(0)
        const scrollOffset = timeline === undefined ? 0 : remainingScroll()
        const nativeLeft = rect.left - held.x
        const nativeTop = rect.top - held.y - scrollOffset
        const nextTop = settled || timeline === undefined ? port.scrollTop : Math.max(0, port.scrollHeight - port.clientHeight)
        const offset = { x: reference.sourceLeft - nativeLeft,
          y: reference.sourceTop - nativeTop + nextTop - port.scrollTop }
        const rangeChanged = nextTop !== landingTop
        landingTop = nextTop
        scrollTop = port.scrollTop
        scrollLeft = port.scrollLeft
        for (const row of rows) {
          if (rangeChanged) (row.correction?.effect as KeyframeEffect | null)?.setKeyframes(correctionFrames())
          if (Math.abs(row.initial.x - offset.x) <= 0.1 && Math.abs(row.initial.y - offset.y) <= 0.1) continue
          Object.assign(row.initial, offset)
          row.offsetAt = time => {
            const remaining = 1 - sendFlightEase(time)
            return { x: row.initial.x * remaining, y: row.initial.y * remaining }
          }
          row.keyframes = frames(row.offsetAt)
          ;(row.animation?.effect as KeyframeEffect | null)?.setKeyframes(row.keyframes)
        }
      },
      playAlongside(master) {
        if (stopped) return
        clock = master
        try {
          // 等待播放的主动画尚无 startTime，与历史行在同一轮绘制从零开始。
          const start = master.startTime
          const time = master.currentTime ?? 0
          for (const row of rows) {
            animateRow(row)
            const animation = row.animation!
            animation.currentTime = time
            animation.play()
            if (start !== null) animation.startTime = start
          }
        } catch { shift.stop() }
      },
      landing(rect) {
        if (stopped || timeline === undefined) return rect
        // 新行本身没有补偿效果。让飞行中的
        // 气泡与既有消息最终落在相同的尾部坐标。
        return new DOMRect(rect.left, rect.top + remainingScroll(), rect.width, rect.height)
      },
      scroll() {
        if (stopped) return
        if (clock === undefined) { shift.refresh(); return }
        const dx = port.scrollLeft - scrollLeft
        // ScrollTimeline 已经抵消了预测落点以下的滚动。
        // 这里只吸收超过该落点的剩余增量；
        // 若在钳制处丢弃全部增量，旧消息会在飞行中跳动。
        const dy = timeline === undefined ? port.scrollTop - scrollTop
          : Math.max(0, port.scrollTop - landingTop) - Math.max(0, scrollTop - landingTop)
        scrollLeft = port.scrollLeft
        scrollTop = port.scrollTop
        if (finished) {
          if (!releasing && reachedLanding()) shift.stop()
          return
        }
        const at = progress()
        if ((dx === 0 && dy === 0) || at >= 1) return
        for (const row of rows) {
          const previous = row.offsetAt
          row.offsetAt = time => {
            const value = previous(time)
            const remaining = 1 - sendRetargetProgress(time, at)
            return { x: value.x + dx * remaining, y: value.y + dy * remaining }
          }
          const effect = row.animation?.effect as KeyframeEffect | null
          row.keyframes = frames(row.offsetAt, at)
          effect?.setKeyframes(row.keyframes)
        }
      },
      adopt(surface) {
        if (stopped || !finished || timeline === undefined || handoff.has(surface)) return
        // 显露出来的原生气泡必须占据覆盖层补偿后的落点，
        // 包括飞行结束后回显被替换的情况。
        try {
          const correction = releasing ? releaseCorrection(surface) : scrollCorrection(surface)
          handoff.set(surface, correction)
          for (const [element, previous] of handoff) {
            if (element === surface) continue
            previous.cancel()
            handoff.delete(element)
          }
        } catch { shift.stop() }
      },
      finish(surface) {
        if (stopped) return
        finished = true
        shift.adopt(surface)
        // 在延迟到达的原生滚动追上期间保持视觉落点。
        // 自己写 scrollTop 会被 Host 误认为读者导航，
        // 可能使它正在进行的回复跟随策略被停用。
        if (timeline === undefined || reachedLanding()) shift.stop()
        else releaseTimer ??= setTimeout(release, 1000)
      },
      stop() {
        if (stopped) return
        stopped = true
        clearTimeout(releaseTimer)
        replacementsObserver?.disconnect()
        for (const correction of handoff.values()) correction.cancel()
        handoff.clear()
        for (const row of rows) {
          row.animation?.cancel()
          row.correction?.cancel()
          row.element.style.willChange = row.willChange
        }
        if (active.get(port) === shift) active.delete(port)
      },
    }
    replacementsObserver = new MutationObserver(reconcileRows)
    replacementsObserver.observe(port, { childList: true, subtree: true })
    active.set(port, shift)
    return shift
  }

  const scroll = (event: Event): void => {
    for (const [port, shift] of active) {
      if (event.target === document || (event.target instanceof Element && event.target.contains(port))) shift.scroll()
    }
  }
  const cancelForGesture = (event: Event): void => {
    if (!(event.target instanceof Element)) return
    const port = event.target.closest('[data-conversation-scroll]')
    if (port === null) return
    for (const [owner, shift] of active) if (port.contains(owner)) shift.stop()
    for (const owner of snapshots.keys()) if (port.contains(owner)) snapshots.delete(owner)
  }
  return {
    capture, prepare, scroll, cancelForGesture,
    dispose(): void {
      snapshots.clear()
      for (const shift of [...active.values()]) shift.stop()
    },
  }
}
