import { INPUT_SELECTOR, fieldOf, isSupportedField, type CursorField } from './smoothCursorFields.ts'
import { cursorViewport, disposeCursorGeometry, measurePosition, revealComposerLine } from './smoothCursorGeometry.ts'

/*---------------------------------------------------------------------------------------------
 * 光标过渡与平滑闪烁的 CSS 改编自 Microsoft VS Code。
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See LICENSE.vscode.txt for the full notice.
 * Upstream: 552fd8b5632f28c0fe244251c61ab603b76ca644
 *--------------------------------------------------------------------------------------------*/

/*
 * 光标是按实测文本位置绘制的固定定位覆盖层。
 * 其移动沿用 VS Code viewCursors.css 的做法：使用浏览器原生的 80ms CSS
 * 过渡（默认 `ease`），而不是在每帧 JS 中推进固定比例。
 * 过渡被打断时，浏览器会从实际已绘制的位置重新设定目标；打字永远不会
 * 堆积过期的目标位置队列，时长也不依赖显示器刷新率。
 *
 * 参考：microsoft/vscode, src/vs/editor/browser/viewParts/viewCursors/
 * viewCursors.css（MIT, Copyright (c) Microsoft Corporation）。
 * 复用上游的 80ms 缓动与暂停/恢复约定（`none`
 * 对比清除内联覆盖），包括普通的跨行移动。
 * 只有覆盖层生命周期、容器滚动/布局与原生 IME 需要 DSH
 * 适配；不存在额外的打字速度或行距策略。
 */

const STYLE_ID = 'dsh-input-smooth'
const CURSOR_CLASS = 'dsh-gcursor'
const NATIVE_FALLBACK_ATTRIBUTE = 'data-dsh-smooth-native-caret'
let anchorSequence = 0
const RUNTIME_KEY = '__dshSmoothInputCursorRuntime__'
const FOLLOW_QUIET_MS = 500

/** VS Code 短暂、有限的平滑光标过渡；插值由浏览器负责。 */
const CARET_TRANSITION_MS = 80

/** 保持光标移动与上游的平滑闪烁互不干扰。 */
const CURSOR_OPACITY = 1
const BLINK_DELAY_MS = 500

interface SmoothCursorRuntime {
  dispose: () => void
}

type RuntimeWindow = Window & {
  [RUNTIME_KEY]?: SmoothCursorRuntime
}

interface CaretGeometry {
  x: number
  y: number
  width: number
  height: number
}

const CSS = [
  // 1) 在所有受支持的控件上隐藏原生光标。
  `${INPUT_SELECTOR}{caret-color:transparent!important}`,
  // 2) IME 保留原生编辑器/选区以放置候选框，但也可以
  //    使用同一套平滑覆盖层。仅在测量失败时恢复原生绘制；
  //    单靠 caret-color 永远不会移动真正的组合选区。
  `${INPUT_SELECTOR.split(',').map(selector => `${selector}[${NATIVE_FALLBACK_ATTRIBUTE}]`).join(',')}{caret-color:auto!important}`,
  '[data-composer-card] textarea::placeholder,[data-question-key] input[type=text]::placeholder{transition:opacity .2s ease}',
  '[data-composer-card] textarea:focus::placeholder,[data-question-key] input[type=text]:focus::placeholder{opacity:.4}',
  // 3) 上游的平滑移动与闪烁，改用插件作用域内的类名。原生
  //    可见性/IME 交接必须立即隐藏，而不是让第二个光标淡出。
  `.${CURSOR_CLASS}{position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647;width:2px;height:1.2em;background:var(--dsw-alias-brand-primary,#4f6ef7);border-radius:1px;opacity:${CURSOR_OPACITY};will-change:translate;transition:translate ${CARET_TRANSITION_MS}ms}`,
  `.${CURSOR_CLASS}.dsh-hidden{opacity:0!important;transition:none!important}`,
  `.${CURSOR_CLASS}.dsh-moving{animation:none;opacity:${CURSOR_OPACITY}}`,
  `.${CURSOR_CLASS}.dsh-smooth-blink{animation:dsh-cursor-smooth .5s ease-in-out 0s 20 alternate}`,
  '@keyframes dsh-cursor-smooth{0%,20%{opacity:1}60%,100%{opacity:0}}',
  '@media (prefers-reduced-motion:reduce){.dsh-gcursor{animation:none!important;transition:none!important}}',
].join('\n')

export interface SmoothCursorOptions {
  durationMs?: number
  blink?: boolean
}

export function installSmoothInputCursor(options: SmoothCursorOptions = {}): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const runtimeWindow = window as RuntimeWindow
  if (runtimeWindow[RUNTIME_KEY]) return () => {}
  const style = document.getElementById(STYLE_ID) ?? document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = 'dsh-smooth-cursor'
  style.dataset.pluginCss = STYLE_ID
  const duration = options.durationMs ?? CARET_TRANSITION_MS
  style.textContent = CSS.replace(`translate ${CARET_TRANSITION_MS}ms`, `translate ${duration}ms`)
  if (!style.isConnected) document.head.appendChild(style)

  const canAnchor = !!window.CSS?.supports?.('anchor-name', '--dsh-caret-probe')
    && window.CSS.supports('position-anchor', '--dsh-caret-probe')
    && window.CSS.supports('left', 'anchor(left)')
  let anchorSupported = canAnchor
  const anchorName = `--dsh-caret-${++anchorSequence}`
  let carrier: HTMLDivElement | undefined
  let binding: { field: CursorField; value: string; priority: string; applied: string } | undefined
  const releaseAnchor = (): void => {
    if (!binding) return
    const { field, value, priority, applied } = binding
    if (field.style.getPropertyValue('anchor-name') === applied
      && field.style.getPropertyPriority('anchor-name') === priority) {
      if (value) field.style.setProperty('anchor-name', value, priority)
      else field.style.removeProperty('anchor-name')
    }
    binding = undefined
  }
  const bindAnchor = (field: CursorField): void => {
    if (!anchorSupported || binding?.field === field) return
    releaseAnchor()
    const value = field.style.getPropertyValue('anchor-name')
    const priority = field.style.getPropertyPriority('anchor-name')
    // 本字段获得焦点时，不要遮蔽 Host CSS 提供的 anchor。
    // 稍后移除我们的内联声明，该样式表即可自然恢复。
    const prior = value.trim() || getComputedStyle(field).getPropertyValue('anchor-name').trim()
    const applied = prior.startsWith('--') && window.CSS.supports('anchor-name', prior)
      ? `${prior}, ${anchorName}` : anchorName
    field.style.setProperty('anchor-name', applied, priority)
    binding = { field, value, priority, applied: field.style.getPropertyValue('anchor-name') }
  }
  let cursor: HTMLDivElement | undefined
  let activeField: CursorField | undefined
  let composingField: CursorField | undefined
  let nativeFallbackField: CursorField | undefined
  const setNativeFallback = (field?: CursorField): void => {
    if (nativeFallbackField === field) return
    nativeFallbackField?.removeAttribute(NATIVE_FALLBACK_ATTRIBUTE)
    nativeFallbackField = field
    field?.setAttribute(NATIVE_FALLBACK_ATTRIBUTE, '')
  }
  const clearComposition = (): void => {
    composingField?.removeAttribute('data-dsh-smooth-composing')
    composingField = undefined
  }
  let frame = 0
  let dirty = false
  let snap = true
  let navigation: -1 | 0 | 1 = 0
  let following = false
  let lastMotionAt: number | undefined
  let lastBox: DOMRect | undefined
  let measuredBox: DOMRect | undefined
  /** 最近一次测量的光标位置，使用视口坐标。 */
  let target: CaretGeometry | undefined
  /** 最新的 CSS 目标位置（不是浏览器插值后的实际绘制位置）。
   * 使用原生 anchor 时相对于 carrier，否则使用视口坐标。 */
  let renderedTarget: CaretGeometry | undefined
  let measuredScrollLeft = 0
  let measuredScrollTop = 0
  let blinkTimer: ReturnType<typeof setTimeout> | undefined
  let snapshot: unknown[] = []
  let revision = 0
  let fieldResizeObserver: ResizeObserver | undefined
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  let reducedMotion = motionQuery?.matches ?? false
  const mutations = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(records => {
    if (records.length) { revision++; scheduleUpdate() }
  })

  const getCursor = (): HTMLDivElement => {
    if (!cursor) {
      cursor = document.createElement('div')
      cursor.className = `${CURSOR_CLASS} dsh-hidden dsh-moving`
      carrier = document.createElement('div')
      carrier.className = `${CURSOR_CLASS}-carrier`
      carrier.style.cssText = 'position:fixed;width:1px;height:1px;pointer-events:none;z-index:2147483647;left:0;top:0'
      if (anchorSupported) {
        carrier.style.left = 'anchor(left)'
        carrier.style.top = 'anchor(top)'
        carrier.style.setProperty('position-anchor', anchorName)
        if (window.CSS.supports('position-visibility', 'anchors-visible')) carrier.style.setProperty('position-visibility', 'anchors-visible')
      }
      cursor.style.position = 'absolute'
      carrier.appendChild(cursor)
      document.body.appendChild(carrier)
    }
    return cursor
  }

  const writeCursor = (geometry: CaretGeometry, animate = false): void => {
    if (!cursor) return
    // 与 JS 追逐循环不同，CSS 过渡被打断时会从当前已绘制的位置开始，
    // 包括在 80ms 结束前又收到另一次输入的情况。
    cursor.style.transitionProperty = animate ? '' : 'none'
    cursor.style.translate = `${geometry.x}px ${geometry.y}px`
    cursor.style.width = `${geometry.width}px`
    cursor.style.height = `${geometry.height}px`
  }

  /** 将视口位置映射到覆盖层自身的坐标空间。 */
  const toStyleSpace = (position: CaretGeometry, box: DOMRect): CaretGeometry => anchorSupported
    ? { x: position.x - box.left, y: position.y - box.top, width: position.width, height: position.height }
    : { x: position.x, y: position.y, width: position.width, height: position.height }

  const stopBlinking = (): void => {
    if (blinkTimer !== undefined) clearTimeout(blinkTimer)
    blinkTimer = undefined
    cursor?.classList.remove('dsh-smooth-blink')
  }

  /** 打字/导航停止后，恢复上游的平滑闪烁。 */
  const queueBlinking = (): void => {
    if (reducedMotion || options.blink === false) return
    stopBlinking()
    cursor?.classList.add('dsh-moving')
    blinkTimer = setTimeout(() => {
      blinkTimer = undefined
      if (!cursor || cursor.classList.contains('dsh-hidden') || composingField === activeField) return
      cursor.classList.remove('dsh-moving')
      cursor.classList.add('dsh-smooth-blink')
    }, BLINK_DELAY_MS)
  }

  const markMoving = (): void => {
    if (!cursor) return
    cursor.classList.remove('dsh-smooth-blink')
    cursor.classList.add('dsh-moving')
    queueBlinking()
  }

  // 不遍历 contenteditable 文本：即使偏移量相同，节点身份仍然重要。待处理的
  // mutation 记录会在决定是否读取之前被同步清空。
  const changed = (field: CursorField, checkScroll = false): boolean => {
    if (mutations?.takeRecords().length) revision++
    let next: unknown[]
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
      next = [field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]
    } else {
      const selection = window.getSelection()
      next = [revision, selection?.anchorNode, selection?.anchorOffset, selection?.focusNode, selection?.focusOffset, selection?.isCollapsed]
    }
    const contentChanged = next.length + 2 !== snapshot.length || next.some((value, index) => value !== snapshot[index])
    const readScroll = !anchorSupported || dirty || checkScroll || contentChanged
    next.push(readScroll ? field.scrollLeft : snapshot[next.length], readScroll ? field.scrollTop : snapshot[next.length + 1])
    const differs = next.length !== snapshot.length || next.some((value, index) => value !== snapshot[index])
    snapshot = next
    return differs
  }

  const stop = (): void => {
    navigation = 0
    cancelAnimationFrame(frame)
    frame = 0
    following = false
    lastMotionAt = undefined
    clearComposition()
    setNativeFallback()
    if (cursor) cursor.style.transitionProperty = 'none'
    fieldResizeObserver?.disconnect()
    mutations?.disconnect()
    releaseAnchor()
    stopBlinking()
    cursor?.classList.remove('dsh-moving', 'dsh-jump')
    cursor?.classList.add('dsh-hidden')
  }

  const updateCursor = (field: CursorField, box: DOMRect): void => {
    const caret = getCursor()
    const { left, top, right, bottom } = cursorViewport(field, box)
    const position = measurePosition(field, box)
    const valid = position && [position.x, position.y, position.height, position.width].every(Number.isFinite)
    setNativeFallback(valid ? undefined : field)
    if (!position || !valid || right <= left || bottom <= top || position.x >= right || position.y >= bottom
      || position.x + position.width <= left || position.y + position.height <= top) {
      caret.style.transitionProperty = 'none'
      caret.classList.add('dsh-hidden')
      return
    }
    // 裁剪静止的父层，而非正在插值的光标。长按方向键时滚动可打断任意一帧。
    const x = left - (anchorSupported ? box.left : 0)
    const y = top - (anchorSupported ? box.top : 0)
    if (carrier) carrier.style.clipPath = `xywh(${x}px ${y}px ${right - left}px ${bottom - top}px)`
    const positionGeometry: CaretGeometry = {
      x: Math.round(position.x * 10) / 10,
      y: Math.round(position.y * 10) / 10,
      width: position.width,
      height: position.height,
    }
    const carryX = measuredBox ? box.left - measuredBox.left : 0
    const carryY = measuredBox ? box.top - measuredBox.top : 0
    const scrolled = measuredBox !== undefined
      && (field.scrollLeft !== measuredScrollLeft || field.scrollTop !== measuredScrollTop)
    const resized = measuredBox !== undefined
      && (box.width !== measuredBox.width || box.height !== measuredBox.height)
    measuredScrollLeft = field.scrollLeft
    measuredScrollTop = field.scrollTop
    const same = target && Math.abs(target.x + carryX - positionGeometry.x) < 0.05
      && Math.abs(target.y + carryY - positionGeometry.y) < 0.05
      && target.width === positionGeometry.width && target.height === positionGeometry.height
    if (same && !snap && !scrolled && !resized && !caret.classList.contains('dsh-hidden')) {
      // 不要重写未变化的目标位置：否则在无关的按键/选区事件到来时，
      // 会取消正在进行的浏览器过渡。
      if (carryX || carryY) {
        target = positionGeometry
        renderedTarget = toStyleSpace(positionGeometry, box)
        if (!anchorSupported) writeCursor(renderedTarget)
      }
      measuredBox = box
      return
    }
    const animate = renderedTarget !== undefined && !snap && !scrolled && !resized
      && !reducedMotion && !caret.classList.contains('dsh-hidden')
      && (anchorSupported || !(carryX || carryY))
    target = positionGeometry
    renderedTarget = toStyleSpace(positionGeometry, box)
    measuredBox = box
    caret.classList.remove('dsh-hidden')
    markMoving()
    // 目标位置只设置一次。插值由 CSS 负责，而不是每帧的 JS 写入。
    writeCursor(renderedTarget, animate)
    snap = false
  }

  const runFrame = (time: number): void => {
    frame = 0
    if (cursor?.dataset.clearJump) {
      cursor.classList.remove('dsh-jump')
      delete cursor.dataset.clearJump
    }
    const field = activeField
    if (!field) return
    if (!field.isConnected || document.activeElement !== field || !isSupportedField(field)) {
      activeField = undefined
      stop()
      return
    }
    const contentChanged = changed(field)
    // 原生 anchor 承接纯位置移动，无需任何 JS rect 读取。
    let box = anchorSupported && !dirty && !contentChanged && lastBox ? lastBox : field.getBoundingClientRect()
    if (navigation && !composingField && revealComposerLine(field, box, navigation)) {
      snap = true
      box = field.getBoundingClientRect()
    }
    navigation = 0
    const moved = !lastBox || box.left !== lastBox.left || box.top !== lastBox.top
      || box.width !== lastBox.width || box.height !== lastBox.height
    if (lastMotionAt === undefined || moved || contentChanged) lastMotionAt = time
    if (dirty || contentChanged || (lastBox && (box.width !== lastBox.width || box.height !== lastBox.height))) {
      dirty = false
      updateCursor(field, box)
    } else if (!anchorSupported && moved && carrier && measuredBox) {
      const { left, top, right, bottom } = cursorViewport(field, box)
      carrier.style.clipPath = `xywh(${left}px ${top}px ${Math.max(0, right - left)}px ${Math.max(0, bottom - top)}px)`
    }
    if (!anchorSupported && target && measuredBox && cursor) {
      const x = box.left - measuredBox.left
      const y = box.top - measuredBox.top
      // 上游的 `all` 也包含 transform。这里的 transform 承载的是
      // 容器而非文本光标，因此绝不能带上 80ms 延迟。
      if (x || y) cursor.style.transitionProperty = 'none'
      cursor.style.transform = x || y ? `translate3d(${Number(x.toFixed(10))}px, ${Number(y.toFixed(10))}px, 0)` : ''
      cursor.classList.toggle('dsh-tracking', !!(x || y))
    }
    lastBox = box
    if (cursor?.classList.contains('dsh-jump') && !snap) {
      // 该类仅用于诊断；没有任何 CSS 过渡依赖它。
      cursor.dataset.clearJump = 'true'
    }
    const quiet = lastMotionAt !== undefined && time - lastMotionAt < FOLLOW_QUIET_MS
    if (following && quiet) frame = requestAnimationFrame(runFrame)
    else following = false
  }

  const queueUpdate = (): void => {
    dirty = true
    if (!frame) frame = requestAnimationFrame(runFrame)
  }
  function scheduleUpdate(): void {
    queueUpdate()
    following = true
    lastMotionAt = undefined
    markMoving()
    getCursor()
  }
  const activateField = (field: CursorField): void => {
    if (activeField !== field) {
      stop()
      activeField = field
      // 聊天编辑区会随内容滚动，裁剪层必须留在视口坐标系，不能随文本一起移动。
      const useAnchor = canAnchor && !field.closest('[data-composer-card]')
      if (anchorSupported !== useAnchor) {
        carrier?.remove()
        carrier = cursor = undefined
        anchorSupported = useAnchor
      }
      lastBox = measuredBox = undefined
      target = undefined
      renderedTarget = undefined
      snapshot = []
      snap = true
      getCursor().classList.add('dsh-jump')
    }
    bindAnchor(field)
    fieldResizeObserver?.observe(field)
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) {
      mutations?.observe(field, { characterData: true, childList: true, subtree: true })
    }
    scheduleUpdate()
  }

  const onFocus = (event: FocusEvent): void => {
    const field = fieldOf(event.target)
    if (field) activateField(field)
  }
  const onBlur = (event: FocusEvent): void => {
    if (!activeField || (event.target !== activeField && fieldOf(event.target) !== activeField)) return
    activeField = undefined
    stop()
  }
  const onFieldEvent = (event: Event): void => {
    const field = fieldOf(event.target)
    if (!field) return
    if (event.type === 'click') delete getCursor().dataset.clearJump
    activateField(field)
    if (event.type === 'keydown' && event instanceof KeyboardEvent && !event.isComposing) {
      navigation = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
    } else if (event.type === 'click' || event.type === 'input') navigation = 0
  }
  const onAnyChange = (): void => { if (activeField) scheduleUpdate() }
  const onScroll = (event: Event): void => {
    const source = event.target
    if (activeField && (source === document || source === window
      || (source instanceof Element && (source.contains(activeField) || activeField.contains(source))))) {
      snap = true
      queueUpdate()
    }
  }
  const onLayoutChange = (): void => {
    if (!activeField) return
    snap = true
    scheduleUpdate()
  }
  const onCompositionStart = (event: Event): void => {
    const field = fieldOf(event.target)
    if (!field) return
    // 保持真实编辑器及其选区不变：它们仍负责组合文本
    // 与原生候选窗口的定位。这里只替换光标的绘制，
    // 因此 preedit 更新可以使用与打字相同的过渡。
    activateField(field)
    clearComposition()
    composingField = field
    field.setAttribute('data-dsh-smooth-composing', '')
    stopBlinking()
    getCursor().classList.add('dsh-moving')
  }
  const onCompositionEnd = (event: Event): void => {
    if (!composingField || (event.target !== composingField
      && !(event.target instanceof Node && composingField.contains(event.target)))) return
    // 可用性可能在 compositionend 之前发生变化（readonly、disabled、原生
    // opt-out）。以原始字段身份为准，避免其状态卡死。
    clearComposition()
    // 上屏字形的宽度可能与其拼音 preedit 不同。
    // 从当前已绘制的光标重新设定目标；提交时绝不隐藏或跳变。
    if (activeField && isSupportedField(activeField)) activateField(activeField)
    else {
      activeField = undefined
      stop()
    }
  }
  const onLayoutTransitionEnd = (event: Event): void => {
    if (activeField && event.target instanceof Element && event.target.contains(activeField)) onLayoutChange()
  }
  const onMotionChange = (event: MediaQueryListEvent): void => {
    reducedMotion = event.matches
    if (!reducedMotion) return
    if (renderedTarget) writeCursor(renderedTarget)
    stopBlinking()
    cursor?.classList.add('dsh-moving')
  }
  motionQuery?.addEventListener?.('change', onMotionChange)
  // ResizeObserver 在 observe() 时也会通知，即使尺寸没有变化。
  // 这里重新测量，但由真实的 box 比较决定是否跳变，这样初始/重复的
  // 通知就不会取消普通的打字过渡。
  if (typeof ResizeObserver !== 'undefined') fieldResizeObserver = new ResizeObserver(onAnyChange)
  document.addEventListener('focus', onFocus, true)
  document.addEventListener('blur', onBlur, true)
  for (const event of ['input', 'keyup', 'keydown', 'click', 'compositionupdate']) document.addEventListener(event, onFieldEvent, true)
  document.addEventListener('compositionstart', onCompositionStart, true)
  document.addEventListener('compositionend', onCompositionEnd, true)
  document.addEventListener('selectionchange', onAnyChange)
  document.addEventListener('scroll', onScroll, true)
  document.addEventListener('transitionend', onLayoutTransitionEnd, true)
  document.addEventListener('transitioncancel', onLayoutTransitionEnd, true)
  window.addEventListener('resize', onLayoutChange)
  const driftTimer = setInterval(() => {
    if (activeField && (!activeField.isConnected || document.activeElement !== activeField || !isSupportedField(activeField))) {
      activeField = undefined
      stop()
    }
    const focused = fieldOf(document.activeElement)
    if (!activeField && focused && !composingField) activateField(focused)
    const field = activeField
    if (!field || frame) return
    if (changed(field, true)) scheduleUpdate()
    else if (!anchorSupported && lastBox) {
      const box = field.getBoundingClientRect()
      if (box.left !== lastBox.left || box.top !== lastBox.top || box.width !== lastBox.width || box.height !== lastBox.height) scheduleUpdate()
    }
  }, 300)
  const runtime: SmoothCursorRuntime = {
    dispose: () => {
      document.removeEventListener('focus', onFocus, true)
      document.removeEventListener('blur', onBlur, true)
      for (const event of ['input', 'keyup', 'keydown', 'click', 'compositionupdate']) document.removeEventListener(event, onFieldEvent, true)
      document.removeEventListener('compositionstart', onCompositionStart, true)
      document.removeEventListener('compositionend', onCompositionEnd, true)
      document.removeEventListener('selectionchange', onAnyChange)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('transitionend', onLayoutTransitionEnd, true)
      document.removeEventListener('transitioncancel', onLayoutTransitionEnd, true)
      window.removeEventListener('resize', onLayoutChange)
      motionQuery?.removeEventListener?.('change', onMotionChange)
      activeField = undefined
      stop()
      clearInterval(driftTimer)
      stopBlinking()
      cursor?.remove()
      carrier?.remove()
      disposeCursorGeometry(document)
      style.remove()
      if (runtimeWindow[RUNTIME_KEY] === runtime) delete runtimeWindow[RUNTIME_KEY]
    },
  }
  runtimeWindow[RUNTIME_KEY] = runtime
  const focused = fieldOf(document.activeElement)
  if (focused) activateField(focused)
  return runtime.dispose
}
