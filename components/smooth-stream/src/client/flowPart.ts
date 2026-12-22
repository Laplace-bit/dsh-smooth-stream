/**
 * 助手节点视图的 flow-part 路由。
 *
 * 0.1.7 起的内核会把同一个 assistant step 放到同一个 Turn 中最多两个渲染位置：
 * Turn 过程披露（process disclosure）中的 `reasoning` 成员，以及
 * 承载回答的 `response` 节点。每个位置都会拿到各自的 shadowed assistant 渲染器
 * 实例，以及 seat props 上的 `groupPart`，内置渲染器使两者彼此不重叠：
 *
 * ```ts
 * if (groupPart === 'reasoning' && block.kind !== 'reasoning') continue
 * if (groupPart === 'response' && block.kind === 'reasoning') continue
 * ```
 *
 * 忽略该字段的接管会把回复绘制两遍——一次在过程折叠区内（Turn 运行期间
 * Host 会强制展开），一次作为回答。旧内核每个 step 只渲染一次，也不发送
 * `groupPart`，其含义是“所有块都属于这里”。
 */

/** Host 交给一个 assistant step 的渲染位置。 */
export type AssistantStepPart = 'reasoning' | 'response'

/** 路由决策所需的结构性块形状；块负载保持不透明。 */
export interface FlowPartBlock {
  kind: string
}

/**
 * 判断某个 assistant 块是否属于本次渲染所拥有的 flow part。
 * @param block - assistant step 节点携带的块。
 * @param part - seat 传入的 `groupPart`，单次渲染的内核上不存在。
 * @returns 本次渲染是否应绘制该块。
 */
export function belongsToFlowPart(block: FlowPartBlock, part: AssistantStepPart | undefined): boolean {
  if (part === 'reasoning') return block.kind === 'reasoning'
  if (part === 'response') return block.kind !== 'reasoning'
  return true
}

/**
 * 判断当前活跃的流式 tail 块是否属于本次渲染所拥有的 flow part。
 * 在拆分内核（0.1.7+）上，只有拥有该 tail 块的 seat 可以认领对话滚动容器
 * （scrollport）的 follow leader。非活跃部分不得注册一个与之竞争的活跃
 * FollowHost，否则会造成逐帧的 leader 争夺与卡顿的自动滚动。
 */
export function isFlowPartActiveTail(
  blocks: readonly FlowPartBlock[],
  part: AssistantStepPart | undefined,
): boolean {
  if (part === undefined) return true
  const lastBlock = blocks[blocks.length - 1]
  return lastBlock !== undefined && belongsToFlowPart(lastBlock, part)
}
