/**
 * 思考正文自身的贴底滚动。
 *
 * 限高的思考框内部可以滚动，内容每来一行它就会变高，滚动容器必须始终停在
 * 最新一行上。这个框只有几行高，任何可见的滞后都会让最新文字跑到折叠线
 * 以下；因此和会话跟随不同，这里没有可动画的距离：每次提交都在当帧把滚动
 * 位置落到新的最大值。
 *
 * 决策写成纯函数，方便在没有渲染组件的情况下测试时序。
 */

/** 小于一个像素的余量视为已经贴底，不再写入。 */
export const THINK_TAIL_SETTLE_PX = 0.5

/** 思考正文贴底一帧的决策结果。 */
export interface ThinkTailFrame {
  /** 需要写入的滚动位置；已经贴底时为 `null`。 */
  readonly write: number | null
  /** 回传给下一帧的时间戳；本帧发生写入时为 `0`。 */
  readonly lastMs: number
  /** 保留调用方的状态形状；贴底不再携带速度。 */
  readonly velocity: number
  /** 本帧容器的 scrollHeight。 */
  readonly scrollHeight: number
  /** 调用方是否需要在下一帧再次调度。 */
  readonly again: boolean
}

/**
 * 判断本帧是否需要把思考正文贴到底部。
 * @param _previous - 上一帧携带的状态；贴底是无状态的，忽略此参数。
 * @param view - 本帧容器的几何信息。
 * @param now - 本帧时间戳。
 * @returns 滚动写入值、回传给下一帧的状态、以及是否继续调度。
 */
export function thinkTailFrame(
  _previous: { readonly lastMs: number, readonly velocity: number, readonly scrollHeight: number },
  view: {
    readonly scrollTop: number
    readonly scrollHeight: number
    readonly clientHeight: number
    readonly reduced: boolean
  },
  now: number,
): ThinkTailFrame {
  const max = Math.max(0, view.scrollHeight - view.clientHeight)
  if (max - view.scrollTop <= THINK_TAIL_SETTLE_PX) {
    return { write: null, lastMs: now, velocity: 0, scrollHeight: view.scrollHeight, again: false }
  }
  // 直接写 scrollHeight，浏览器会把它夹到真实的最大值：最后一行在当帧
  // 就与思考框底部齐平，不保留任何落后一行的余量。
  return { write: view.scrollHeight, lastMs: 0, velocity: 0, scrollHeight: view.scrollHeight, again: false }
}
