import { createElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import { FollowHost } from './FollowHost.tsx'
import { useProgressiveDomText } from './useProgressiveDomText.ts'
import { hasRecentConversationFollow } from './teleprompterGlide.ts'
import entranceCss from './AgentRowEntrance.module.css'

/** 经由 follow 包裹转发的 props；额外的 kit 座位原样透传。 */
export type FollowWrapProps = {
  node?: unknown
  renderSlot?: unknown
} & Record<string, unknown>

function openAgentLocation(node: unknown): boolean {
  if (node === null || typeof node !== 'object' || !('location' in node)) return false
  const location = (node as { location: unknown }).location
  if (location === null || typeof location !== 'object' || !('kind' in location)) return false
  const kind = (location as { kind: unknown }).kind
  if (!('turn' in location)) return false
  const turn = (location as { turn: unknown }).turn
  if (turn === null || typeof turn !== 'object' || !('status' in turn)) return false
  if (kind === 'turn') return (turn as { status: unknown }).status === 'open'
  if (kind !== 'step' || !('step' in location)) return false
  const step = (location as { step: unknown }).step
  return step !== null
    && typeof step === 'object'
    && 'status' in step
    && (step as { status: unknown }).status === 'open'
}

/**
 * 当 Chat 节点具有显式未完成的生命周期时为 true：assistant/workflow 的
 * `status: 'running'` payload、尚未落定的 Tool 根节点（缺少 `kind`），或当前
 * 尝试仍为 `scheduled` 的模型重试。已打开但其他状态未知的行由下面的
 * `isFollowableChatNode` 覆盖。
 * @param node - Chat 节点视图的 `node` prop。
 * @returns 该行是否应接管会话跟随。
 */
export function isGrowingChatNode(node: unknown): boolean {
  if (node === null || typeof node !== 'object' || !('data' in node)) return false
  const data = (node as { data: unknown }).data
  if (data === null || typeof data !== 'object') return false
  if ('status' in data && (data as { status: unknown }).status === 'running') return true
  if (
    'kind' in data
    && (data as { kind: unknown }).kind === 'command'
    && 'outcome' in data
    && (data as { outcome: unknown }).outcome === null
  ) return true
  if ('command' in data) {
    const command = (data as { command: unknown }).command
    if (
      command !== null
      && typeof command === 'object'
      && 'outcome' in command
      && (command as { outcome: unknown }).outcome === null
    ) return true
  }
  if ('root' in data) {
    const root = (data as { root: unknown }).root
    if (root !== null && typeof root === 'object' && !('kind' in root)) return true
  }
  if ('current' in data) {
    const current = (data as { current: unknown }).current
    if (
      current !== null
      && typeof current === 'object'
      && 'retryState' in current
      && (current as { retryState: unknown }).retryState === 'scheduled'
    ) return true
  }
  return false
}

/**
 * 对当前打开的 turn/step 中任何由 Agent 拥有的 Chat 行都为 true。这里是扩展性
 * 边界：新注册的 Context、Command、Tool 或 workflow 渲染器都能被跟随，无需再加
 * 一个按类型分支的判断。
 */
export function isFollowableChatNode(node: unknown): boolean {
  return isGrowingChatNode(node) || openAgentLocation(node)
}

/**
 * 当新挂载的、由 Agent 拥有的行属于当前打开的 Turn/Step，或它自身就是未落定且
 * 仍在增长的生命周期时为 true。
 * @param node - Chat 节点视图的 `node` prop。
 * @returns 其初始高度是否应经由会话跟随入场。
 */
export function shouldAnimateChatNodeEntrance(node: unknown): boolean {
  return isFollowableChatNode(node)
}

/** 仅运行时使用的回退：用于活动流末端处未知或已收尾的行。 */
function liveAgentTailMode(root: HTMLElement): 'turn' | 'handoff' | null {
  const port = root.closest<HTMLElement>('[data-conversation-scroll]')
  if (port === null) return null
  const row = root.closest<HTMLElement>('[data-chat-flow-key]')
  if (row !== null) {
    let sibling = row.nextElementSibling
    while (sibling !== null) {
      if (sibling instanceof HTMLElement && sibling.hasAttribute('data-chat-flow-key')) return null
      sibling = sibling.nextElementSibling
    }
  }
  const flow = root.closest<HTMLElement>('[data-chat-flow]')
  const hasTurnStatus = flow !== null && [...flow.children].some(child =>
    child instanceof HTMLElement
    && child.getAttribute('role') === 'status'
    && !child.hasAttribute('data-chat-flow-key'))
  if (hasTurnStatus) return 'turn'
  return hasRecentConversationFollow(port) ? 'handoff' : null
}

/**
 * 包裹已有的 Agent Chat 渲染器，使其入场与后续增长共享会话跟随。展示仍由被包裹
 * 的组件负责；kit 座位（`renderSlot`、locale、inject）原样透传。
 * @param Inner - 已注册的行组件。
 * @returns 一个由 follow 宿主承载的行。
 */
export function wrapFollowNodeView(
  Inner: ComponentType<FollowWrapProps>,
  useControlScroll?: () => boolean,
) {
  return function TypewriterFollowNodeView(props: FollowWrapProps) {
    const controlScroll = useControlScroll?.() ?? true
    const speedCpsRef = useRef(35)
    const hostRef = useRef<HTMLDivElement>(null)
    const growing = isGrowingChatNode(props.node)
    const structurallyFollowable = isFollowableChatNode(props.node)
    const structuralRef = useRef(structurallyFollowable)
    const [runtimeFollowable, setRuntimeFollowable] = useState(false)
    const runtimePersistentRef = useRef(false)
    const runtimeHandledRef = useRef(false)
    const followable = structurallyFollowable || runtimeFollowable
    const revealInitialRef = useRef(true)
    const [entering, setEntering] = useState(() => shouldAnimateChatNodeEntrance(props.node))
    const [growthPulse, setGrowthPulse] = useState(false)
    const followableRef = useRef(false)
    const growingRef = useRef(growing)
    const entranceActiveRef = useRef(entering || growthPulse)
    const growthExtentRef = useRef<number | null>(null)
    const mountedRef = useRef(true)
    const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    structuralRef.current = structurallyFollowable
    followableRef.current = followable
    growingRef.current = growing
    entranceActiveRef.current = entering || growthPulse
    const finishRuntimeReveal = useCallback(() => {
      if (structuralRef.current || runtimePersistentRef.current) return
      runtimeHandledRef.current = true
      setRuntimeFollowable(false)
    }, [])
    useProgressiveDomText(
      hostRef,
      followable,
      revealInitialRef.current,
      speedCpsRef,
      runtimeFollowable ? finishRuntimeReveal : undefined,
    )
    useLayoutEffect(() => {
      if (structurallyFollowable) return
      const root = hostRef.current
      if (root === null) return
      const mode = liveAgentTailMode(root)
      if (runtimeFollowable) {
        if (runtimePersistentRef.current && mode !== 'turn') {
          runtimePersistentRef.current = false
          runtimeHandledRef.current = true
          setRuntimeFollowable(false)
        }
        return
      }
      if (runtimeHandledRef.current || mode === null) return
      runtimePersistentRef.current = mode === 'turn'
      setRuntimeFollowable(true)
      setEntering(true)
    }, [runtimeFollowable, structurallyFollowable])
    const finishEntrance = useCallback(() => {
      growthExtentRef.current = null
      if (pulseTimerRef.current !== null) {
        clearTimeout(pulseTimerRef.current)
        pulseTimerRef.current = null
      }
      setEntering(false)
      setGrowthPulse(false)
    }, [])
    const onGrowth = useCallback((deltaPx: number) => {
      // 具有显式流式生命周期的行在完成前保持原有归属。对其它所有 Agent 行而言，
      // 纯粹的 layout 高度增加就足以作为滑动跟随的依据；渲染器类型与 payload 形状
      // 有意不参与判断。
      if (
        !mountedRef.current
        || !followableRef.current
        || growingRef.current
        || entranceActiveRef.current
      ) return
      growthExtentRef.current = deltaPx
      setGrowthPulse(true)
      if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
      pulseTimerRef.current = setTimeout(() => {
        pulseTimerRef.current = null
        setGrowthPulse(false)
      }, 1200)
    }, [])
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
      }
    }, [])
    return (
      <FollowHost
        active={growing}
        entrance={entering || growthPulse}
        onEntranceSettled={finishEntrance}
        onGrowth={followable ? onGrowth : undefined}
        entranceExtentRef={growthExtentRef}
        speedCpsRef={speedCpsRef}
        controlScroll={controlScroll}
        // 通用 Agent 行会对测量到的增长做揭示与弹簧动画，但不会为将来的 Markdown
        // 换行持续预留空间。把这种仅属于 assistant 的预测放在这里，会在 TurnStatus
        // 上方造成空闲空隙，并在较短的 Tool 行落定时出现可见回退。
        predictive={false}
        hostRef={hostRef}
        className={entranceCss.surface}
        entranceActive={entering || growthPulse}
      >
        {createElement(Inner, props)}
      </FollowHost>
    )
  }
}
