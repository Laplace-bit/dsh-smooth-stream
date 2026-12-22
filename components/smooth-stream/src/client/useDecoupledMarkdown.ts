import { useEffect, useRef, useState } from 'react'

/**
 * 判断给定的 markdown 文本是否结束在一个未闭合的代码块（fence）内部。
 * 按 CommonMark 规则同时支持反引号（```）与波浪号（~~~）两种 fence。
 *
 * 规则：
 * 1. 开启 fence 的行前导空格为 0-3 个，其后是 3 个及以上的反引号或波浪号。
 * 2. 反引号 fence 的 info-string 不能包含反引号。
 * 3. 关闭 fence 的字符数不得少于开启 fence，且 fence 字符类型必须一致，
 *    字符之后不能有非空白内容。
 * 4. 处于代码块内部时，所有行都属于该块，直到找到匹配的关闭 fence。
 */
interface FenceState {
  inFence: boolean
  fenceChar: string
  fenceLen: number
}

/**
 * 将一行逻辑行（已按 `\n` 切分）应用到 fence 状态上。
 * 一次性扫描与下面的增量扫描共用这段逻辑，以保证两者的 fence 判定
 * 完全一致。
 */
function applyFenceLine(state: FenceState, line: string): void {
  let text = line
  if (text.endsWith('\r')) text = text.slice(0, -1)

  let indent = 0
  while (indent < text.length && text[indent] === ' ' && indent < 4) {
    indent++
  }
  if (indent >= 4) return

  const rest = text.slice(indent)
  const firstChar = rest[0]
  if (firstChar !== '`' && firstChar !== '~') return

  let count = 0
  while (count < rest.length && rest[count] === firstChar) {
    count++
  }
  if (count < 3) return

  const afterFence = rest.slice(count)

  if (!state.inFence) {
    if (firstChar !== '`' || !afterFence.includes('`')) {
      state.inFence = true
      state.fenceChar = firstChar
      state.fenceLen = count
    }
  } else if (firstChar === state.fenceChar && count >= state.fenceLen) {
    if (afterFence.trim() === '') {
      state.inFence = false
      state.fenceChar = ''
      state.fenceLen = 0
    }
  }
}

export function hasUnclosedCodeFence(text: string): boolean {
  if (!text.includes('```') && !text.includes('~~~')) {
    return false
  }

  const state: FenceState = { inFence: false, fenceChar: '', fenceLen: 0 }

  let start = 0
  const len = text.length

  while (start < len) {
    let end = text.indexOf('\n', start)
    if (end === -1) end = len

    applyFenceLine(state, text.slice(start, end))
    start = end + 1
  }

  return state.inFence
}

/**
 * 针对不断增长的文本缓存扫描状态。`consumed` 始终停在某个
 * `\n` 之后（或为 0），因此恢复扫描时无需考虑消费了一半的行；
 * 仍在增长的最后一行会在每次调用时从副本重新应用。
 */
interface FenceScan extends FenceState {
  /** 该状态所依据的文本；不匹配表示文本已被替换。 */
  source: string
  consumed: number
  /** `source` 中已出现过 fence 标记，快速路径不再适用。 */
  sawMarker: boolean
}

export function createFenceScan(): FenceScan {
  return { inFence: false, fenceChar: '', fenceLen: 0, source: '', consumed: 0, sawMarker: false }
}

/** 是否存在从 `from` 或其之后开始的 fence 标记，回看 2 个字符以应对被拆分的追加。 */
function hasFenceMarkerFrom(text: string, from: number): boolean {
  const start = Math.max(0, from - 2)
  return text.indexOf('```', start) !== -1 || text.indexOf('~~~', start) !== -1
}

/**
 * 只增文本版本的 `hasUnclosedCodeFence`。reveal 引擎每帧都重渲染，
 * 每帧完整扫描的耗时与回复的总行数成正比；这里只遍历上一次调用之后
 * 新到达的行。
 */
export function scanUnclosedFence(scan: FenceScan, text: string): boolean {
  if (!text.startsWith(scan.source)) {
    scan.inFence = false
    scan.fenceChar = ''
    scan.fenceLen = 0
    scan.consumed = 0
    scan.sawMarker = false
  }

  if (!scan.sawMarker) {
    if (!hasFenceMarkerFrom(text, scan.consumed)) {
      // 文本中任何位置都没有标记，因此没有行能开启 fence。前进到
      // 最后一个行边界而非末尾：`consumed` 必须始终停在某个
      // `\n` 之后。
      scan.consumed = text.lastIndexOf('\n') + 1
      scan.source = text
      return false
    }
    scan.sawMarker = true
  }

  let start = scan.consumed
  const len = text.length
  while (start < len) {
    const end = text.indexOf('\n', start)
    if (end === -1) break
    applyFenceLine(scan, text.slice(start, end))
    start = end + 1
  }
  scan.consumed = start
  scan.source = text

  const tail: FenceState = { inFence: scan.inFence, fenceChar: scan.fenceChar, fenceLen: scan.fenceLen }
  applyFenceLine(tail, text.slice(start))
  return tail.inFence
}

export interface DecoupledMarkdownOptions {
  /** 未闭合代码块期间的节流间隔（毫秒）。默认 33ms（约 30Hz）。 */
  throttleMs?: number
}

/**
 * 将平滑的 60 FPS 动画时钟与重量级的 Markdown AST 编译解耦。
 *
 * 在未闭合代码块之外（或流已停止时），Markdown 与 `shown` 一对一渲染。
 * 在未闭合代码块之内（此时宿主增量解析退化为 O(n) 全文编译），
 * Markdown 重渲染被节流到约 33ms（30Hz）。
 * 代码块闭合或流结束时，立即同步更新，不引入延迟。
 */
export function useDecoupledMarkdown(
  shown: string,
  live: boolean,
  options?: DecoupledMarkdownOptions
): string {
  const throttleMs = options?.throttleMs ?? 33
  // 跨渲染增量处理：流式期间 `shown` 只增不减，因此只遍历
  // 上一次渲染之后追加的行。
  const fenceScanRef = useRef<FenceScan | null>(null)
  const fenceScan = fenceScanRef.current ?? (fenceScanRef.current = createFenceScan())
  const unclosed = live && scanUnclosedFence(fenceScan, shown)
  const [throttledShown, setThrottledShown] = useState(shown)
  const lastCommitTimeRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shownRef = useRef(shown)
  shownRef.current = shown
  const wasUnclosedRef = useRef(false)

  useEffect(() => {
    // 如果不在未闭合代码块中（纯文本、表格、已闭合的 fence、流已停止）：
    // 清除待执行的定时器并重置 fence 追踪器。
    // 关键：此处绝不调用 setState，以避免双重渲染和 1 帧延迟！
    if (!unclosed) {
      wasUnclosedRef.current = false
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      return
    }

    const now = performance.now()

    // 上升沿：刚刚进入未闭合代码块
    if (!wasUnclosedRef.current) {
      wasUnclosedRef.current = true
      lastCommitTimeRef.current = now
      setThrottledShown(shown)
      return
    }

    // 处于未闭合代码块内：应用智能节流
    const elapsed = now - lastCommitTimeRef.current
    if (elapsed >= throttleMs) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      setThrottledShown(shown)
      lastCommitTimeRef.current = now
    } else if (timerRef.current === null) {
      const delay = Math.max(16, throttleMs - elapsed)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setThrottledShown(shownRef.current)
        lastCommitTimeRef.current = performance.now()
      }, delay)
    }
  }, [shown, unclosed, throttleMs])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  // 在未闭合代码块之外（或流已停止时），直接返回 `shown`。
  // 完全同步，零 1 帧延迟、零双重渲染、零调度抖动！
  if (!unclosed) {
    return shown
  }

  // 未闭合时，如果这是 fence 的开启帧，则立即显示。
  if (!wasUnclosedRef.current) {
    return shown
  }

  return throttledShown
}
