import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { JsonBlock, MarkdownText, ImageGallery } from './primitives-compat.tsx'
import type { ImageLoader, MessageImageLabels } from '@deepseek-ai/dsh-client-ui-attachment'
import type { ChatNodeViewProps, TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { belongsToFlowPart } from './flowPart.ts'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { IconThink } from './harnessIcons.ts'
import { notifyFollowCommit } from './teleprompterGlide.ts'
import { reportHotPath } from './debugRuntime.ts'
import { useSmoothStreamContent, type StreamSmoothingPreset } from './useSmoothStreamContent.ts'
import { useFpsGuard } from './useFpsGuard.ts'
import { useLogarithmicFade } from './useLogarithmicFade.ts'
import { useDecoupledMarkdown } from './useDecoupledMarkdown.ts'
import { useThinkTailGlide } from './useThinkTailGlide.ts'
import { useStreamGrowth } from './useStreamGrowth.ts'
import { FollowHost } from './FollowHost.tsx'
import { DEFAULT_STREAM_CONFIG, type StreamMode } from '../config.ts'
import {
  DEFAULT_THINK_FOLD,
  DEFAULT_TURN_FOLD,
  foldStateFor,
  type FoldOverride,
  type ThinkFoldPolicy,
} from '../fold-policy.ts'
import { DEFAULT_STREAM_SETTINGS, type StreamMotionPreference } from '../settings.ts'
import css from './TypewriterAssistantNodeView.module.css'

type AssistantProps = ChatNodeViewProps<'assistant-step'>
type MarkdownProps = Pick<ComponentProps<typeof MarkdownText>, 'labels' | 'fileMentions' | 'text'>

/**
 * 单个展开推理正文的 Kernel 插槽。接管方从不自己写出 registry key：
 * `index.ts` 分发 kernel 的 `conversation.chat.reasoning.body` 子插槽，
 * 并把结果交给这里。
 * @param text - 要渲染的推理文本，已做平滑处理。
 * @param running - 该块是否仍处于流式尾部。
 * @returns kernel 自身的正文贡献。
 */
export type ReasoningBodySeat = (text: string, running: boolean) => ReactNode

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || window.matchMedia === undefined) return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return reduced
}

/**
 * 判定该视图下揭示引擎是否应保持关闭。只有在 `auto` 模式下系统偏好才
 * 生效：`force-smooth` 会在这类机器上保持引擎开启——这些机器上系统级
 * 的减弱动效开关（或浏览器强制 flag）原本会静默绕过平滑，而
 * `force-reduced` 即使在系统要求动效时也将其禁用。致谢：三态设计由
 * @Zn-Dk 在 #21/#22 中提出。
 */
function useMotionReduced(preference: StreamMotionPreference): boolean {
  const system = usePrefersReducedMotion()
  if (preference === 'force-smooth') return false
  if (preference === 'force-reduced') return true
  return system
}

interface AnimatedMarkdownTextProps extends MarkdownProps {
  streaming: boolean
  logarithmicFade: boolean
  /** 经解析的减弱动效开关是否会让揭示引擎保持关闭。 */
  motionReduced: boolean
  followSpeedCpsRef?: { current: number } | undefined
  followRevealedCharsRef?: { current: number } | undefined
  followRevealScaleRef?: { current: number } | undefined
  onPredictiveChange?: ((predictive: boolean) => void) | undefined
  /** 报告最终文本分支是否仍有可见的揭示工作。 */
  onRevealActivityChange?: ((active: boolean) => void) | undefined
  preset: StreamSmoothingPreset
  shouldHoldBack: () => boolean
}

/** 在流式 Markdown 尾部尚未获得几何信息之前的保守回退值。 */
const PREDICTIVE_WRAP_FALLBACK_CHARS = 32
const STREAM_ANNOUNCEMENT_INTERVAL_MS = 800
const STREAM_ANNOUNCEMENT_MAX_CHARS = 320

interface PendingTextGeometry {
  root: HTMLElement
  visibleText: string
  fontSize: number
  wrapThresholdWidth: number | null
}

function approximateInlineWidth(text: string, emPx: number): number {
  let width = 0
  for (const char of text) {
    if (/\s/u.test(char)) width += emPx * 0.33
    else if (/^[\x00-\x7f]$/u.test(char)) width += emPx * 0.56
    else width += emPx
  }
  return width
}


/** 缓冲的源文本在排空之前是否可能跨到新的可视行。 */
function pendingTextCanGrow(
  root: HTMLElement | null,
  visibleText: string,
  pending: string,
  geometryRef: { current: PendingTextGeometry | null },
): boolean {
  if (pending === '') return false
  if (/[\r\n]/u.test(pending)) return true
  const pendingChars = [...pending]
  if (pendingChars.length >= PREDICTIVE_WRAP_FALLBACK_CHARS) return true
  if (root === null) return false

  let geometry = geometryRef.current
  if (geometry?.root !== root) {
    const rootWidth = root.clientWidth || 600
    geometry = { root, visibleText, fontSize: 14, wrapThresholdWidth: Math.max(120, rootWidth * 0.4) }
    geometryRef.current = geometry
  }
  return approximateInlineWidth(pending, geometry.fontSize) >= (geometry.wrapThresholdWidth ?? (geometry.fontSize * PREDICTIVE_WRAP_FALLBACK_CHARS))
}

function announcementChunkEnd(source: string, start: number): number {
  const hardEnd = Math.min(source.length, start + STREAM_ANNOUNCEMENT_MAX_CHARS)
  if (hardEnd === source.length) return hardEnd
  const softStart = start + Math.floor(STREAM_ANNOUNCEMENT_MAX_CHARS * 0.6)
  for (let index = hardEnd - 1; index >= softStart; index -= 1) {
    if (/[\s.,;:!?]/u.test(source[index] ?? '')) return index + 1
  }
  return hardEnd
}

/** 让屏幕阅读器的更新节奏独立于可视揭示帧。 */
interface StreamAnnouncementState {
  text: string
  revision: number
  present: boolean
}

/** 由 commit 驱动的 live region，与可见的 Markdown 子树隔离。 */
const StreamAnnouncement = memo(function StreamAnnouncement({
  text,
  active,
}: {
  text: string
  active: boolean
}) {
  const [announcement, setAnnouncement] = useState<StreamAnnouncementState>({
    text: '',
    revision: 0,
    present: active,
  })
  const sourceRef = useRef(text)
  const activeRef = useRef(active)
  const announcedOffsetRef = useRef(active ? 0 : text.length)
  const drainSourceRef = useRef<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const clearTimer = (): void => {
      if (timerRef.current === null) return
      clearTimeout(timerRef.current)
      timerRef.current = null
    }

    const publishNext = (source: string): boolean => {
      const start = Math.min(announcedOffsetRef.current, source.length)
      const end = announcementChunkEnd(source, start)
      if (end <= start) return false
      announcedOffsetRef.current = end
      setAnnouncement(previous => ({
        text: source.slice(start, end),
        revision: previous.revision + 1,
        present: true,
      }))
      return end < source.length
    }

    const hideAfterLinger = (): void => {
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (activeRef.current) return
        drainSourceRef.current = null
        setAnnouncement(previous => ({ ...previous, present: false }))
      }, STREAM_ANNOUNCEMENT_INTERVAL_MS)
    }

    const drainNext = (): void => {
      const source = drainSourceRef.current
      if (source === null) return
      if (!publishNext(source)) {
        hideAfterLinger()
        return
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (activeRef.current) return
        drainNext()
      }, STREAM_ANNOUNCEMENT_INTERVAL_MS)
    }

    const scheduleLive = (): void => {
      if (timerRef.current !== null || announcedOffsetRef.current >= sourceRef.current.length) return
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (!activeRef.current) return
        const source = sourceRef.current
        if (publishNext(source)) scheduleLive()
      }, STREAM_ANNOUNCEMENT_INTERVAL_MS)
    }

    const wasActive = activeRef.current
    const previousSource = sourceRef.current
    const continuingDrain = !active && !wasActive && drainSourceRef.current !== null
    if (
      !continuingDrain
      && (!text.startsWith(previousSource) || announcedOffsetRef.current > text.length)
    ) {
      announcedOffsetRef.current = 0
    }
    sourceRef.current = text
    activeRef.current = active

    if (active) {
      if (!wasActive) {
        clearTimer()
        drainSourceRef.current = null
        setAnnouncement(previous => ({
          text: '',
          revision: previous.revision + 1,
          present: true,
        }))
      }
      scheduleLive()
      return
    }

    if (!wasActive) {
      if (drainSourceRef.current === null) announcedOffsetRef.current = text.length
      return
    }

    clearTimer()
    drainSourceRef.current = text
    drainNext()
  }, [active, text])

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])

  if (!active && !announcement.present) return null
  const activating = active && !activeRef.current
  return (
    <span
      className={css.visuallyHidden}
      aria-live="polite"
      aria-atomic="true"
    >
      <span key={announcement.revision}>{activating ? '' : announcement.text}</span>
    </span>
  )
})

/**
 * 平滑流式文本分支。回复进行期间，累积的源文本经平滑器按跟踪模型到达
 * 的速度揭示，并由 Harness `MarkdownText` 的流式分支渲染（增量解析、
 * 冻结非尾部块），因此既没有裸文本尾部，也没有 text-to-markdown 切换：
 * 整棵树全程保持 markdown。外层 assistant owner 跟随所有文本增长，包括
 * 最终的排空，因此换行无需在完成时交接即可平滑滑动。队列排空后，稳定
 * 的完整解析（KaTeX 数学、fence 高亮、文件提及）恰好切换一次。
 */
/**
 * 经过 MEMO 化，而这正是关键。
 *
 * 长对话中每轮保留一个回答正文，而其下的 Markdown 子树是文档中最贵的
 * 部分。没有 memo 时，每次揭示 commit 都会重新渲染每一个历史回答正文：
 * 真实应用测得，在还没渲染到流式回答之前就已产生约 63ms 的渲染工作，
 * 这已是整个帧预算。
 *
 * 每个 prop 在构造上都是稳定的——文本是字符串，labels 与 mentions 已
 * memo 化，回调是无依赖的 `useCallback`/`useMemo`——因此已稳定的回答
 * 现在会完全跳过渲染。
 */
const AnimatedMarkdownText = memo(function AnimatedMarkdownText({
  text,
  labels,
  fileMentions,
  streaming,
  logarithmicFade,
  motionReduced,
  followSpeedCpsRef,
  followRevealedCharsRef,
  followRevealScaleRef,
  onPredictiveChange,
  onRevealActivityChange,
  preset,
  shouldHoldBack,
}: AnimatedMarkdownTextProps) {
  const reduced = motionReduced
  const [typing, setTyping] = useState(streaming)
  const localSpeedCpsRef = useRef(35)
  const followRootRef = useRef<HTMLDivElement>(null)
  const predictionSourceRef = useRef<string | null>(null)
  const predictionStateRef = useRef(false)
  const predictionGeometryRef = useRef<PendingTextGeometry | null>(null)
  const speedCpsRef = followSpeedCpsRef ?? localSpeedCpsRef
  const displayed = useSmoothStreamContent(text, {
    enabled: typing && !reduced,
    inputComplete: !streaming,
    preset,
    shouldHoldBack,
    speedCpsRef,
    revealedCharsRef: followRevealedCharsRef,
    revealScaleRef: followRevealScaleRef,
    onRevealCommit: () => { notifyFollowCommit(followRootRef.current) },
  })
  const shown = reduced ? text : displayed
  const live = typing && !reduced
  const markdownShown = useDecoupledMarkdown(shown, live)
  useLogarithmicFade(followRootRef, logarithmicFade && !reduced, live, speedCpsRef)

  /**
   * 回答路径的渲染+提交开销。
   *
   * 每次揭示 commit 时回答都会增长，而每次都会把整段文本交给 Markdown
   * 渲染器。这里把该开销与推理路径分开度量，从而能把慢帧归因到真正慢
   * 的那条路径上。
   */
  const answerRenderStartedAtRef = useRef(0)
  answerRenderStartedAtRef.current = performance.now()
  useLayoutEffect(() => {
    reportHotPath('answer.renderCommit', performance.now() - answerRenderStartedAtRef.current)
  })

  useEffect(() => {
    const root = followRootRef.current
    if (root === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (predictionGeometryRef.current?.root === root) predictionGeometryRef.current = null
    })
    observer.observe(root)
    return () => { observer.disconnect() }
  }, [])

  useLayoutEffect(() => {
    if (onPredictiveChange === undefined) return
    const pending = text.slice(shown.length)
    const sourceChanged = predictionSourceRef.current !== text
    const next = !live || !streaming || pending === ''
      ? false
      : sourceChanged
        ? pendingTextCanGrow(followRootRef.current, shown, pending, predictionGeometryRef)
        : predictionStateRef.current
    predictionSourceRef.current = text
    predictionStateRef.current = next
    onPredictiveChange(next)
  }, [live, onPredictiveChange, shown, streaming, text])

  useLayoutEffect(() => {
    onRevealActivityChange?.(live)
  }, [live, onRevealActivityChange])

  // 流已关闭：继续揭示剩余队列，然后恰好切换一次到稳定的解析结果。
  // 在此之前 markdown 树保持挂载。
  useEffect(() => {
    if (typing && !streaming && shown.length === text.length) setTyping(false)
  }, [shown, streaming, text, typing])

  // 行可能在投影把 assistant step 翻转为 `running` 之前就挂载，这会让
  // `typing` 永远冻结在 false，使整个回复期间揭示引擎都处于关闭状态。
  // 在上升沿重新激活，让晚到的流式启动仍能被平滑。（采纳自 @Zn-Dk 的 #22。）
  useEffect(() => {
    if (streaming) setTyping(true)
  }, [streaming])

  if (!streaming && !live && text.trim() === '') return null

  return (
    <div ref={followRootRef} className={css.follow} data-follow-text="">
      <MarkdownText
        // `shown` 在完成排空期间始终保持权威：只有队列真正排空后才换上
        // 稳定的解析结果。提前渲染 `text` 会绕过排空，让尾部瞬移。
        text={live ? markdownShown : text}
        streaming={live}
        labels={labels}
        fileMentions={live ? undefined : fileMentions}
      />
    </div>
  )
})

function imageLabels(t: AssistantProps['t']): MessageImageLabels {
  return {
    image: t('image.label'),
    open: t('image.openOriginal'),
    openNamed: label => t('image.openOriginalLabel', { label }),
    loading: t('image.loading'),
    loadFailed: t('image.loadFailed'),
    lightbox: {
      dialog: t('image.preview'),
      close: t('image.closePreview'),
    },
  }
}

/**
 * 应用可搜索的隐藏状态，而不卸载稳定的子树——Host 的完成折叠就是这样
 * 隐藏回答内联推理的，因此接管渲染器必须复现该行为才能留在契约之内：
 * 该行消失进 Host 的 process summary，并在页内查找时重新出现。
 * （对应 Harness chat kit 的 `useSearchableHidden`。）
 */
function useSearchableHidden(
  hidden: boolean,
  reveal: () => void,
): RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    if (hidden && element.contains(element.ownerDocument.activeElement)) {
      reveal()
      return
    }
    if (hidden) element.setAttribute('hidden', 'until-found')
    else element.removeAttribute('hidden')
  }, [hidden, reveal])
  useEffect(() => {
    const element = ref.current
    if (element === null) return
    element.addEventListener('beforematch', reveal)
    return () => { element.removeEventListener('beforematch', reveal) }
  }, [reveal])
  return ref
}

/**
 * 一个按 Host 折叠契约包装的回答内联推理块。Host 计算折叠决策（轮次已
 * 关闭、紧凑 transcript、该节点即回答），并通过 `turnProcess` owner prop
 * 下发；被折叠时，该块隐藏进 Host 的 "thought" summary 行，而不是继续
 * 挂载在回答上方。
 */
function FoldableReasoning({
  hidden,
  reveal,
  children,
}: {
  hidden: boolean
  reveal: () => void
  children: ReactNode
}) {
  const ref = useSearchableHidden(hidden, reveal)
  return (
    <div ref={ref} data-turn-process-inline={hidden || undefined}>
      {children}
    </div>
  )
}

/**
 * 某个 code unit 是否属于 `String.prototype.trimEnd` 会去掉的空白。
 *
 * 覆盖 ASCII 空白，以及流式模型回复中会出现的分隔符与不换行空格，
 * 使 {@link latestLine} 精确裁掉与 `trimEnd()` 相同的内容，且从不需要
 * 真正生成裁剪后的副本。
 */
function isTrailingWhitespace(code: number): boolean {
  return code === 0x20 // space
    || (code >= 0x09 && code <= 0x0d) // tab, LF, VT, FF, CR
    || code === 0xa0 // no-break space
    || code === 0x1680 // ogham space mark
    || (code >= 0x2000 && code <= 0x200a) // en/em/thin spaces
    || code === 0x2028 || code === 0x2029 // line/paragraph separator
    || code === 0x202f || code === 0x205f // narrow/middle mathematical space
    || code === 0x3000 // ideographic space
    || code === 0xfeff // zero-width no-break space
}

// 仅供预览：正文始终保留每个源码 code unit，以便选中复制。
const THINK_SUMMARY_CHARS = 320
// 尾部超过两块时按实际行边界冻结，限制每次 appendData 触及的文本量。
const THINK_CHUNK_CHARS = 256
/**
 * 边界测量会检查的最长尾部。
 *
 * 测量用 Range 几何探测对尾部做二分查找，而第一次探测必须把尾部的整个
 * 文本节点排版出来——因此其开销随尾部增长。在真实应用中测得，5 万字符
 * 的尾部在单次 commit 中耗时 22-51ms，本身就足以掉一帧。这么长的尾部
 * 只会在生产者跑得比揭示更快时出现；此时廉价的固定偏移回退会将其冻结，
 * 且不产生任何 layout 开销。
 */
const THINK_MEASURE_MAX_CHARS = 16384
const THINK_BIDI_PATTERN = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u202a-\u202e\u2066-\u2069]/u

function firstLine(text: string): string {
  const preview = text.slice(0, THINK_SUMMARY_CHARS)
  const newline = preview.indexOf('\n')
  let end = newline === -1 ? preview.length : newline
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1
  return preview.slice(0, end)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

interface ThinkingChunk {
  text: string
  isolated: boolean
}
interface ThinkingChunks {
  source: string
  end: number
  chunks: readonly ThinkingChunk[]
  hasBidi: boolean
}
const emptyThinkingChunks = (): ThinkingChunks => ({ source: '', end: 0, chunks: [], hasBidi: false })

const FrozenThinkingChunks = memo(function FrozenThinkingChunks({ chunks }: { chunks: readonly ThinkingChunk[] }) {
  return <>{chunks.map((chunk, index) => (
    <span key={index} className={chunk.isolated ? css.thinkChunk : undefined} data-thinking-chunk={chunk.isolated ? 'block' : 'inline'}>{chunk.text}</span>
  ))}</>
})

/** 返回源码码点边界，绝不落在 emoji 的低位半区。 */
function thinkingCodepointStart(text: string, offset: number): number {
  return offset > 0 && isHighSurrogate(text.charCodeAt(offset - 1)) ? offset - 1 : offset
}

/** 只读：所有晋升都使用同一份未经修改的尾部 layout。 */
function measuredThinkingBoundaries(node: Text, text: string): number[] | null {
  // 新块同时也是新的 bidi 段落。仅凭行几何无法证明跨块的 bidi 解析等价，
  // 因此对 RTL 和显式 bidi 控制符保留 inline layout，而不是悄悄改变其
  // 呈现方式。
  if (THINK_BIDI_PATTERN.test(text)) return null
  const range = node.ownerDocument.createRange()
  if (typeof range.getBoundingClientRect !== 'function') return null
  const probeStart = performance.now()
  let probes = 0
  const topAt = (offset: number): number | null => {
    const start = thinkingCodepointStart(text, offset)
    range.setStart(node, start)
    range.setEnd(node, Math.min(text.length, start + (isHighSurrogate(text.charCodeAt(start)) ? 2 : 1)))
    probes += 1
    const rect = range.getBoundingClientRect()
    return rect.height > 0 && Number.isFinite(rect.top) ? rect.top : null
  }
  const boundaries: number[] = []
  let start = 0
  // 整个尾部在一次遍历中测量，结果在一次写入中冻结：逐个边界测量会为
  // 每个边界串上一次 state update，而 React 的嵌套更新上限会拒绝这条链。
  //
  // 一次遍历的开销就是尾部文本节点排版的开销，它随尾部增长。
  // `THINK_MEASURE_MAX_CHARS` 对此设限：超过该长度的尾部完全不测量，改由
  // 廉价的固定偏移回退将其冻结。这么长的尾部只会在生产者跑得比揭示更快
  // 时出现，将其内联冻结既安全又即时。
  while (text.length - start > THINK_CHUNK_CHARS * 2) {
    const target = thinkingCodepointStart(text, start + THINK_CHUNK_CHARS)
    const top = topAt(target)
    const startTop = topAt(start)
    if (top === null || startTop === null || top <= startTop + 0.5) {
      reportHotPath('think.chunkMeasure.probes', probes)
      reportHotPath('think.chunkMeasure', performance.now() - probeStart)
      return null
    }
    // 找到 target 实际可视行上的第一个源字符，而不是猜测的宽度或固定的
    // 源码边界。此循环中没有任何 layout 写入。
    let low = start
    let high = target
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      const middleTop = topAt(middle)
      if (middleTop === null) {
        reportHotPath('think.chunkMeasure.probes', probes)
        reportHotPath('think.chunkMeasure', performance.now() - probeStart)
        return null
      }
      if (middleTop < top - 0.5) low = middle + 1
      else high = middle
    }
    const boundary = thinkingCodepointStart(text, low)
    const before = boundary > 0 ? topAt(thinkingCodepointStart(text, boundary - 1)) : null
    // 宁可拒绝有歧义/非单调的几何，也不要引入一次换行。
    if (boundary <= start || topAt(boundary) !== top || before === null || before >= top - 0.5
      || (text[boundary - 1] === '\r' && text[boundary] === '\n')) {
      reportHotPath('think.chunkMeasure.probes', probes)
      reportHotPath('think.chunkMeasure', performance.now() - probeStart)
      return null
    }
    boundaries.push(boundary)
    start = boundary
  }
  reportHotPath('think.chunkMeasure.probes', probes)
  reportHotPath('think.chunkMeasure', performance.now() - probeStart)
  return boundaries
}

/** 有界的实时格式化上下文，带不可变、已测量的行首块。 */
const ThinkBodyText = memo(function ThinkBodyText({ shown }: { shown: string }) {
  const tailRef = useRef<HTMLSpanElement>(null)
  const [frozen, setFrozen] = useState<ThinkingChunks>(emptyThinkingChunks)
  const [layoutRevision, setLayoutRevision] = useState(0)
  // 当前位于实时尾部中的文本、其起始的冻结偏移，以及它上次同步所依据的
  // 源文本。
  const tailStateRef = useRef({ length: 0, start: -1, source: '' })
  const extendsFrozenSource = shown.startsWith(frozen.source)
  // 追加之后，只有新的尾部可能引入 bidi 字符。保留全前缀检查，使更正
  // （包括等长编辑）仍然触发重置。
  const bidiParagraph = extendsFrozenSource
    ? frozen.hasBidi || THINK_BIDI_PATTERN.test(shown.slice(frozen.source.length))
    : THINK_BIDI_PATTERN.test(shown)
  const append = extendsFrozenSource
    && (!bidiParagraph || !frozen.chunks.some(chunk => chunk.isolated))
  const next = append ? frozen : emptyThinkingChunks()
  // 更正，包括等长替换，绝不能把旧文本画出来。
  if (!append) setFrozen(next)

  useLayoutEffect(() => {
    const tail = tailRef.current
    const body = tail?.parentElement
    if (body === undefined || body === null) return
    const reset = (): void => {
      setFrozen(emptyThinkingChunks())
      setLayoutRevision(value => value + 1)
    }
    let width: number | undefined
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      const entry = entries.find(item => item.target === body)
      if (entry === undefined) return
      const nextWidth = entry.contentRect.width
      if (width !== undefined && nextWidth !== width) reset()
      width = nextWidth
    })
    observer?.observe(body)
    const fonts = body.ownerDocument.fonts
    fonts?.addEventListener('loadingdone', reset)
    // 只接管完全位于该正文内的选区。Range.toString 会保留原始源码换行，
    // 而不是 CSS 块级剪贴板换行。
    const copy = (event: ClipboardEvent): void => {
      const selection = body.ownerDocument.getSelection()
      if (event.clipboardData === null || selection === null || selection.rangeCount !== 1 || selection.isCollapsed) return
      const range = selection.getRangeAt(0)
      if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return
      event.clipboardData.setData('text/plain', range.toString())
      event.preventDefault()
    }
    body.addEventListener('copy', copy)
    return () => {
      observer?.disconnect()
      fonts?.removeEventListener('loadingdone', reset)
      body.removeEventListener('copy', copy)
    }
  }, [])

  /**
   * 让实时尾部的 DOM 文本与 `shown` 保持同步。
   *
   * 尾部必须追加，绝不能被替换。React 把整段尾字符串写入 span，会在每次
   * 揭示 commit 时重设文本节点的 VALUE，而文本节点值的变化会重新整形并
   * 重新断行整个节点。用小块限制活动尾部长度，避免每次揭示都重排长正文。
   *
   * 追加增量可保留浏览器对未触碰前缀的整形结果。冻结边界会移动尾部的
   * 起点，此时尾部确实缩短，因此该情况直接整体替换文本。
   */
  useLayoutEffect(() => {
    const tailWriteStart = performance.now()
    const tail = tailRef.current
    if (tail === null) return
    const state = tailStateRef.current
    let node = tail.firstChild
    if (node === null || node.nodeType !== 3) {
      tail.textContent = ''
      node = tail.ownerDocument.createTextNode('')
      tail.appendChild(node)
      state.length = 0
      state.start = -1
      state.source = ''
    }
    const textNode = node as Text
    // 只有当源文本确实是上次同步内容的延伸时才允许追加尾部。更正（生产者
    // 发送了不同文本）绝不能把过时字符留在屏幕上。
    const pureAppend = state.source !== ''
      && shown.length >= state.source.length
      && shown.startsWith(state.source)
    if (state.start === next.end && pureAppend) {
      const delta = shown.slice(state.source.length)
      state.source = shown
      if (delta === '') return
      textNode.appendData(delta)
      state.length += delta.length
      reportHotPath('think.tailAppend', performance.now() - tailWriteStart)
      return
    }
    // 冻结边界移动了，或源文本被更正：整段重写。
    const desired = shown.slice(next.end)
    textNode.data = desired
    state.length = desired.length
    state.start = next.end
    state.source = shown
    reportHotPath('think.tailRewrite', performance.now() - tailWriteStart)
  }, [shown, next])

  useLayoutEffect(() => {
    if (shown.length - next.end <= THINK_CHUNK_CHARS * 2) return
    const measuredStart = performance.now()
    const text = shown.slice(next.end)
    const node = tailRef.current?.firstChild
    const measured = next.chunks.some(chunk => !chunk.isolated) || node?.nodeType !== 3
      ? null
      : text.length > THINK_MEASURE_MAX_CHARS
        ? null
        : measuredThinkingBoundaries(node as Text, text)
    reportHotPath('think.chunkMeasure', performance.now() - measuredStart)
    reportHotPath('think.chunkMeasure.textLen', text.length)
    const boundaries = measured ?? []
    if (measured === null) {
      // JSDOM/隐藏/不可测量的 layout：仅使用不可变的 INLINE 块。
      let end = 0
      while (text.length - end > THINK_CHUNK_CHARS * 2) {
        end = thinkingCodepointStart(text, end + THINK_CHUNK_CHARS)
        boundaries.push(end)
      }
    }
    if (boundaries.length === 0) return
    let start = 0
    const chunks = [...next.chunks]
    for (const end of boundaries) {
      chunks.push({ text: text.slice(start, end), isolated: measured !== null })
      start = end
    }
    // 在所有几何读取完成后，恰好写入一次。
    setFrozen({ source: shown, end: next.end + start, chunks, hasBidi: bidiParagraph })
  }, [shown, next, layoutRevision])

  return <><FrozenThinkingChunks chunks={next.chunks} /><span ref={tailRef} /></>
})

/**
 * 由哪个渲染器绘制流式推理正文。
 *
 * 生成中默认增量绘制原文，结束后交还 Host 的排版和翻译。
 * 显式指定 host 时，整个过程保留正文插槽。
 *
 * 从 `localStorage` 读取，以便在运行中的窗口里切换，但每个组件只读一次：
 * 每次渲染都同步读存储纯属热路径上的额外开销。
 */
function readBodyRenderer(): 'smooth' | 'host' {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem('dsh-smooth-stream:bodyRenderer') === 'host' ? 'host' : 'smooth'
  } catch {
    return 'smooth'
  }
}

function latestLine(text: string): string {
  // 即使是超长的单行或大段空白，扫描与分配也都设有上限。这里只是折叠头
  // 预览，绝不是正文。
  const floor = Math.max(0, text.length - THINK_SUMMARY_CHARS)
  let end = text.length
  while (end > floor && isTrailingWhitespace(text.charCodeAt(end - 1))) end -= 1
  if (end === floor) return ''
  let start = end
  while (start > floor && text.charCodeAt(start - 1) !== 0x0a) start -= 1
  if (start > 0 && isHighSurrogate(text.charCodeAt(start - 1))) start += 1
  return text.slice(start, end)
}

/**
 * 内置 Think 折叠块，接收平滑后的 `text` 数据流。chevron 与整行点击仍由
 * 折叠块外壳处理，插件的 AnimatedDisclosure 以高度动画的正文渲染它
 * （harness 原语会挂载再卸载正文，无法平滑滑动）。只有当该块是流式尾部
 * 时该行才展开，思考一结束就关闭——无论是后面出现新块，还是 assistant
 * 节点稳定下来——而不是等回复其余部分仍在流式时就关闭。
 *
 * 经过 MEMO 化，而这正是关键：长对话中每个推理块都保留一个这样的组件，
 * 而每次揭示 commit 都会重新渲染 transcript。没有 memo 时，每个块都会随之
 * 重渲染——在真实应用中测得，82 个折叠块在每一次 commit 上都耗费约 23ms
 * 的 React 工作，正好吃满整个帧预算。每个 prop 在构造上都是稳定的（字符串、
 * 布尔值、ref 或已 memo 的对象），因此未变的块现在会完全跳过渲染。
 */
const AnimatedReasoning = memo(function AnimatedReasoning({
  text,
  running,
  preset,
  thinkFold,
  motionReduced,
  logarithmicFade,
  shouldHoldBack,
  followSpeedCpsRef,
  followRevealScaleRef,
  snapAutoCollapse,
  eager = false,
  renderBody,
  t,
}: {
  text: string
  running: boolean
  preset: StreamSmoothingPreset
  /** 该推理块在各阶段的折叠状态与展开高度。 */
  thinkFold: ThinkFoldPolicy
  motionReduced: boolean
  logarithmicFade: boolean
  shouldHoldBack: () => boolean
  followSpeedCpsRef?: { current: number } | undefined
  followRevealScaleRef?: { current: number } | undefined
  /** 0.1.x 的单行会瞬间完成自动关闭，让 follower 吸收高度阶跃；0.2.x 上折叠恰好落在所有权交接处，因此必须平滑滑动。 */
  snapAutoCollapse: boolean
  /** 该推理块是否属于活跃或最新的轮次（用于 lazy 翻译门控）。 */
  eager?: boolean | undefined
  /**
   * 展开推理正文的 Kernel 插槽，仅当 kernel 自身默认实现之外的特性替换了
   * `conversation.chat.reasoning.body` 时才存在。此时接管渲染器会渲染该
   * 贡献而非自己的正文，从而让 host 原生翻译及后续的推理正文特性继续生效；
   * 在此期间插件自己的显示层翻译会让路。
   */
  renderBody?: ReasoningBodySeat | undefined
  t: AssistantProps['t']
}) {
  const reduced = motionReduced
  const target = foldStateFor(thinkFold, running)
  const [expanded, setExpanded] = useState(target === 'expanded')
  const [autoClosed, setAutoClosed] = useState(target === 'collapsed')
  const summaryRef = useRef<HTMLSpanElement>(null)
  const summaryWasRunning = useRef(false)
  const fadeRootRef = useRef<HTMLDivElement>(null)
  // 自定义的思考自动滚动与对数淡出驱动的是同一个节点，因此复用那个 ref
  // 对象，而不是再装一个（callback ref 会在每次渲染时重新挂载）。
  const thinkBodyRef = fadeRootRef
  const localFadeSpeedRef = useRef(35)
  const fadeSpeedRef = followSpeedCpsRef ?? localFadeSpeedRef
  const userScrolledRef = useRef(false)
  // 最新的“实时流仍拥有该滚动容器”状态。每次渲染都跟踪它，以便排队中的帧
  // 能重新读取：在调度与帧之间发生的停止或折叠绝不能移动视口。
  const followActiveRef = useRef(false)
  followActiveRef.current = running && expanded
  const commitAnchorRef = useRef<HTMLDivElement>(null)
  // running→false 的翻转就是自动关闭：它会立即折叠，由 follower 的 settle
  // 弹簧吸收高度阶跃。之后的手动切换仍保留 CSS 滑动。
  const displayed = useSmoothStreamContent(text, {
    // 折叠的正文没有可见的揭示工作。把完整源文本保留在已挂载的子树中，
    // 但不要把动画帧花在排空隐藏文本上。
    enabled: running && expanded && !reduced,
    preset,
    // 快速长思考的 provider 可能超过 600 cps 的美观节奏。为追赶设上限，
    // 同时避免把每批到达的文本变成一次巨大的 paint。
    maxLiveLagChars: 512,
    shouldHoldBack,
    speedCpsRef: fadeSpeedRef,
    revealScaleRef: followRevealScaleRef,
    onRevealCommit: () => {
      if (followActiveRef.current) notifyFollowCommit(commitAnchorRef.current)
    },
  })
  const shown = running && expanded && !reduced ? displayed : text
  const [translation, setTranslation] = useState<{ key: string; text: string } | null>(null)
  const translationKeyRef = useRef<string>('')
  const inFlightRef = useRef<{ controller: AbortController; key: string } | null>(null)
  // 某个 kernel 特性拥有展开的正文：绘制它，翻译也交给它，因为同一推理行
  // 里两份翻译会互相矛盾。
  const ownsBody = renderBody === undefined
  let enabled = true
  let lang = 'zh-CN'
  let mode = 'lazy'
  try {
    if (ownsBody && !running && typeof localStorage !== 'undefined') {
      enabled = localStorage.getItem('dsh-think-translate:think') !== 'false'
      lang = localStorage.getItem('dsh-think-translate:lang') || 'zh-CN'
      mode = localStorage.getItem('dsh-think-translate:mode') || 'lazy'
    }
  } catch {
    // 存储读取出错时回退到默认值。
  }
  const cacheKey = `${lang}|${text}`
  // 已稳定的块可以在没有 running 阶段的情况下变化；只显示它自己的翻译。
  const visibleTranslation = ownsBody && !running && enabled && translation?.key === cacheKey
    ? translation.text
    : null

  useEffect(() => {
    // 某个 kernel 特性拥有正文；对该块，本插件不保留自己的任何翻译状态。
    if (!ownsBody) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }
    // 1. 延迟到块稳定后再翻译，以保持打字机动画纯净，并避免用流式文本的
    // 部分快照淹没后端。
    if (running) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }
    if (!text || !text.trim()) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }
    if (!enabled) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }

    // 2. 遵循同级插件的翻译时机模式：
    // - 'eager'：翻译所有行
    // - 'lazy'（默认）：立即翻译最新/活跃行，历史行等待展开
    // - 'expand'：等待任意行展开
    const shouldTranslate = mode === 'eager' || (mode === 'lazy' && eager) || expanded
    if (!shouldTranslate) {
      return
    }

    // 请求所有权与折叠开关无关：如果已经翻译过，或正在请求完全相同的文本，
    // 就不要重复请求，也不要中止进行中的请求。
    if (translationKeyRef.current === cacheKey || inFlightRef.current?.key === cacheKey) return

    inFlightRef.current?.controller.abort()
    const controller = new AbortController()
    inFlightRef.current = { controller, key: cacheKey }

    // 3. 请求成功后才提交 cache key。
    fetch('/_xlate/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, target: lang }),
      signal: controller.signal,
    })
      .then(async res => (res.ok ? res.json() : null))
      .then(data => {
        if (controller.signal.aborted) return
        if (data && data.ok && !data.skipped && typeof data.text === 'string' && data.text.trim() && data.text !== text) {
          translationKeyRef.current = cacheKey
          setTranslation({ key: cacheKey, text: data.text })
        }
      })
      .catch(() => {
        // 端点在未启用或不可达时优雅回退。
      })
      .finally(() => {
        if (inFlightRef.current?.controller === controller) {
          inFlightRef.current = null
        }
      })
  }, [ownsBody, text, running, expanded, eager, enabled, lang, mode])

  useEffect(() => {
    return () => {
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
    }
  }, [])

  const summary = expanded ? '' : running
    ? latestLine(shown)
    : (visibleTranslation ? firstLine(visibleTranslation) : firstLine(text))
  useLogarithmicFade(fadeRootRef, logarithmicFade && !reduced && expanded, running, fadeSpeedRef)

  // 只有阶段及其答案驱动折叠。若依赖整个策略，则在仅 `height` 变化时也会
  // 重新断言答案，把读者刚刚打开的块折叠回去。
  useLayoutEffect(() => {
    // 阶段翻转时由策略而非流决定折叠：running 与 settled 各自携带自己的
    // 答案，因此块可以在流开始时展开，并在翻转后保持。其间的手动切换不会
    // 被抢回，因为该 effect 只在阶段或其答案变化时运行。
    setExpanded(target === 'expanded')
    // 由策略驱动的折叠属于自动折叠：0.1.x 会瞬间完成，让 follower 吸收高度
    // 阶跃，而不是连轨道也一起做动画。
    setAutoClosed(target === 'collapsed')
    if (running) {
      userScrolledRef.current = false
    }
    // 改变该块高度的 commit 必须在同一个 task 内把修正交给 follower，以免
    // “已增长但尚未补偿”的帧抵达 paint。
    notifyFollowCommit(commitAnchorRef.current)
  }, [running, target])
  // 仅高度变化时重新测量该块，而不触碰折叠状态。
  useLayoutEffect(() => {
    notifyFollowCommit(commitAnchorRef.current)
  }, [thinkFold.height])

  // 尾部滑动搭乘共享的 document 时钟，而不是私有的 rAF 链；原因见
  // useThinkTailGlide。
  useThinkTailGlide({
    elementRef: thinkBodyRef,
    active: running && expanded,
    reduced,
    followActiveRef,
    userScrolledRef,
  })

  useEffect(() => {
    const el = thinkBodyRef.current
    if (el === null) return
    let isPointerDown = false
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        userScrolledRef.current = true
      } else if (e.deltaY > 0) {
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= 30) {
          userScrolledRef.current = false
        }
      }
    }
    const onPointerDown = () => {
      isPointerDown = true
    }
    const onPointerUp = () => {
      isPointerDown = false
    }
    // 有上限的盒子是观察推理内容的一扇窗，因此滑过其上边缘的文本会逐渐
    // 消隐，而不是被边界生硬切断。其启用取决于滚动位置：静止时第一行必须
    // 保持完全清晰可读。
    const syncTopFade = () => {
      const scrolled = el.scrollTop > 1
      if (scrolled !== el.hasAttribute('data-scrolled')) el.toggleAttribute('data-scrolled', scrolled)
    }
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 30
      syncTopFade()
      if (atBottom) {
        userScrolledRef.current = false
      } else if (isPointerDown) {
        userScrolledRef.current = true
      }
    }
    // 正文挂载时可能已经处于滚动状态（自动跟随会把它固定在底部）。
    syncTopFade()
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      el.removeEventListener('scroll', onScroll)
    }
  }, [expanded])

  useEffect(() => {
    const element = summaryRef.current
    // A newly mounted history summary already starts at zero. Writing
    // scrollLeft even once forces layout of its otherwise skipped subtree.
    if (element === null || (!running && !summaryWasRunning.current)) return
    element.scrollLeft = running ? element.scrollWidth - element.clientWidth : 0
    summaryWasRunning.current = running
  }, [running, summary])

  // kernel 只在展开的折叠块内部渲染其 body Seat，因此该贡献也恰好挂载在
  // 那里。关闭时接管方在下方绘制自己的平滑文本（折叠轨道会被完全裁剪），
  // 从而保持高度滑动，并让该特性保持未挂载——因而未翻译——直到读者展开
  // 该块，这与 kernel 自己的 ReasoningRow 行为一致。
  /**
   * 由哪个正文绘制推理内容。
   *
   * Host 自己的正文在每次揭示 commit 时都会重新渲染整段推理文本。对于长
   * 推理块，那是数万个字符每帧都被浏览器重新整形：在真实应用中测得，1.7 万
   * 字符时每次 commit 8.4ms，2.7 万字符时 45.8ms，仅 commit 循环就占满主
   * 线程，帧时间落在 65-120ms（8-15fps）。
   *
   * 插件自己的正文保留已测量、已冻结的前缀，只追加刚到达的字符，因此一次
   * commit 只触及尾部（实测 0.29ms）。所以块在流式期间使用的正是它。
   *
   * 块稳定后由 Host 的正文接管：阅读已完成的推理正是 Host 自身渲染与其
   * 翻译该发挥作用的地方，而这只付出一次渲染，而不是每帧一次。
   */
  const bodyRendererRef = useRef<'smooth' | 'host' | null>(null)
  const bodyRenderer = bodyRendererRef.current ?? (bodyRendererRef.current = readBodyRenderer())
  const liveOwnBody = running && expanded
  const hostedBody = useMemo(() => {
    if (!expanded || renderBody === undefined) return undefined
    if (liveOwnBody && bodyRenderer === 'smooth') return undefined
    return renderBody(shown, running)
  }, [expanded, renderBody, shown, running, liveOwnBody, bodyRenderer])
  reportHotPath(liveOwnBody && bodyRenderer === 'smooth' ? 'think.body.own' : 'think.body.host', 0)

  /**
   * 该块的渲染+提交开销。
   *
   * 当 Host 拥有推理正文时，每次揭示 commit 都会把平滑后的文本整段交给它。
   * 从本次渲染开始到其后的 layout effect 之间的时间覆盖整个子树——包括
   * Host 的渲染器——因此这个数字能说明帧是丢在 React 上还是丢在浏览器上。
   */
  const renderStartedAtRef = useRef(0)
  renderStartedAtRef.current = performance.now()
  useLayoutEffect(() => {
    reportHotPath('think.renderCommit', performance.now() - renderStartedAtRef.current)
  })

  // 保留 FollowHost 的 layout 包装层，而不挂载第二个滚动所有者。
  return (
    <div className={css.follow} ref={commitAnchorRef}>
      <div className={css.think} data-variant="think" data-state={running ? 'running' : 'ok'}>
        {running && <span className={css.visuallyHidden}>{t('row.running')}</span>}
        <AnimatedDisclosure
          rowClassName={css.thinkRow}
          leadingClassName={css.thinkLeading}
          titleClassName={css.thinkTitle}
          chevronClassName={css.thinkChevron}
          icon={<IconThink size={14} />}
          // `message.think` 不在该 prop 所用的 `conversation` key 联合类型中：
          // 没有任何 Harness 版本在那里拥有它。0.1.5+ 上它位于 `chat` 命名
          // 空间，而在更早的构建中只有本插件自己的回退字典里有它。index.ts
          // 中安装的分层查找在两种情况下都能解析，因此这里的 cast 是拓宽 key
          // 域，而不是跳过查找。没有硬编码标签，也不嗅探 `<html lang>`：解析
          // 不到的 key 会直接显示为 key，这会被 locale 路由测试捕获。
          title={(t as unknown as (key: string) => string)('message.think')}
          open={expanded}
          onToggle={() => {
            setAutoClosed(false)
            setExpanded(value => !value)
          }}
          // 流结束时的自动关闭在 0.1.x 上瞬间完成（没有 grid-track 动画）：
          // 单行的 follower 通过合成器吸收高度阶跃，因此再给轨道做动画会让
          // 折叠被双重动画。在 0.2.x 上折叠恰好落在所有权交接处，已没有东西
          // 能吸收它，因此轨道本身平滑滑动，底边逐渐后退而不是瞬移。流式
          // 期间的手动切换保持滑动。
          bodyTransition={!autoClosed || !snapAutoCollapse}
          collapsedContent={(
            <>
              <span className={css.thinkSeparator} aria-hidden />
              <span ref={summaryRef} className={css.thinkSummary} data-follow-end={running || undefined}>{summary}</span>
            </>
          )}
        >
          <div
            ref={fadeRootRef}
            className={css.thinkBody}
            data-unbounded={thinkFold.height === 'full' || undefined}
          >
            {/*
              * 仅在收起动画期间用纯文本维持轨道高度。动画结束后由
              * AnimatedDisclosure 卸载整个正文，展开时从会话数据恢复。
             */
             !expanded ? (
              <>{shown}</>
            ) : hostedBody !== undefined ? (
              hostedBody
            ) : visibleTranslation ? (
              <>
                <div className={css.thinkTranslation}>{visibleTranslation}</div>
                <details className={css.thinkOriginal}>
                  <summary className={css.thinkOriginalSummary}>
                    {(t as unknown as (key: string) => string)('message.original')}
                  </summary>
                  <div className={css.thinkOriginalBody}><ThinkBodyText shown={shown} /></div>
                </details>
              </>
            ) : (
              <ThinkBodyText shown={shown} />
            )}
          </div>
        </AnimatedDisclosure>
      </div>
    </div>
  )
})

/**
 * 打字机覆盖层的 assistant 节点渲染器。流式期间观察到的文本由平滑器按
 * 跟踪到达速度的节奏通过 Harness Markdown 渲染器揭示。推理块保留内置
 * Think 折叠块，只接收平滑后的文本数据流；外层节点在流式期间与最终文本
 * 排空期间都拥有 conversation-port 跟随。保持单一所有者可避免生命周期
 * 交接，否则会重新开启并随后退役第二条跑道。帧率下降时 FPS guard 会推迟
 * 屏幕外的揭示。已稳定的文本使用完整的 Markdown 管线渲染。
 */
export const TypewriterAssistantNodeView = memo(function TypewriterAssistantNodeView({
  mode: _mode = DEFAULT_STREAM_CONFIG.mode,
  preset = DEFAULT_STREAM_CONFIG.preset,
  revealCharsPerSec: _revealCharsPerSec = DEFAULT_STREAM_CONFIG.revealCharsPerSec,
  scrollSpeedPxPerSec: _scrollSpeedPxPerSec = DEFAULT_STREAM_CONFIG.scrollSpeedPxPerSec,
  maxScrollSpeedPxPerSec: _maxScrollSpeedPxPerSec = DEFAULT_STREAM_CONFIG.maxScrollSpeedPxPerSec,
  thinkFold = DEFAULT_THINK_FOLD,
  turnFold = DEFAULT_TURN_FOLD,
  logarithmicFade = DEFAULT_STREAM_SETTINGS.logarithmicFade,
  controlScroll = true,
  motionPreference = DEFAULT_STREAM_SETTINGS.motionPreference,
  node,
  groupPart,
  useTurnData,
  openFile,
  loadImage,
  fileMentions,
  turnProcess,
  renderReasoningBody,
  t,
}: AssistantProps & {
  /**
   * dsh 0.2.x 对单个 assistant step 的行拆分：flow 会把该节点挂载两次——
   * 一次带 `groupPart: 'reasoning'`（仅推理块），一次带
   * `groupPart: 'response'`（其余内容）。0.1.x 上不存在该字段，那时该
   * step 渲染为单行；固定的类型早于该字段，因此在此声明，并在编译时擦除。
   */
  groupPart?: 'reasoning' | 'response' | undefined
  /**
   * Kernel 推理正文插槽，仅当 `conversation.chat.reasoning.body` 处的
   * kernel 默认实现被替换时由接管方提供（见 `index.ts`）。在较旧的 kernel
   * 上、在声明无子节点的 shadow 回退上，以及默认实现仍拥有该插槽时都不
   * 存在；此时渲染器保留对推理正文的完全所有权。
   */
  renderReasoningBody?: ReasoningBodySeat | undefined
  mode?: StreamMode
  preset?: StreamSmoothingPreset
  revealCharsPerSec?: number
  scrollSpeedPxPerSec?: number
  maxScrollSpeedPxPerSec?: number
  thinkFold?: ThinkFoldPolicy
  /** 插件是否覆盖 kernel 的 Turn-process 折叠。 */
  turnFold?: FoldOverride
  logarithmicFade?: boolean
  controlScroll?: boolean
  motionPreference?: StreamMotionPreference
}) {
  const data = node.data
  const streaming = data.status === 'running'
  // 该节点视图实际渲染的频率。长对话中每个 assistant 轮次保留一个，因此
  // 如果这个计数随揭示 commit 增长而不是保持在少数几次，就说明 memo 没有
  // 生效——而每一次都是帧内的 React 工作。
  reportHotPath('node.render', 0)
  // dsh 0.2.x 通过 `groupPart` 拆分把 assistant step 挂载两次：`reasoning`
  // 行承载推理块，`response` 行承载其余内容。这里对齐内置 AssistantMarkdown
  // 的过滤，使接管方不会在两行里都渲染每个块（否则在 0.2.x 上会让每个推理
  // 段落都在 transcript 中重复一次）。
  //
  // 经过 MEMO 化：过滤后的数组之前每次渲染都是新对象，导致它下游的一切——
  // 播报文本、live region、块循环——都会在每个 assistant 节点上、每次揭示
  // commit 时重建。
  const blocks = useMemo(
    () => data.blocks.filter(block => belongsToFlowPart(block, groupPart)),
    [data.blocks, groupPart],
  )
  // dsh 0.2.x 会在同一个 conversation scrollport 上挂载该视图两次——上方
  // 的 reasoning 行与下方的 response 行。把 port 交给承载流式尾部的任意一行
  // 仍会让 think 阶段跳动：推理流式期间，reasoning 行的 host 从 transcript
  // 中部的锚点（其下方渲染了空的 response 行和 turn status）拥有 port，而随着
  // 滑动驶向其 bottom-row 调参并未描述的位置，视口会向上跳。response 行是
  // 整个轮次的几何底行，因此从第一个流式块起就拥有它，可复现滑动原本针对的
  // 0.1.x 单行配置：think 的增长发生在锚点上方，文本揭示在锚点内部增长，
  // 所有权在轮次中途永不翻转。reasoning 行从不触碰 port——它的 think 盒自行
  // 控制揭示节奏，并在内部自动滚动。0.1.x 挂载单行（groupPart 为
  // undefined），保持原有行为。
  const rowOwnsPort = groupPart !== 'reasoning'
  const reduced = useMotionReduced(motionPreference)
  // Host 针对该节点内联推理的完成折叠决策：只有 answer step 会折叠，只在
  // 紧凑 transcript 模式下折叠，且只在轮次关闭后折叠（foldable 即意味着
  // 如此）。这里对齐内置 assistant 渲染器，使接管方保持官方行为。
  // kernel 会无条件展开运行中 Turn 的 process，并在 Turn 关闭前忽略
  // `setOpen`，因此在流式期间应用覆盖只会消耗每个 Turn 仅一次的机会而什么都
  // 省不下。等待 Turn 自身关闭：中间的 step 稳定并不等于 Turn 已关闭。
  const turnClosed = (node.location.kind === 'turn' || node.location.kind === 'step')
    && node.location.turn.status === 'closed'
  // 每个 Turn、每个已挂载的 answer 行只覆盖一次：在该已关闭 Turn 首次可
  // 折叠时保存答案，此后只要该行保持挂载，之后的手动折叠就绝不会被收回。
  const syncedTurnRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (turnFold === 'follow' || !turnClosed) return
    // 拆分式 kernel 会把同一个 answer step 渲染成 reasoning 行和 response
    // 行，二者 `data.step` 相同；只由 response 行代表它应答，否则第二个会
    // 在手动折叠之上重新应用。
    if (groupPart === 'reasoning') return
    if (turnProcess === undefined || !turnProcess.foldable) return
    // 同一个 Turn 的兄弟行（历史页面添加的更早 step）同样不应应答。
    if (data.step !== (turnProcess.spec.answerStep ?? 0)) return
    if (syncedTurnRef.current === data.turn) return
    syncedTurnRef.current = data.turn
    // 即使 `open` 已经一致也要保存：未存储的展开只是 kernel 的临时默认值，
    // 下一次输入可能会把它折回去。
    turnProcess.setOpen(turnFold === 'expanded')
  }, [turnFold, turnClosed, groupPart, turnProcess, data.turn, data.step])
  const reasoningHidden = turnProcess !== undefined
    && turnProcess.foldable
    && turnProcess.spec.answerStep === data.step
    && turnProcess.spec.inlineReasoning
    && !turnProcess.open
  const revealProcess = useCallback(() => { turnProcess?.setOpen(true) }, [turnProcess])
  const { ref: guardRef, shouldHoldBack } = useFpsGuard(streaming)
  const rootSpeedRef = useRef(35)
  const rootRevealedCharsRef = useRef(0)
  const rootRevealScaleRef = useRef(1)
  const previousStreamingRef = useRef(streaming)
  // Keep the live renderer through completion so the last reveal can drain.
  const hasStreamed = useRef(streaming)
  const historyOnly = !streaming && !hasStreamed.current
  const [textRevealActive, setTextRevealActive] = useState(false)
  const completionCandidate = !streaming
    && previousStreamingRef.current
    && blocks.some(block => block.kind === 'text' && block.text.trim() !== '')
  useLayoutEffect(() => {
    if (streaming) hasStreamed.current = true
    previousStreamingRef.current = streaming
  }, [streaming])
  const updateTextRevealActivity = useCallback((active: boolean): void => {
    setTextRevealActive(previous => previous === active ? previous : active)
  }, [])
  const reasoningTailIndex = streaming && blocks[blocks.length - 1]?.kind === 'reasoning'
    ? blocks.length - 1
    : -1
  const reasoningOwnsSpeed = reasoningTailIndex !== -1
  const rootPredictiveRef = useRef(false)
  const previousReasoningTailRef = useRef(-1)
  if (reasoningTailIndex !== previousReasoningTailRef.current) {
    // think 的增长已由其自身的文本揭示控制节奏。在这里再开额外的投机跑道，
    // 只会让那条跑道以固定 turn status 上方的空白间隙形式暴露出来，尤其在
    // 推理快速成批到达时。follower 仍会在已测量的间隙内平滑真实的高度增长，
    // 并在同一帧内追上任何不安全的剩余量。
    rootPredictiveRef.current = false
    if (!reasoningOwnsSpeed) rootSpeedRef.current = 35
    previousReasoningTailRef.current = reasoningTailIndex
  }
  const updateTextPrediction = useMemo(
    () => (predictive: boolean): void => { rootPredictiveRef.current = predictive },
    [],
  )
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  const tail = useTurnData('turn-tail')
  const owner = useMemo<TurnTailOwnerProps | undefined>(() => {
    if (turn?.status !== 'closed' || data.finalNode === undefined) return undefined
    if (tail?.closing?.finalNode.seq !== data.finalNode.seq) return undefined
    return { turn, seq: data.finalNode.seq, openFile }
  }, [data.finalNode, openFile, tail, turn])
  const isLatest = !streaming
    && data.finalNode !== undefined
    && tail?.closing?.finalNode.seq === data.finalNode.seq
  const eager = streaming || isLatest
  const mentions = useMemo(
    () => owner === undefined ? undefined : fileMentions(owner),
    [fileMentions, owner],
  )
  const markdownLabels = useMemo(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
    footnotes: t('markdown.footnotes'),
  }), [t])
  const imageLoader: ImageLoader = loadImage ?? (async () => {
    throw new Error(t('image.serviceUnavailable'))
  })
  const followActive = !reduced && (streaming || completionCandidate || textRevealActive)
  const bodyRef = useStreamGrowth(followActive, !reduced && !controlScroll)
  const hasVisible = streaming
    || data.status === 'interrupted'
    || blocks.some(block => block.kind !== 'tool-call')
  if (!hasVisible) return null
  // live region 会在回复到达时进行播报，因此需要该节点的全部文本。构建它
  // 的复杂度是 O(回复长度)——而它之前在每个 assistant 节点上、每次揭示
  // commit 时都会构建，在长对话中意味着每帧重建整个 transcript 的文本。
  const announcementText = useMemo(
    () => historyOnly ? '' : blocks
      .filter(block => block.kind === 'text')
      .map(block => block.text)
      .join('\n'),
    [blocks, historyOnly],
  )
  // 0.2.x 的 reasoning 行看到的 blocks 数组已过滤为仅含推理，因此当同一
  // step 中稍后有 tool-call 或 text 块运行时 `index === last` 仍为真——折叠块
  // 于是要等整个 step 稳定后才瞬间关闭，而那次迟来的全高折叠会让页面跳动。
  // 尾部性必须依据原始的 step blocks 判断：任何类型的后续块都会及时关闭
  // think 盒，正如 0.1.x 单行 layout 在构造上所做的那样。
  const stepTailIsReasoning = data.blocks[data.blocks.length - 1]?.kind === 'reasoning'

  const rendered: ReactNode[] = []
  const last = blocks.length - 1
  let lastFollow = -1
  let lastText = -1
  for (let index = 0; index < blocks.length; index += 1) {
    const kind = blocks[index]?.kind
    if (kind === 'text' || kind === 'reasoning') lastFollow = index
    if (kind === 'text') lastText = index
  }
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]
    if (block === undefined) continue
    switch (block.kind) {
      case 'text':
        if (!streaming && block.text.trim() === '') break
        if (historyOnly) {
          rendered.push(
            <div key={index} className={css.follow} data-follow-text="">
              <MarkdownText text={block.text} streaming={false} labels={markdownLabels} fileMentions={mentions} />
            </div>,
          )
          break
        }
        rendered.push(
          <AnimatedMarkdownText
            key={index}
            text={block.text}
            labels={markdownLabels}
            fileMentions={mentions}
            streaming={streaming}
            logarithmicFade={logarithmicFade && data.status !== 'interrupted'}
            motionReduced={reduced}
            followSpeedCpsRef={index === lastFollow ? rootSpeedRef : undefined}
            followRevealedCharsRef={index === lastFollow ? rootRevealedCharsRef : undefined}
            followRevealScaleRef={index === lastFollow ? rootRevealScaleRef : undefined}
            onPredictiveChange={index === lastFollow ? updateTextPrediction : undefined}
            onRevealActivityChange={index === lastText ? updateTextRevealActivity : undefined}
            preset={preset}
            shouldHoldBack={shouldHoldBack}
          />,
        )
        break
      case 'reasoning':
        rendered.push(
          <FoldableReasoning key={index} hidden={reasoningHidden} reveal={revealProcess}>
            <AnimatedReasoning
              text={block.text}
              running={streaming && index === last && (groupPart !== 'reasoning' || stepTailIsReasoning)}
              preset={preset}
              thinkFold={thinkFold}
              logarithmicFade={logarithmicFade && data.status !== 'interrupted'}
              motionReduced={reduced}
              shouldHoldBack={shouldHoldBack}
              followSpeedCpsRef={reasoningOwnsSpeed && index === last ? rootSpeedRef : undefined}
              followRevealScaleRef={reasoningOwnsSpeed && index === last ? rootRevealScaleRef : undefined}
              snapAutoCollapse={groupPart === undefined}
              eager={eager}
              renderBody={renderReasoningBody}
              t={t}
            />
          </FoldableReasoning>,
        )
        break
      case 'image': {
        const start = index
        const group = [block]
        while (index + 1 < blocks.length) {
          const next = blocks[index + 1]
          if (next === undefined || next.kind !== 'image') break
          group.push(next)
          index += 1
        }
        rendered.push(
          <ImageGallery key={start} images={group} load={imageLoader} align="start" labels={imageLabels(t)} />,
        )
        break
      }
      case 'tool-call':
        break
      case 'other':
        rendered.push(
          <JsonBlock
            key={index}
            label={t('message.unknownBlock')}
            payload={block.block}
            truncatedLabel={total => t('json.truncated', { total })}
          />,
        )
        break
    }
  }

  return (
    <div ref={streaming ? guardRef : undefined} className={css.root} data-streaming={streaming || undefined}>
      {!historyOnly && <StreamAnnouncement text={announcementText} active={streaming && !reduced} />}
      <FollowHost
        // 状态可能在最终文本分支排空之前就关闭。跨过该边界保留同一个所有
        // 者；candidate 会桥接子组件报告其实时揭示状态之前的那一次
        // layout commit。
        active={followActive}
        speedCpsRef={rootSpeedRef}
        revealedCharsRef={rootRevealedCharsRef}
        revealScaleRef={rootRevealScaleRef}
        predictiveRef={rootPredictiveRef}
        controlScroll={controlScroll && rowOwnsPort}
      >
        <div ref={bodyRef} className={css.body}>
          {rendered}
          {data.status === 'interrupted' && <span className={css.stopped}>{t('message.stopped')}</span>}
        </div>
      </FollowHost>
    </div>
  )
})
