/**
 * 光标几何，合并自 smooth-cursor-global 插件（MIT）：contenteditable 光标的
 * 矩形（含 Chromium 空盒与 BR 的回退处理），以及用于 input 和 textarea 的
 * 镜像元素测量。
 */

import { CONTENTEDITABLE_SELECTORS, type CursorField } from './smoothCursorFields.ts'
import { fontGlyphMetrics, glyphSampleFor, usableRect } from './smoothCursorMetrics.ts'

export interface CaretPosition {
  x: number
  y: number
  height: number
  width: number
}

interface LineRect {
  left: number
  top: number
  height: number
}

interface CursorMirror {
  host: HTMLDivElement
  mirror: HTMLDivElement
  text: Text
  marker: HTMLSpanElement
  style: string
}

const mirrors = new WeakMap<Document, CursorMirror>()

function mirrorFor(document: Document): CursorMirror {
  const existing = mirrors.get(document)
  if (existing?.host.isConnected) return existing
  const host = document.createElement('div')
  host.className = 'dsh-cursor-measurement'
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'position:fixed;left:-10000px;top:0;width:0;height:0;contain:strict;visibility:hidden;pointer-events:none;overflow:hidden'
  const mirror = document.createElement('div')
  const text = document.createTextNode('')
  const marker = document.createElement('span')
  marker.textContent = '\u200B'
  mirror.append(text, marker)
  host.attachShadow({ mode: 'closed' }).appendChild(mirror)
  document.body.appendChild(host)
  const entry = { host, mirror, text, marker, style: '' }
  mirrors.set(document, entry)
  return entry
}

export function disposeCursorGeometry(document: Document): void {
  mirrors.get(document)?.host.remove()
  mirrors.delete(document)
}

function contentEditableCaretRect(
  editor: HTMLElement, range: Range, direction: string, lineHeight: number,
): LineRect | null {
  const nativeRects = range.getClientRects()
  const nativeRect = nativeRects.length > 0
    ? nativeRects[nativeRects.length - 1]
    : range.getBoundingClientRect()
  if (nativeRect !== undefined && usableRect(nativeRect)) {
    return { left: nativeRect.left, top: nativeRect.top, height: nativeRect.height || lineHeight }
  }

  // 当 Lexical 的选区位于空段落内或紧邻 BR 时，Chromium 会返回 0x0 的空矩形。
  // 此时改为测量最近的真实节点，而不是向 Lexical 管理的 DOM 中插入标记。
  const container = range.startContainer
  const offset = range.startOffset
  const probe = range.cloneRange()
  const edgeOfProbe = (edge: 'before' | 'after', pickLast: boolean): LineRect | null => {
    const rects = probe.getClientRects()
    if (rects.length === 0) return null
    const rect = rects[pickLast ? rects.length - 1 : 0]
    if (rect === undefined || !usableRect(rect)) return null
    const fromRight = edge === 'after' ? direction !== 'rtl' : direction === 'rtl'
    return {
      left: fromRight ? rect.right : rect.left,
      top: rect.top,
      height: rect.height || lineHeight,
    }
  }

  if (container.nodeType === 3) {
    const length = container.nodeValue?.length ?? 0
    if (offset < length) {
      probe.setStart(container, offset)
      probe.setEnd(container, offset + 1)
      const nextRect = edgeOfProbe('before', false)
      if (nextRect !== null) return nextRect
    }
    if (offset > 0) {
      probe.setStart(container, offset - 1)
      probe.setEnd(container, offset)
      const previousRect = edgeOfProbe('after', true)
      if (previousRect !== null) return previousRect
    }
  } else if (container.nodeType === 1) {
    const next = container.childNodes[offset]
    if (next !== undefined) {
      probe.selectNode(next)
      const nextRect = edgeOfProbe('before', false)
      if (nextRect !== null) return nextRect
    }
    const previous = offset > 0 ? container.childNodes[offset - 1] : null
    if (previous !== null && previous !== undefined) {
      probe.selectNode(previous)
      const previousRect = edgeOfProbe('after', true)
      if (previousRect !== null) return previousRect
    }
  }

  // A genuinely empty Lexical paragraph has no measurable child, but its block box
  // still identifies the visual line.
  let line: HTMLElement | null = container.nodeType === 1
    ? container as HTMLElement
    : container.parentElement
  while (line !== null && line !== editor) {
    const lineStyle = getComputedStyle(line)
    if (['block', 'list-item', 'flex', 'grid'].includes(lineStyle.display)) {
      const lineRect = line.getBoundingClientRect()
      if (lineRect.width > 0 && lineRect.height > 0) {
        const leftInset = Number.parseFloat(lineStyle.paddingLeft) || 0
        const rightInset = Number.parseFloat(lineStyle.paddingRight) || 0
        const align = lineStyle.textAlign
        let left = direction === 'rtl' ? lineRect.right - rightInset : lineRect.left + leftInset
        if (align === 'center') left = lineRect.left + lineRect.width / 2
        if (align === 'right' || (align === 'end' && direction !== 'rtl')) left = lineRect.right - rightInset
        if (align === 'left' || (align === 'end' && direction === 'rtl')) left = lineRect.left + leftInset
        return { left, top: lineRect.top, height: lineHeight }
      }
    }
    line = line.parentElement
  }
  return null
}

/**
 * 镜像元素测量：复刻输入字段的字体，在光标偏移处放置一个标记，
 * 然后读取其屏幕坐标。
 */
export function measurePosition(el: CursorField, measuredRect?: DOMRectReadOnly): CaretPosition | null {
  // 活跃的光标帧已经为合成器 carry 测量过其字段。
  // 复用这次读取，而不是在 overlay 写入后强制再触发一次 layout。
  const rect = measuredRect ?? el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const computed = getComputedStyle(el)
  const fontSize = Number.parseFloat(computed.fontSize) || 14
  const lineHeight = Number.parseFloat(computed.lineHeight) || fontSize * 1.2
  const paddingTop = Number.parseFloat(computed.paddingTop) || 0
  const paddingLeft = Number.parseFloat(computed.paddingLeft) || 0
  const paddingRight = Number.parseFloat(computed.paddingRight) || 0
  const isContentEditable = typeof HTMLElement !== 'undefined' && el instanceof HTMLElement
    && CONTENTEDITABLE_SELECTORS.some(selector => el.matches(selector))

  if (isContentEditable) {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || !selection.focusNode
      || !el.contains(selection.focusNode)) return null
    const range = selection.isCollapsed
      ? selection.getRangeAt(0) : selection.getRangeAt(0).cloneRange()
    if (!selection.isCollapsed) {
      // 在不折叠、也不以其他方式改动 Selection 的前提下测量活动端。
      range.setStart(selection.focusNode, selection.focusOffset)
      range.collapse(true)
    }
    const rangeRect = contentEditableCaretRect(el, range, computed.direction, lineHeight)
    const hasRangeRect = rangeRect !== null && usableRect(rangeRect)
    const cursorHeight = Math.max(2, fontSize * 1.05)
    const cursorWidth = Math.min(2, Math.max(1, fontSize * 0.08))
    const inlineBoxHeight = hasRangeRect && rangeRect !== null
      ? (rangeRect.height || lineHeight) : lineHeight
    const lineTop = hasRangeRect && rangeRect !== null ? rangeRect.top : rect.top + paddingTop
    const x = hasRangeRect && rangeRect !== null ? rangeRect.left : rect.left + paddingLeft
    const cursorTop = lineTop + Math.max(0, (inlineBoxHeight - cursorHeight) / 2) + 1
    // CodeMirror 会把 .cm-content 拉伸到整个文档的高度和宽度——
    // 真正的视口是 .cm-scroller 祖先节点——因此内容自身的矩形
    // 永远不会裁剪已滚出视野的光标。当字段位于 scroller 内时
    // 与其求交（对 composer 而言是空操作）。
    let clipLeft = rect.left
    let clipTop = rect.top
    let clipRight = rect.right
    let clipBottom = rect.bottom
    if (typeof el.closest === 'function') {
      const scroller = el.closest('.cm-scroller')
      if (scroller !== null) {
        const scrollerRect = scroller.getBoundingClientRect()
        clipLeft = Math.max(clipLeft, scrollerRect.left)
        clipTop = Math.max(clipTop, scrollerRect.top)
        clipRight = Math.min(clipRight, scrollerRect.right)
        clipBottom = Math.min(clipBottom, scrollerRect.bottom)
      }
    }
    if (x < clipLeft - 1 || x > clipRight + 1 || cursorTop < clipTop - 1 || cursorTop > clipBottom - 1) {
      return null
    }
    return {
      x: Math.round(x * 10) / 10,
      y: Math.round(cursorTop * 10) / 10,
      height: cursorHeight,
      width: cursorWidth,
    }
  }

  if (!(el instanceof HTMLTextAreaElement) && !(el instanceof HTMLInputElement)) return null
  const contentWidth = el.clientWidth - paddingLeft - paddingRight
  const selection = (el.selectionDirection === 'backward'
    ? el.selectionStart : el.selectionEnd) ?? el.value.length
  const isTextarea = el instanceof HTMLTextAreaElement
  const isPassword = el instanceof HTMLInputElement && el.type === 'password'
  // getBoundingClientRect 返回的是 border box：内容从 border + padding 之后开始。
  const borderTop = Number.parseFloat(computed.borderTopWidth) || 0
  const borderLeft = Number.parseFloat(computed.borderLeftWidth) || 0

  // 镜像元素承载 value.substring(0, selection) 加一个零宽标记，因此
  // 必须先读取 selection，再决定是否沿用 text-align：
  // 对空值做居中对齐会把标记停在字段中间。
  const previewText = el.value.substring(0, selection)
  const useTextAlign = previewText.length > 0 ? (computed.textAlign || 'start') : 'start'

  const measurement = mirrorFor(el.ownerDocument)
  const { mirror, text, marker } = measurement
  const searchWidth = el instanceof HTMLInputElement && el.type === 'search'
    ? `;width:${Math.max(0, contentWidth - 14)}px` : ''
  const mirrorStyle = 'position:absolute;visibility:hidden;left:0;top:0;'
    + (isTextarea
      ? `white-space:pre-wrap;word-wrap:break-word;overflow:hidden;width:${contentWidth}px`
      : `white-space:pre${searchWidth}`)
    + `;font:${computed.font}`
    + `;line-height:${lineHeight}px;letter-spacing:${computed.letterSpacing}`
    + `;text-transform:${computed.textTransform};text-indent:${computed.textIndent}`
    + `;direction:${computed.direction};tab-size:${computed.tabSize}`
    + `;text-align:${useTextAlign}`
    + `;font-feature-settings:${computed.fontFeatureSettings || 'normal'}`
    + `;font-variant:${computed.fontVariant || 'normal'}`
    + `;word-spacing:${computed.wordSpacing || 'normal'}`
    + `;font-kerning:${computed.fontKerning || 'auto'}`
    + ';padding:0;border:0;margin:0'
    + `;-webkit-text-security:${isPassword ? computed.getPropertyValue('-webkit-text-security') || 'disc' : 'none'}`
  if (measurement.style !== mirrorStyle) {
    mirror.style.cssText = mirrorStyle
    measurement.style = mirrorStyle
  }

  text.data = previewText

  const markerRect = marker.getBoundingClientRect()
  const mirrorRect = mirror.getBoundingClientRect()
  const glyph = fontGlyphMetrics(computed.font, fontSize, glyphSampleFor(el))
  const inlineBoxHeight = markerRect.height || fontSize
  // Canvas 度量本身已是 CSS 像素；若按 markerRect 的 line-height 盒缩放，
  // 会把 10px 的数字字形放大到 12.8px。
  const cursorHeight = Math.max(2, glyph.actualAscent + glyph.actualDescent)
  // 在 Chromium 中，栅格化后的字形边缘落在数学盒下方一个物理像素处；
  // 对合成光标施加同样的光学偏移。
  const glyphOffsetTop = Math.max(0, (inlineBoxHeight - cursorHeight) / 2) + 1
  const cursorWidth = Math.min(2, Math.max(1, fontSize * 0.08))
  let cursorTop: number
  if (isTextarea) {
    // markerRect 已包含 line-height 的行距；在此再加一份
    // 半行距正是跨组件错位的根源。
    cursorTop = rect.top + borderTop + paddingTop
      + (markerRect.top - mirrorRect.top) - el.scrollTop + glyphOffsetTop
  } else {
    // 单行 input 会将其行盒居中于内容盒内。
    const paddingBottom = Number.parseFloat(computed.paddingBottom) || 0
    const contentHeight = el.clientHeight - paddingTop - paddingBottom
    const lineBoxTop = rect.top + borderTop + paddingTop + (contentHeight - lineHeight) / 2
    cursorTop = lineBoxTop + (markerRect.top - mirrorRect.top) + glyphOffsetTop
  }
  const x = rect.left + borderLeft + paddingLeft + markerRect.left - mirrorRect.left - el.scrollLeft
  text.data = ''

  // 滚出视野的行以及视口外的位置会隐藏光标。
  if (x < rect.left - 1 || x > rect.right + 1 || cursorTop < rect.top - 1 || cursorTop > rect.bottom - 1) {
    return null
  }
  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(cursorTop * 10) / 10,
    height: cursorHeight,
    width: cursorWidth,
  }
}
