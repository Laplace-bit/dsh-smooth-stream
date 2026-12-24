/**
 * 高性能的仅追加流式缓冲区，支持按码点寻址光标。
 *
 * 避免逐帧执行 `[...content].slice().join('')` 或重复分配完整字符串。
 * 分块存放在带索引的 rope 数组中，码点到 UTF-16 偏移的映射
 * 按块增量更新。
 */

export class StreamBuffer {
  private chunks: string[] = []
  private chunkCodePoints: number[] = []
  private chunkCharLengths: number[] = []
  private totalCodePoints = 0
  private fullStringCache: string | null = null

  constructor(initialText = '') {
    if (initialText.length > 0) {
      this.append(initialText)
    }
  }

  /**
   * 统计 Unicode 码点数量（即可感知字符数，UTF-16 代理对按 1 个计）。
   */
  static countCodePoints(str: string): number {
    let count = 0
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++
        }
      }
      count++
    }
    return count
  }

  /**
   * 将码点索引转换为单个 chunk 内的 UTF-16 单元偏移。
   */
  private static codePointToOffset(str: string, targetCp: number): number {
    let cp = 0
    let offset = 0
    while (offset < str.length && cp < targetCp) {
      const code = str.charCodeAt(offset)
      if (code >= 0xd800 && code <= 0xdbff && offset + 1 < str.length) {
        const next = str.charCodeAt(offset + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          offset++
        }
      }
      offset++
      cp++
    }
    return offset
  }

  /**
   * 向缓冲区追加一个新的 chunk。
   */
  append(chunk: string): void {
    if (chunk.length === 0) return
    const cps = StreamBuffer.countCodePoints(chunk)
    this.chunks.push(chunk)
    this.chunkCodePoints.push(cps)
    this.chunkCharLengths.push(chunk.length)
    this.totalCodePoints += cps
    this.fullStringCache = null
  }

  /**
   * 缓冲区中的可感知字符总数（码点）。
   */
  get length(): number {
    return this.totalCodePoints
  }

  /**
   * 将缓冲区重置为空，或重置为新的基线字符串。
   */
  reset(text = ''): void {
    this.chunks = []
    this.chunkCodePoints = []
    this.chunkCharLengths = []
    this.totalCodePoints = 0
    this.fullStringCache = null
    if (text.length > 0) {
      this.append(text)
    }
  }

  /**
   * 提取 `fromCp` 与 `toCp` 之间的文本切片（两者均以码点计）。
   */
  slice(fromCp: number, toCp: number): string {
    const start = Math.max(0, fromCp)
    const end = Math.min(this.totalCodePoints, toCp)
    if (start >= end) return ''

    // 快速路径：请求的就是完整字符串
    if (start === 0 && end === this.totalCodePoints) {
      return this.toString()
    }

    let result = ''
    let accumulatedCp = 0

    for (let i = 0; i < this.chunks.length; i++) {
      const chunkCps = this.chunkCodePoints[i]!
      const chunkEndCp = accumulatedCp + chunkCps

      if (chunkEndCp <= start) {
        accumulatedCp = chunkEndCp
        continue
      }
      if (accumulatedCp >= end) {
        break
      }

      const chunk = this.chunks[i]!
      const localStartCp = Math.max(0, start - accumulatedCp)
      const localEndCp = Math.min(chunkCps, end - accumulatedCp)

      const startOffset = localStartCp === 0 ? 0 : StreamBuffer.codePointToOffset(chunk, localStartCp)
      const endOffset = localEndCp === chunkCps ? chunk.length : StreamBuffer.codePointToOffset(chunk, localEndCp)

      result += chunk.slice(startOffset, endOffset)
      accumulatedCp = chunkEndCp
    }

    return result
  }

  /**
   * 获取拼接后的完整字符串（缓存至下一次 append/reset）。
   */
  toString(): string {
    if (this.fullStringCache === null) {
      this.fullStringCache = this.chunks.join('')
    }
    return this.fullStringCache
  }
}
