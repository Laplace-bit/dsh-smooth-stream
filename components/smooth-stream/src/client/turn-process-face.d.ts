/**
 * DSH 0.1.2 completion-collapse 契约中的 turn-process 折叠面。
 *
 * 当节点属于一个投影 Turn 时，Host 侧会向每个 keyed Chat 渲染器传入
 * `turnProcess` owner prop：折叠决策来自会话快照（turn 已关闭 + 紧凑 transcript），
 * 渲染器应在折叠时隐藏其答案内联推理。锁定的 type-only 依赖早于该字段，
 * 因此在此声明该面并合并进 owner-props 接口；编译期擦除。
 */
export interface TurnProcessOwnerFace {
  /** 投影的答案锚点；答案尚未落地时为 null。 */
  readonly spec: { readonly answerStep: number | null, readonly inlineReasoning: boolean }
  /** 该节点的过程内容是否可折叠（turn 已关闭 + 紧凑模式）。 */
  readonly foldable: boolean
  /** 当前折叠状态，由 Host 跨会话持久化。 */
  readonly open: boolean
  /** 从渲染器侧折叠或展开（点击摘要、页内查找揭示）。 */
  setOpen(open: boolean): void
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeOwnerProps {
    /** 仅当节点属于投影 Turn 时存在（0.1.2+）。 */
    turnProcess?: TurnProcessOwnerFace | undefined
  }
}
