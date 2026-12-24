const timing = { duration: 260, easing: 'cubic-bezier(.22,.75,.22,1)', fill: 'both' as const }
let anchorId = 0

function visibleCounter(element: Element): boolean {
  if (element.closest('[hidden], [data-turn-process-hidden]')) return false
  return element.checkVisibility?.({ contentVisibilityAuto: true, visibilityProperty: true }) ?? true
}

function roll(wheel: HTMLElement, before: string, after: string) {
  wheel.setAttribute('aria-hidden', 'true')
  wheel.style.cssText += ';position:absolute;overflow:clip;white-space:pre;pointer-events:none;user-select:none'
  // 遮罩固定在滚动窗口上，数字穿过上下边缘时渐隐，不覆盖底色。
  wheel.style.maskImage = 'linear-gradient(to bottom, transparent 0%, black 24%, black 76%, transparent 100%)'
  const outgoing = document.createElement('span')
  outgoing.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center'
  outgoing.textContent = before
  const incoming = document.createElement('span')
  incoming.style.cssText = outgoing.style.cssText
  incoming.textContent = after
  wheel.append(outgoing, incoming)
  return [
    outgoing.animate({ transform: ['translateY(0)', 'translateY(100%)'] }, timing),
    incoming.animate({ transform: ['translateY(-100%)', 'translateY(0)'] }, timing),
  ]
}

// 详细统计按钮的 aria-label 与显示值同步，直接取上一次读数，不监听聊天正文。
function rollStats(button: HTMLButtonElement, previous: string, active: Map<Element, () => void>) {
  if (!button.closest('[data-composer-stat="activity"], [data-composer-stat="usage"], span[style*="--dsh-context-"]')) return
  const label = button.lastElementChild
  if (!(label instanceof HTMLSpanElement)) return
  rollNumbers(button, label, previous, active)
}

// 同位数时只滚连续变化的数字；位数变化时整个字段需要重新占位。
function changedRuns(before: string, value: string) {
  if (before.length !== value.length) return [{ offset: 0, before, value }]
  const runs = []
  for (let i = 0; i < value.length;) {
    if (before[i] === value[i]) { i++; continue }
    const offset = i
    while (i < value.length && before[i] !== value[i]) i++
    runs.push({ offset, before: before.slice(offset, i), value: value.slice(offset, i) })
  }
  return runs
}

function rollNumbers(button: HTMLElement, label: HTMLElement, previous: string, active: Map<Element, () => void>, copyStyle = false) {
  active.get(button)?.()
  if (!visibleCounter(label)) return
  const numbers = /\d+(?:[.,]\d+)*/g
  const old = previous.match(numbers) ?? []
  const fields = Array.from(label.childNodes).flatMap(node => node instanceof Text
    ? Array.from(node.data.matchAll(numbers), match => ({ node, start: match.index, value: match[0] }))
    : [])
  if (!fields.length || fields.length !== old.length) return
  const display = label.style.display
  const paint = getComputedStyle(label)
  const inline = copyStyle && paint.display === 'inline'
  if (inline) label.style.display = 'inline-block'
  const box = label.getBoundingClientRect()
  const anchor = button.getBoundingClientRect()
  const changes = fields.flatMap(({ node, start, value }, i) =>
    changedRuns(old[i]!, value).map(run => ({ ...run, node, start: start + run.offset })))
  const slots = changes.flatMap(({ node, start, before, value }) => {
    const range = document.createRange()
    range.setStart(node, start)
    range.setEnd(node, start + value.length)
    const rect = range.getBoundingClientRect()
    if (!rect.width || rect.left < box.left - 0.5 || rect.right > box.right + 0.5) return []
    return [{ rect, before, value }]
  }).sort((a, b) => a.rect.left - b.rect.left)
  if (!slots.length) {
    if (inline) label.style.display = display
    return
  }
  const cuts = slots.map(({ rect }) => {
    const l = `${rect.left - box.left}px`
    const r = `${rect.right - box.left}px`
    return `${l} 0, ${l} 100%, ${r} 100%, ${r} 0`
  })
  const mask = `polygon(0 0, ${cuts.join(', ')}, 100% 0, 100% 100%, 0 100%)`
  const animations = [label.animate({ clipPath: [mask, mask] }, timing)]
  const position = button.style.position
  const taskTime = label.matches('[class$="_time"], [class*="_time "], [class*="_metricDuration"]')
  const anchorName = taskTime && globalThis.CSS?.supports?.('right', 'anchor(right)')
    ? `--dsh-task-clock-${++anchorId}` : ''
  const originalAnchor = label.style.getPropertyValue('anchor-name')
  const needsAnchor = getComputedStyle(button).position === 'static'
  const x = anchor.left + button.clientLeft
  const y = anchor.top + button.clientTop
  const right = taskTime ? anchor.right - parseFloat(getComputedStyle(button).borderRightWidth || '0') : 0
  if (needsAnchor) button.style.position = 'relative'
  if (anchorName) label.style.setProperty('anchor-name', anchorName)
  const wheels = slots.map(({ rect, before, value }) => {
    const wheel = document.createElement('span')
    wheel.style.cssText = `left:${rect.left - x}px;top:${box.top - y}px;width:${rect.width}px;height:${box.height}px`
    if (copyStyle) {
      Object.assign(wheel.style, { font: paint.font, color: paint.color, letterSpacing: paint.letterSpacing })
      wheel.style.fontVariantNumeric = paint.fontVariantNumeric
    }
    if (taskTime) {
      // 用整行时间排版，保留数字与中文单位之间的字距。只裁出变化的字段，
      // 不能把单独的数字贴到 Range 右边界，否则交还原文时会横跳。
      wheel.style.left = 'auto'
      wheel.style.right = `${right - box.right}px`
      wheel.style.width = `${box.width}px`
      wheel.style.textAlign = paint.textAlign
      wheel.style.clipPath = `inset(0 ${box.right - rect.right}px 0 ${rect.left - box.left}px)`
      Object.assign(wheel.style, {
        fontFamily: paint.fontFamily, fontSize: paint.fontSize, fontWeight: paint.fontWeight,
        lineHeight: paint.lineHeight, fontFeatureSettings: paint.fontFeatureSettings,
        wordSpacing: paint.wordSpacing, textIndent: paint.textIndent,
      })
      if (anchorName) {
        wheel.style.setProperty('position-anchor', anchorName)
        wheel.style.right = 'anchor(right)'
        wheel.style.top = 'anchor(top)'
        wheel.style.width = 'anchor-size(width)'
      }
    }
    if (taskTime) {
      animations.push(...roll(wheel, previous, label.textContent ?? ''))
      wheel.style.whiteSpace = paint.whiteSpace || 'nowrap'
      for (const line of wheel.children) {
        Object.assign((line as HTMLElement).style, {
          display: 'block', padding: paint.padding, borderWidth: paint.borderWidth,
          borderStyle: paint.borderStyle, borderColor: 'transparent', textAlign: paint.textAlign,
        })
      }
      label.after(wheel)
    } else {
      animations.push(...roll(wheel, before, value))
      button.insertBefore(wheel, label)
    }
    return wheel
  })
  const stop = () => {
    wheels.forEach(wheel => wheel.remove())
    animations.forEach(animation => animation.cancel())
    if (anchorName && label.style.getPropertyValue('anchor-name') === anchorName) {
      label.style.setProperty('anchor-name', originalAnchor)
    }
    if (inline) label.style.display = display
    if (needsAnchor) button.style.position = position
    active.delete(button)
  }
  active.set(button, stop)
  animations[0]!.onfinish = () => { if (active.get(button) === stop) stop() }
}

// 文件大小与任务时间复用挂载观察器，只在目标标签上监听文本变化。
function watchCounters(enabled: () => boolean, active: Map<Element, () => void>) {
  const suffix = '[class*="_summarySuffix"]'
  // 预留双位分秒和中文单位的宽度。长耗时仍可自然扩展，隐藏状态由宿主控制。
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-smooth-output'
  style.dataset.pluginCss = 'smooth-task-time-column'
  style.textContent = `
    [class*="_rowLine"] :is([class$="_time"], [class*="_time "]) {
      min-inline-size: 5em;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }`
  document.head.append(style)
  const selector = `${suffix}, [class$="_time"], [class*="_time "], [class*="_metricDuration"]`
  const values = new WeakMap<HTMLElement, string>()
  const changes = new MutationObserver(records => {
    // 在绘制前合并同一次提交，避免先闪出新值，再退回旧值开始滚动。
    const pending = new Set<HTMLElement>()
    for (const { target } of records) {
      const label = (target instanceof Element ? target : target.parentElement)?.closest<HTMLElement>(selector)
      if (label) pending.add(label)
    }
    for (const label of pending) {
      const previous = values.get(label)
      const next = label.textContent ?? ''
      values.set(label, next)
      const parent = label.parentElement
      if (!parent || !label.isConnected || !previous || previous === next) continue
      if (!enabled()) continue
      if (label.matches(suffix) && !/^\s*\d+(?:[.,]\d+)?\s*KB\s*$/i.test(next)) continue
      rollNumbers(parent, label, previous, active, true)
    }
  })
  const attach = (label: HTMLElement) => {
    if (values.has(label)) return
    if (label.matches(suffix)) {
      if (!label.closest('[data-tool], [data-chat-flow-kind="tool-call"]')) return
    } else if (!label.closest('[class*="_rowLine"], [data-subagent-panel], [data-turn-process-subagents], [class*="_metrics"]')) return
    values.set(label, label.textContent ?? '')
    changes.observe(label, { characterData: true, childList: true, subtree: true })
  }
  const mounts = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue
        if (node.matches(selector)) attach(node)
        else if (node.childElementCount) node.querySelectorAll<HTMLElement>(selector).forEach(attach)
      }
    }
  })
  document.querySelectorAll<HTMLElement>(selector).forEach(attach)
  mounts.observe(document, { childList: true, subtree: true })
  return () => {
    mounts.disconnect()
    changes.disconnect()
    style.remove()
  }
}

// TextShimmer 更新装饰副本时同时给出了前后两次文案，无需另起计时器或监听正文。
export function installRunningClock(enabled: () => boolean) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  const active = new Map<Element, () => void>()
  const stopSizes = watchCounters(() => !document.hidden && !reduced.matches && enabled(), active)
  const clear = () => active.forEach(stop => stop())
  const observer = new MutationObserver(records => {
    if (document.hidden || reduced.matches || !enabled()) return
    for (const { target, oldValue, attributeName } of records) {
      if (!(target instanceof HTMLElement) || !oldValue || !target.isConnected) continue
      if (attributeName === 'aria-label') {
        if (target instanceof HTMLButtonElement && target.getAttribute('aria-haspopup') === 'dialog') {
          rollStats(target, oldValue, active)
        }
        continue
      }
      const root = target.closest('[data-chat-running]:not([data-holding]) [data-shimmer]')
      const text = root?.firstElementChild?.firstElementChild
      const next = target.dataset.shimmerText
      if (!root || !text || !next || next === oldValue || text.textContent !== next) continue
      active.get(root)?.()
      if (!visibleCounter(text)) continue

      // 仅滚动变化区间。进位导致位数变化时保留完整数字，避免只滚入一个前缀。
      let start = 0
      let end = 0
      const limit = Math.min(oldValue.length, next.length)
      while (start < limit && oldValue[start] === next[start]) start++
      while (start + end < limit && oldValue.at(-1 - end) === next.at(-1 - end)) end++
      if (start + end === limit) {
        while (start && /\d/.test(next[start - 1]!)) start--
        while (end && /\d/.test(next.at(-end)!)) end--
      }

      // 不拆分原文：单独排版的 flex 文本会丢失数字和中文之间的自动间距。
      const node = text.firstChild
      if (!(node instanceof Text) || node.data !== next || start >= next.length - end) continue
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, next.length - end)
      const rects = range.getClientRects()
      if (rects.length !== 1 || !rects[0]?.width) continue
      const box = text.getBoundingClientRect()
      if (!box.width) continue
      const left = `${(rects[0].left - box.left) / box.width * 100}%`
      const right = `${(rects[0].right - box.left) / box.width * 100}%`
      const mask = `polygon(0 0, ${left} 0, ${left} 100%, ${right} 100%, ${right} 0, 100% 0, 100% 100%, 0 100%)`
      const animations: Animation[] = []
      const layers: HTMLElement[] = []
      const stop = () => {
        for (const layer of layers) layer.remove()
        for (const animation of animations) animation.cancel()
        active.delete(root)
      }
      // 保留原节点占位和读屏内容，在文字层、流光层内同步绘制同一滚轮。
      for (const source of [text, target]) {
        const wheel = document.createElement('span')
        wheel.style.inset = `0 calc(100% - ${right}) 0 ${left}`
        source.after(wheel)
        layers.push(wheel)
        animations.push(
          source.animate({ clipPath: [mask, mask] }, timing),
          ...roll(wheel, oldValue.slice(start, oldValue.length - end), next.slice(start, next.length - end)),
        )
      }
      active.set(root, stop)
      animations[0]!.onfinish = () => { if (active.get(root) === stop) stop() }
    }
  })
  observer.observe(document, { subtree: true, attributeFilter: ['data-shimmer-text', 'aria-label'], attributeOldValue: true })
  reduced.addEventListener('change', clear)
  return () => {
    stopSizes()
    observer.disconnect()
    reduced.removeEventListener('change', clear)
    clear()
  }
}
