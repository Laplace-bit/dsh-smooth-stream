import { SEND_FLIGHT_MS, SEND_FLIGHT_EASING } from './sendFlightGeometry.ts'

interface ComposerSnapshot {
  scope: HTMLElement
  phaseAttribute: string
  session: string | null
  card: HTMLElement
  rect: DOMRectReadOnly
}

// 输入框座位也可能由父容器移动。只检查这一条祖先链，忽略光标和淡入动画。
function hasHostMovement(card: HTMLElement, scope: HTMLElement): boolean {
  for (let el: HTMLElement | null = card; el; el = el.parentElement) {
    for (const animation of el.getAnimations?.() ?? []) {
      if (animation.playState !== 'running' && !animation.pending) continue
      const effect = animation.effect as KeyframeEffect | null
      if (effect?.getKeyframes?.().some(frame =>
        'transform' in frame || 'translate' in frame || 'top' in frame || 'bottom' in frame
        || 'gridTemplateRows' in frame || 'marginTop' in frame || 'marginBottom' in frame)) return true
    }
    if (el === scope) break
  }
  return false
}

/** 让常驻 composer 平滑穿过首次发送时从 hero 到 active 的 layout 变化。 */
export function createComposerEntrance() {
  let snapshot: ComposerSnapshot | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  let stopMotion: (() => void) | undefined

  const clearSnapshot = (): void => {
    snapshot = undefined
    clearTimeout(expiry)
    expiry = undefined
  }
  const dispose = (): void => {
    clearSnapshot()
    stopMotion?.()
  }
  const capture = (card: HTMLElement | null | undefined): boolean => {
    if (card == null) return false
    const content = card.closest<HTMLElement>('[data-conversation-content][data-content-phase]')
    const scope = content ?? card.closest<HTMLElement>('[data-phase="hero"]')
    const phaseAttribute = content === null ? 'data-phase' : 'data-content-phase'
    if (scope === null || scope.getAttribute(phaseAttribute) !== 'hero') return false
    const rect = card.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return true
    dispose()
    snapshot = { scope, phaseAttribute, session: scope.getAttribute('data-conversation-session'), card, rect }
    // 发送被拒绝时，不能让之后的导航仍执行从 hero 出发的动画。
    expiry = setTimeout(clearSnapshot, 5000)
    return true
  }
  const reconcile = (): void => {
    const previous = snapshot
    if (previous === undefined) return
    const { scope, phaseAttribute, session } = previous
    if (!scope.isConnected || scope.getAttribute('data-conversation-session') !== session) {
      dispose()
      return
    }
    // 忽略 settling 以及编辑器自身的 data-phase 属性。composer 何时真正
    // 停靠到底部，由常驻的 Conversation 内容决定。
    if (scope.getAttribute(phaseAttribute) !== 'active') return
    const card = scope.contains(previous.card) ? previous.card : scope.querySelector<HTMLElement>('[data-composer-card]')
    if (card === null || typeof card.animate !== 'function') { clearSnapshot(); return }
    const finalRect = card.getBoundingClientRect()
    if (finalRect.width <= 0 || finalRect.height <= 0) return
    const dx = previous.rect.left - finalRect.left
    const dy = previous.rect.top - finalRect.top
    clearSnapshot()
    if (dy >= -0.5 || hasHostMovement(card, scope)) return
    // Keep both endpoints self-contained so the browser can composite the card
    // independently of the sticky seat and its changing layout.
    const base = getComputedStyle(card).transform
    const suffix = base && base !== 'none' ? ` ${base}` : ''
    const willChange = { value: card.style.getPropertyValue('will-change'), priority: card.style.getPropertyPriority('will-change') }
    const restore = (): void => {
      if (willChange.value === '') card.style.removeProperty('will-change')
      else card.style.setProperty('will-change', willChange.value, willChange.priority)
    }
    if (!willChange.value.split(/,\s*/).includes('transform')) {
      card.style.setProperty('will-change', willChange.value === '' || willChange.value === 'auto'
        ? 'transform' : `${willChange.value}, transform`, willChange.priority)
    }
    const frames: Keyframe[] = [
      { transform: `translate3d(${dx}px, ${dy}px, 0)${suffix}` },
      { transform: `translate3d(0px, 0px, 0)${suffix}` },
    ]
    let animation: Animation
    try {
      // 在 paint 之前反向抵消 Host 的 layout 跳变，再把真实的可编辑
      // card 移到它的原生位置。无需克隆 input，也无需写 layout。
      animation = card.animate(frames, {
        duration: SEND_FLIGHT_MS, easing: SEND_FLIGHT_EASING, fill: 'both', composite: 'replace',
      })
    } catch { restore(); return }
    let active = true
    const stop = (): void => {
      if (!active) return
      active = false
      if (stopMotion === stop) stopMotion = undefined
      animation.cancel()
      restore()
    }
    stopMotion = stop
    animation.addEventListener('finish', stop, { once: true })
    animation.addEventListener('cancel', stop, { once: true })
  }
  return { capture, reconcile, dispose }
}
