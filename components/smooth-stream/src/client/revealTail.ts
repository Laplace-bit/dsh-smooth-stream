/**
 * 长流式文本正文的「冻结前缀 / 活动尾部」切分。
 *
 * reveal 节奏是每个动画帧提交一次，每次提交都把新字符串交给 React。
 * 若把该字符串渲染为单个文本节点，每次提交的代价就与至今已显示的全部内容
 * 成正比：React 重新 diff 整个子树，浏览器重新栅格化整个节点，而盒子
 * 实际只显示最后一屏。在 `max` reasoning effort 下，一个思考块可达
 * 数十万字符；超过约 150k 后，仅这一项每帧开销就会超出 16.7ms 预算。
 *
 * 本模块在距写入头至少 `windowChars` 的段落边界处切分正文：
 *
 *   <span>{prefix}</span>   已冻结；React 看到相同字符串并跳过
 *   <span>{tail}</span>     每帧唯一被重写的节点
 *
 * {@link revealTailBoundary} 从写入头向后扫描来定位接缝，且只返回
 * 一个索引，因此逐帧探测不会产生分配，扫描范围也不超过 `windowChars`。
 * 前缀本身仅在该索引真正移动时才重新切片 —— 每显示一个窗口一次，
 * 而非每帧一次 —— 调用方按引用保留生成的字符串，让 React
 * 看到未变化的子节点并跳过它。
 *
 * 这种切分不可见：两个 span 都是 inline，`white-space`、换行与
 * 文本选择都像在单个节点上一样跨越接缝继续生效。
 */

export const REVEAL_TAIL_WINDOW_CHARS = 2048

/**
 * 冻结前缀结束处的索引：在距 `text` 末尾至少 `windowChars` 的
 * 段落断行处选取。
 *
 * 无分配且为 O(window)：两个反向扫描都在下界停止，因此数十万字符的
 * 正文与短文本的探测代价相同。
 * @param text - 完整已显示文本。
 * @param windowChars - 活动尾部的最小尺寸。
 * @returns 前缀长度；当文本仍处于首个窗口内或尚无接缝时返回 0。
 */
export function revealTailBoundary(text: string, windowChars = REVEAL_TAIL_WINDOW_CHARS): number {
  if (text.length <= windowChars) return 0
  const floor = text.length - windowChars
  // 优先取段落断行，其次任意换行，这样接缝不会落在词中间。
  // `lastIndexOf` 从 `floor` 开始反向查找，并在下界处停止。
  let boundary = text.lastIndexOf('\n\n', floor)
  if (boundary < 0) boundary = text.lastIndexOf('\n', floor)
  return boundary < 0 ? 0 : boundary + 1
}

export interface RevealTail {
  /** 接缝之前的全部内容。在接缝移动之前保持稳定。 */
  readonly prefix: string
  /** reveal 仍在写入的活动窗口。 */
  readonly tail: string
}

/**
 * {@link revealTailBoundary} 的非增量便捷形式，供不在逐帧路径上的调用方
 * 使用（测试、一次性读取）。
 * @param text - 完整已显示文本。
 * @param windowChars - 活动尾部的最小尺寸。
 * @returns 冻结前缀与活动尾部；没有接缝时返回空前缀。
 */
export function splitRevealTail(text: string, windowChars = REVEAL_TAIL_WINDOW_CHARS): RevealTail {
  const boundary = revealTailBoundary(text, windowChars)
  if (boundary === 0) return { prefix: '', tail: text }
  return { prefix: text.slice(0, boundary), tail: text.slice(boundary) }
}

/** 冻结前缀及其结束索引，由同一个状态一起持有。 */
export interface FrozenPrefix {
  readonly end: number
  readonly text: string
}
