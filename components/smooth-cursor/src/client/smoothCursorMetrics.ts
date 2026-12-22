/**
 * 平滑光标的字体与字形测量原语。
 *
 * 合并自 smooth-cursor-global 插件（MIT）。同时测量字形墨迹与字体框：
 * 字体框用于定位基线，字形墨迹决定可见光标的高度。仅按高度对墨迹居中，
 * 会让光标在许多字体中位置偏高。
 */

export interface GlyphMetrics {
  actualAscent: number
  actualDescent: number
  fontAscent: number
  fontDescent: number
}

let measureContext: CanvasRenderingContext2D | null | undefined

/** 共享的 2D context；环境没有 canvas（jsdom）时为 null。 */
function context(): CanvasRenderingContext2D | null {
  if (measureContext === undefined) {
    try {
      const canvas = document.createElement('canvas')
      measureContext = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    } catch {
      measureContext = null
    }
  }
  return measureContext ?? null
}

/** 光标高度取自其墨迹的那个字形。 */
export function glyphSampleFor(el: HTMLElement): string {
  if (el instanceof HTMLInputElement && el.type === 'password') return 'H'
  const value = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
    ? el.value
    : el.textContent
  // 空白字符不可能匹配 CJK 范围：不必先复制整个长字段再删空格，
  // 只为判断它是否包含 CJK 字形。
  const visibleText = String(value || el.getAttribute('placeholder') || '')
  // CJK 字形常来自度量与 Latin 字体不同的回退字体，因此字段用到它时就要
  // 测量该字体。取该文字的字身高度而不是 "Ag"：合成出来的 "g" 下伸部分
  // 曾让纯数字和纯大写字段高出三个像素。
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(visibleText) ? '国' : 'H'
}

export function fontGlyphMetrics(font: string, fontSize: number, sample: string): GlyphMetrics {
  const ink = context()
  if (ink === null) {
    return {
      actualAscent: fontSize * 0.8,
      actualDescent: fontSize * 0.2,
      fontAscent: fontSize * 0.8,
      fontDescent: fontSize * 0.2,
    }
  }
  ink.font = font
  const metrics = ink.measureText(sample)
  return {
    actualAscent: Number.isFinite(metrics.actualBoundingBoxAscent)
      ? metrics.actualBoundingBoxAscent : fontSize * 0.8,
    actualDescent: Number.isFinite(metrics.actualBoundingBoxDescent)
      ? metrics.actualBoundingBoxDescent : fontSize * 0.2,
    fontAscent: Number.isFinite(metrics.fontBoundingBoxAscent)
      ? metrics.fontBoundingBoxAscent : fontSize * 0.8,
    fontDescent: Number.isFinite(metrics.fontBoundingBoxDescent)
      ? metrics.fontBoundingBoxDescent : fontSize * 0.2,
  }
}

export interface RectLike {
  left: number
  top: number
  right?: number
  bottom?: number
  width?: number
  height?: number
}

/** 当 rect 数值有限且覆盖一定面积时，它就是可用的。 */
export function usableRect(rect: RectLike | null | undefined): boolean {
  return rect !== null && rect !== undefined
    && Number.isFinite(rect.left)
    && Number.isFinite(rect.top)
    && ((rect.width ?? 0) > 0 || (rect.height ?? 0) > 0)
}
