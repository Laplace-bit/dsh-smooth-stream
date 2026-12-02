import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { JsonBlock, MarkdownText, ImageGallery } from './primitives-compat.tsx'
import type { MessageImageLabels, MessageImageLoader } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ChatFileMentions, ChatNodeViewProps, TurnTailOwnerProps,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import { belongsToFlowPart } from './flowPart.ts'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { IconThink } from './harnessIcons.ts'
import type { SmoothStreamChatKey } from './locales.ts'
import type { TurnProcessOwnerFace } from './turn-process-face.d.ts'
import { notifyFollowCommit } from './teleprompterGlide.ts'
import { useSmoothStreamContent, type StreamSmoothingPreset } from './useSmoothStreamContent.ts'
import { useFpsGuard } from './useFpsGuard.ts'
import { useLogarithmicFade } from './useLogarithmicFade.ts'
import { useDecoupledMarkdown } from './useDecoupledMarkdown.ts'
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

type AssistantProps = Omit<ChatNodeViewProps<'assistant-step'>, 't' | 'turnProcess'> & {
  /**
   * 0.2.x composes the seat's translator from the `conversation` namespace;
   * the renderer layers `chat` and its own dictionary behind it for the keys
   * the Harness stopped publishing.
   */
  t: TranslateNS<'conversation'> & ((key: SmoothStreamChatKey, params?: Record<string, unknown>) => string)
  /**
   * Turn-process fold seat. 0.2.x types `spec` with the full projection while
   * this renderer reads only the answer anchor and the reasoning flag, so the
   * narrow face is declared once here for both kernels.
   */
  turnProcess?: TurnProcessOwnerFace | undefined
  /**
   * Closing-turn file-mention resolver. 0.1.x declared it on the seat props;
   * 0.2.x declares it through `ChatFileMentions` instead.
   */
  fileMentions?: ((owner: TurnTailOwnerProps) => ReturnType<ChatFileMentions['forClosing']> | undefined) | undefined
  /**
   * Current Session identity, delivered by the session-scoped Chat seat on
   * 0.2.x. The fold override is recorded per Session and Turn; older seats
   * omit it and keep the per-mounted-row fallback.
   */
  sessionId?: string | undefined
}
type MarkdownProps = Pick<ComponentProps<typeof MarkdownText>, 'labels' | 'fileMentions' | 'text'>

/** One Session/Turn pair's recorded fold decision. */
interface TurnFoldRecord {
  /**
   * The fold changed while this row stayed mounted, so the reader (or the
   * kernel's own next-input timing) overrode the configured choice. A later
   * remount must not take that decision back.
   */
  userHandled: boolean
}

/**
 * Fold decisions recorded per Session and Turn.
 *
 * The fold seat exposes only the final `open` value, so a renderer cannot
 * tell a saved choice from the kernel's temporary default, and the kernel's
 * transient open state can be rebuilt when a scroll pages in history. The
 * record therefore does not mean "applied once, forever": a row that remounts
 * corrects the Turn again unless the reader changed it by hand. Without a
 * Session identity (0.1.x seats) the renderer keeps its per-mounted-row ref.
 */
const APPLIED_SESSIONS_LIMIT = 256
const appliedTurnOverrides = new Map<string, Map<number, TurnFoldRecord>>()

/**
 * Session whose rendered Turn currently owns the DOM; the client entry's
 * observer cannot see Session identity any other way. The GUI renders one
 * Session at a time, so the most recently rendered row is accurate there;
 * side-by-side Sessions would need a Session-scoped DOM boundary instead.
 */
let currentSessionId: string | undefined

/**
 * Step groups the renderer wants open, keyed by Session and Turn. The
 * assistant row that closes a Turn may already be unmounted when the kernel
 * folds the group, so the client entry reads this intent from the DOM
 * instead of relying on that row's effect. Session scoping keeps turn
 * numbers from leaking across conversations.
 */
const wantGroupExpanded = new Map<string, Set<number>>()

/** True while a correction clicks a group header itself. */
let programmaticFoldClick = false

/** View of the wanted-expansion intent for the client entry's DOM observer. */
export const groupExpansion = {
  /** @param turn - Turn number within the current Session. */
  wants(turn: number): boolean {
    return currentSessionId !== undefined && wantGroupExpanded.get(currentSessionId)?.has(turn) === true
  },
  /**
   * Record that this Session's Turn should keep its step group open.
   * @param sessionId - identity of the Session rendering the Turn.
   * @param turn - Turn number within that Session.
   */
  want(sessionId: string, turn: number): void {
    currentSessionId = sessionId
    let turns = wantGroupExpanded.get(sessionId)
    if (turns === undefined) {
      turns = new Set()
      wantGroupExpanded.set(sessionId, turns)
      while (wantGroupExpanded.size > APPLIED_SESSIONS_LIMIT) {
        const oldest = wantGroupExpanded.keys().next().value
        if (oldest === undefined) break
        wantGroupExpanded.delete(oldest)
      }
    }
    turns.add(turn)
  },
  /**
   * Withdraw the intent, e.g. after a reader fold or a policy change.
   * @param sessionId - identity of the Session, when known.
   * @param turn - Turn number within that Session.
   */
  withdraw(sessionId: string | undefined, turn: number): void {
    if (sessionId === undefined) return
    wantGroupExpanded.get(sessionId)?.delete(turn)
  },
  /** Drop every recorded intent, e.g. when the takeover is disabled. */
  clear(): void { wantGroupExpanded.clear() },
  /**
   * Open one header without recording a reader choice or stealing focus.
   *
   * The kernel's header handler calls `focus()` on the button, and focus
   * scrolls its target into view. A correction therefore has to restore the
   * reading position around the click: with the full-height preference the
   * step group can be thousands of pixels tall, so a reader parked at the
   * answer was snapped back to the Turn's process header. Handing focus back
   * below cannot undo that, because it runs after the scroller already moved.
   * @param header - Group header whose disclosure should open.
   */
  click(header: HTMLButtonElement): void {
    const previous = document.activeElement
    const port = header.closest<HTMLElement>('[data-conversation-scroll]')
    const savedTop = port?.scrollTop
    programmaticFoldClick = true
    try { header.click() } finally { programmaticFoldClick = false }
    if (port !== null && savedTop !== undefined) port.scrollTop = savedTop
    // The kernel's header handler focuses the button; give focus back to
    // wherever the reader had it (typically the composer).
    if (previous instanceof HTMLElement && previous !== header && previous.isConnected) {
      previous.focus({ preventScroll: true })
    }
  },
}

/**
 * Read or create the record for one Session/Turn pair.
 * @param sessionId - identity of the Session rendering the Turn.
 * @param turn - Turn number within that Session.
 * @returns The mutable record for that pair.
 */
function turnFoldRecord(sessionId: string, turn: number): TurnFoldRecord {
  let perTurn = appliedTurnOverrides.get(sessionId)
  if (perTurn === undefined) {
    perTurn = new Map()
    appliedTurnOverrides.set(sessionId, perTurn)
    while (appliedTurnOverrides.size > APPLIED_SESSIONS_LIMIT) {
      const oldest = appliedTurnOverrides.keys().next().value
      if (oldest === undefined) break
      appliedTurnOverrides.delete(oldest)
    }
  }
  let record = perTurn.get(turn)
  if (record === undefined) {
    record = { userHandled: false }
    perTurn.set(turn, record)
  }
  return record
}

/**
 * Kernel seat for one expanded reasoning body. The takeover never names the
 * registry key itself: `index.ts` dispatches the kernel's
 * `conversation.chat.reasoning.body` child slot and hands the result here.
 * @param text - the reasoning text to render, already smoothed.
 * @param running - whether this block is still the streaming tail.
 * @returns the kernel's own body contribution.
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
 * Resolve whether the reveal engine should stay off for this view. The OS
 * preference wins only in `auto` mode: `force-smooth` keeps the engine on
 * machines where a system-wide reduce-motion switch (or a forced browser
 * flag) would otherwise silently bypass smoothing, and `force-reduced`
 * disables it even when the OS asks for motion. Credit: three-state design
 * proposed by @Zn-Dk in #21/#22.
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
  /** Whether the resolved reduced-motion gate keeps the reveal engine off. */
  motionReduced: boolean
  followSpeedCpsRef?: { current: number } | undefined
  followRevealedCharsRef?: { current: number } | undefined
  followRevealScaleRef?: { current: number } | undefined
  onPredictiveChange?: ((predictive: boolean) => void) | undefined
  /** Reports whether the final text arm still has visible reveal work. */
  onRevealActivityChange?: ((active: boolean) => void) | undefined
  preset: StreamSmoothingPreset
  shouldHoldBack: () => boolean
}

/** Conservative fallback before the streaming Markdown tail has geometry. */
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


/** Whether buffered source can reach a new visual line before it drains. */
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

/** Pace screen-reader updates independently from visual reveal frames. */
interface StreamAnnouncementState {
  text: string
  revision: number
  present: boolean
}

/** A commit-driven live region isolated from the visible Markdown subtree. */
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
 * Smooth streaming text arm. While the reply runs, the accumulated source is
 * revealed through the smoother at a rate that tracks the model's arrival
 * and rendered by the Harness `MarkdownText`
 * streaming arm (incremental parse, frozen non-tail blocks), so there is no
 * raw-text tail and no text-to-markdown swap: the tree stays markdown
 * throughout. The outer assistant owner follows all text growth, including
 * the final drain, so wraps glide without a completion handoff. Once the
 * queue drains, the settled full parse (KaTeX math, fence highlighting, file
 * mentions) swaps in exactly once.
 */
function AnimatedMarkdownText({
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

  // The stream closed: keep revealing the remaining queue, then swap to the
  // settled parse exactly once. The markdown tree stays mounted until then.
  useEffect(() => {
    if (typing && !streaming && shown.length === text.length) setTyping(false)
  }, [shown, streaming, text, typing])

  // A row can mount before the projection flips its assistant step to
  // `running`, which would freeze `typing` at false forever and leave the
  // reveal engine off for the whole reply. Re-arm on the rising edge so late
  // stream starts are still smoothed. (Adopted from #22 by @Zn-Dk.)
  useEffect(() => {
    if (streaming) setTyping(true)
  }, [streaming])

  if (!streaming && !live && text.trim() === '') return null

  return (
    <div ref={followRootRef} className={css.follow} data-follow-text="">
      <MarkdownText
        // `shown` stays authoritative through the completion drain: the
        // settled parse swaps in only when the queue has actually emptied.
        // Rendering `text` early bypasses the drain and teleports the tail.
        text={live ? markdownShown : text}
        streaming={live}
        labels={labels}
        fileMentions={live ? undefined : fileMentions}
      />
    </div>
  )
}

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
 * Apply searchable hidden state without unmounting a stable subtree 鈥?the
 * Host's completion fold hides the answer-inline reasoning this way, so the
 * takeover renderer must reproduce it to stay inside the contract: the row
 * disappears into the Host's process summary and comes back on find-in-page.
 * (Mirrors the Harness chat kit's `useSearchableHidden`.)
 */
function useSearchableHidden(
  hidden: boolean,
  reveal: () => void,
): RefObject<HTMLDivElement | null> {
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
 * One answer-inline reasoning block wrapped in the Host's fold contract. The
 * Host computes the fold decision (turn closed, compact transcript, this node
 * is the answer) and delivers it through the `turnProcess` owner prop; when
 * folded the block hides into the Host's "thought" summary row instead of
 * staying mounted above the answer.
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

function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
}

function latestLine(text: string): string {
  const visible = text.trimEnd()
  const newline = visible.lastIndexOf('\n')
  return newline === -1 ? visible : visible.slice(newline + 1)
}

/**
 * Built-in Think disclosure with a smoothed `text` feed. Chevron and row
 * click stay on the disclosure chrome, which the plugin's AnimatedDisclosure
 * renders with a height-animated body (the harness primitive would mount and
 * unmount it, which cannot glide). The row opens only while this block is
 * the streaming tail and closes as soon as thinking ends 鈥?a later block,
 * or the assistant node settling 鈥?not when the rest of the reply is
 * still streaming.
 */
function AnimatedReasoning({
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
  /** Per-phase disclosure and expanded height for this reasoning block. */
  thinkFold: ThinkFoldPolicy
  motionReduced: boolean
  logarithmicFade: boolean
  shouldHoldBack: () => boolean
  followSpeedCpsRef?: { current: number } | undefined
  followRevealScaleRef?: { current: number } | undefined
  /** 0.1.x single rows snap the auto-close and let their follower absorb the step; on 0.2.x the collapse lands exactly at the ownership handoff, so it must glide. */
  snapAutoCollapse: boolean
  /** Whether this reasoning block belongs to the active or latest turn (for lazy translation gating). */
  eager?: boolean | undefined
  /**
   * Kernel seat for the expanded reasoning body, present only when a feature
   * other than the kernel's own default replaced
   * `conversation.chat.reasoning.body`. The takeover then renders that
   * contribution instead of its own body, so host-native translations and any
   * later reasoning-body feature keep working; the plugin's own display-layer
   * translation stays out of the way while it does.
   */
  renderBody?: ReasoningBodySeat | undefined
  t: AssistantProps['t']
}) {
  const reduced = motionReduced
  const [expanded, setExpanded] = useState(running && thinkFold.running === 'expanded')
  const [autoClosed, setAutoClosed] = useState(false)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const fadeRootRef = useRef<HTMLDivElement>(null)
  // The custom thinking auto-scroll drives the SAME node as the logarithmic
  // fade, so it reuses that ref object rather than installing a second one
  // (a callback ref would re-attach on every render).
  const thinkBodyRef = fadeRootRef
  const localFadeSpeedRef = useRef(35)
  const fadeSpeedRef = followSpeedCpsRef ?? localFadeSpeedRef
  const userScrolledRef = useRef(false)
  const rafIdRef = useRef(0)
  // Latest "the live stream still owns this scroller" state. Tracked on every
  // render so the queued frame can re-read it: a stop or a collapse landing
  // between scheduling and the frame must not move the viewport.
  const followActiveRef = useRef(false)
  followActiveRef.current = running && expanded
  const commitAnchorRef = useRef<HTMLDivElement>(null)
  // The running鈫抐alse flip is the AUTO-close: it collapses instantly and the
  // follower's settle spring absorbs the height step. A later manual toggle
  // keeps the CSS glide.
  const displayed = useSmoothStreamContent(text, {
    enabled: running && !reduced,
    preset,
    shouldHoldBack,
    speedCpsRef: fadeSpeedRef,
    revealScaleRef: followRevealScaleRef,
    onRevealCommit: () => { notifyFollowCommit(commitAnchorRef.current) },
  })
  const shown = running && !reduced ? displayed : text
  const [translation, setTranslation] = useState<{ key: string; text: string } | null>(null)
  const translationKeyRef = useRef<string>('')
  const inFlightRef = useRef<{ controller: AbortController; key: string } | null>(null)
  // A kernel feature owns the expanded body: draw it and leave translation to
  // it, because two translations in one reasoning row would disagree.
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
    // Storage read errors fall back to defaults.
  }
  const cacheKey = `${lang}|${text}`
  // A settled block can change without a running phase; only show its own translation.
  const visibleTranslation = ownsBody && !running && enabled && translation?.key === cacheKey
    ? translation.text
    : null

  useEffect(() => {
    // A kernel feature owns the body; this plugin keeps no translation state of
    // its own for the block.
    if (!ownsBody) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }
    // 1. Defer translation until the block settles to keep typewriter motion pure
    // and avoid flooding the backend with partial streaming text snapshots.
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

    // 2. Honor sibling plugin's translation timing modes:
    // - 'eager': translates all rows
    // - 'lazy' (default): translates latest/active row eagerly, waits for historical rows to expand
    // - 'expand': waits for any row to expand
    const shouldTranslate = mode === 'eager' || (mode === 'lazy' && eager) || expanded
    if (!shouldTranslate) {
      return
    }

    // Request ownership is independent of disclosure toggling: if already translated
    // or currently fetching the exact text, do not duplicate or abort in flight.
    if (translationKeyRef.current === cacheKey || inFlightRef.current?.key === cacheKey) return

    inFlightRef.current?.controller.abort()
    const controller = new AbortController()
    inFlightRef.current = { controller, key: cacheKey }

    // 3. Only commit the cache key once the request succeeds.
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
        // Fall back gracefully when the endpoint is inactive or unreachable.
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

  const summary = running
    ? latestLine(shown)
    : (visibleTranslation ? firstLine(visibleTranslation) : firstLine(text))
  useLogarithmicFade(fadeRootRef, logarithmicFade && !reduced && expanded, running, fadeSpeedRef)

  // Only the phase and its answer drive disclosure. Depending on the whole
  // policy would re-assert the answer when `height` alone changed, folding a
  // block the reader had just opened.
  const target = foldStateFor(thinkFold, running)
  useLayoutEffect(() => {
    // The policy, not the stream, owns disclosure at a phase flip: running and
    // settled each carry their own answer, so a block can open when its stream
    // starts and survive the flip. A manual toggle in between is never wrestled
    // back, because this effect only runs when the phase or its answer changes.
    setExpanded(target === 'expanded')
    // A policy-driven collapse is the automatic one: 0.1.x snaps it and lets
    // the follower absorb the height step instead of animating the track too.
    setAutoClosed(target === 'collapsed')
    if (running) {
      userScrolledRef.current = false
    }
    // A commit that changes this block's height must hand the follower its
    // correction in the SAME task, before the grown-but-uncompensated frame
    // can reach a paint.
    notifyFollowCommit(commitAnchorRef.current)
  }, [running, target])
  // A height-only change re-measures the block without touching disclosure.
  useLayoutEffect(() => {
    notifyFollowCommit(commitAnchorRef.current)
  }, [thinkFold.height])

  useEffect(() => {
    // Only the live stream owns the reading position. A settled block is
    // something to read from the top, so expanding a finished reasoning card
    // must not scroll it 鈥?that would make its first lines unreachable.
    if (!running || !expanded || userScrolledRef.current) return
    const el = thinkBodyRef.current
    if (el === null) return
    if (rafIdRef.current === 0) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = 0
        // Re-checked at frame time: the stream may have stopped, the block may
        // have collapsed, or the user may have scrolled since scheduling. A
        // queued frame never steals the position back.
        if (!followActiveRef.current || userScrolledRef.current || el === null) return
        const delta = el.scrollHeight - el.scrollTop - el.clientHeight
        if (delta > 2) {
          el.scrollTop = Number.MAX_SAFE_INTEGER
        }
      })
    }
  }, [running, expanded, shown])

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== 0) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = 0
      }
    }
  }, [])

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
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 30
      if (atBottom) {
        userScrolledRef.current = false
      } else if (isPointerDown) {
        userScrolledRef.current = true
      }
    }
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
  }, [])

  useEffect(() => {
    const element = summaryRef.current
    if (element === null) return
    element.scrollLeft = running ? element.scrollWidth - element.clientWidth : 0
  }, [running, summary])

  // The kernel renders its body Seat only inside an open disclosure, so the
  // contribution is mounted exactly there. While closed the takeover draws its
  // own smoothed text underneath (the collapsed track is fully clipped), which
  // keeps the height glide and leaves the feature unmounted — and therefore
  // untranslated — until the reader opens the block, exactly as the kernel's
  // own ReasoningRow leaves it.
  const hostedBody = expanded && renderBody !== undefined ? renderBody(shown, running) : undefined

  // Preserve FollowHost's layout wrapper without mounting a second scroll owner.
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
          // `message.think` is not in the `conversation` key union this prop is
          // typed with: no Harness version owns it there. On 0.1.5+ it lives in
          // the `chat` namespace, and on older builds only this plugin's own
          // fallback dictionary has it. The layered lookup installed in
          // index.ts resolves it either way, so the cast widens the key domain
          // rather than skipping a lookup. No hardcoded label and no
          // `<html lang>` sniffing: a key that resolves nowhere shows the key,
          // which the locale routing test catches.
          title={(t as unknown as (key: string) => string)('message.think')}
          open={expanded}
          onToggle={() => {
            setAutoClosed(false)
            setExpanded(value => !value)
          }}
          // The auto-close at stream end snaps on 0.1.x (no grid-track
          // animation): the single row's follower absorbs the height step
          // through the compositor, so animating the track too would
          // double-animate the collapse. On 0.2.x the collapse lands exactly
          // at the ownership handoff with nothing left to absorb it, so the
          // track itself glides and the floor retreats gradually instead of
          // teleporting. Manual toggles while streaming keep the glide.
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
            {hostedBody !== undefined ? (
              hostedBody
            ) : visibleTranslation ? (
              <>
                <div className={css.thinkTranslation}>{visibleTranslation}</div>
                <details className={css.thinkOriginal}>
                  <summary className={css.thinkOriginalSummary}>
                    {(t as unknown as (key: string) => string)('message.original')}
                  </summary>
                  <div className={css.thinkOriginalBody}>{shown}</div>
                </details>
              </>
            ) : (
              shown
            )}
          </div>
        </AnimatedDisclosure>
      </div>
    </div>
  )
}

/**
 * Assistant node renderer for the typewriter overlay. Text observed while
 * streaming is revealed by the smoother through the Harness Markdown
 * renderer at a rate that tracks arrival. Reasoning blocks keep the
 * built-in Think disclosure and only receive a smoothed text feed; the
 * outer node owns conversation-port follow through both streaming and the
 * final text drain. Keeping one owner avoids a lifecycle handoff that would
 * reopen and later retire a second runway. The FPS guard holds offscreen
 * reveals when the frame rate is degraded. Settled text renders with the full
 * Markdown pipeline.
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
  sessionId,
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
   * dsh 0.2.x row split for one assistant step: the flow mounts the node
   * twice — once with `groupPart: 'reasoning'` (reasoning blocks only) and
   * once with `groupPart: 'response'` (everything else). Absent on 0.1.x,
   * where the step renders as a single row; the pinned type predates the
   * field, so it is declared here and erased at compile time.
   */
  groupPart?: 'reasoning' | 'response' | undefined
  /**
   * Kernel reasoning-body seat, supplied by the takeover only when the
   * kernel's own default was replaced at `conversation.chat.reasoning.body`
   * (see `index.ts`). Absent on older kernels, on the shadow fallback that
   * declares no children, and whenever the default still owns the slot; the
   * renderer then keeps full ownership of the reasoning body.
   */
  renderReasoningBody?: ReasoningBodySeat | undefined
  mode?: StreamMode
  preset?: StreamSmoothingPreset
  revealCharsPerSec?: number
  scrollSpeedPxPerSec?: number
  maxScrollSpeedPxPerSec?: number
  thinkFold?: ThinkFoldPolicy
  /** Whether the plugin overrides the kernel's Turn-process fold. */
  turnFold?: FoldOverride
  logarithmicFade?: boolean
  controlScroll?: boolean
  motionPreference?: StreamMotionPreference
}) {
  const data = node.data
  const streaming = data.status === 'running'
  // dsh 0.2.x mounts the assistant step twice with a `groupPart` split: the
  // `reasoning` row carries the reasoning blocks and the `response` row the
  // rest. Mirrors the built-in AssistantMarkdown filter so the takeover does
  // not render every block in both rows (which duplicated each reasoning
  // paragraph in the transcript on 0.2.x).
  const blocks = data.blocks.filter(block => belongsToFlowPart(block, groupPart))
  // dsh 0.2.x mounts this view twice on the same conversation scrollport —
  // the reasoning row above and the response row below. Handing the port to
  // whichever row carries the streaming tail still left the think phase
  // jumpy: while reasoning streamed, the reasoning-row host owned the port
  // from a mid-transcript anchor (the empty response row and the turn status
  // render below it), and the viewport hopped upward as the glide steered
  // toward positions its bottom-row tuning does not describe. The response
  // row is the geometric bottom row for the whole turn, so owning it from
  // the first streamed block reproduces the 0.1.x single-row configuration
  // the glide was tuned for: think growth happens above the anchor, the
  // text reveal grows inside it, and ownership never flips mid-turn. The
  // reasoning row never touches the port — its think box paces its own
  // reveal and auto-scrolls internally. 0.1.x mounts a single row
  // (groupPart undefined) and keeps the previous behavior.
  const rowOwnsPort = groupPart !== 'reasoning'
  const reduced = useMotionReduced(motionPreference)
  // The Host's completion-fold decision for THIS node's inline reasoning:
  // only the answer step folds, only in compact-transcript mode, and only
  // once the turn has closed (foldable implies it). Mirrors the built-in
  // assistant renderer so the takeover keeps the official behavior.
  // The kernel opens a live Turn's process unconditionally and ignores
  // `setOpen` until the Turn closes, so applying the override while streaming
  // would burn the once-per-Turn chance without saving anything. Wait for the
  // Turn itself to close: an intermediate step settling is not a closed Turn.
  const turnClosed = (node.location.kind === 'turn' || node.location.kind === 'step')
    && node.location.turn.status === 'closed'
  // One override per Turn and Session, re-corrected on every mount: the kernel
  // keeps the fold only as transient view state, so a row that remounts after
  // a scroll may find the Turn folded again and must restore the configured
  // choice. A fold the reader changes while the row stays mounted is left
  // alone, and recorded so a later remount does not take it back. Seats
  // without a Session identity fall back to the per-mounted-row rule.
  const correctedTurnRef = useRef<number | null>(null)
  // A click inside this Turn's process group is the reader's own fold choice.
  // The kernel keeps that as local group state and never writes it back to the
  // fold store, so the record is the only way to stop re-correcting it.
  useEffect(() => {
    if (sessionId === undefined) return
    const markHandled = (event: MouseEvent): void => {
      // The correction's own clicks are not reader choices.
      if (programmaticFoldClick) return
      const target = event.target
      if (!(target instanceof Element)) return
      const group = target.closest('[data-chat-turn]')
      if (group === null || Number(group.getAttribute('data-chat-turn')) !== data.turn) return
      // Only a process/Turn disclosure toggle is a fold choice; copying code
      // or following a link inside the body must not lock the Turn.
      const toggle = target.closest('button[aria-expanded]')
      if (toggle === null || toggle.closest('[data-step-process-body]') !== null) return
      turnFoldRecord(sessionId, data.turn).userHandled = true
      groupExpansion.withdraw(sessionId, data.turn)
    }
    // Find-in-page and focus protection reveal a hidden process row; that is
    // reader intent too, and must survive the collapse correction.
    const markReveal = (event: Event): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(`[data-chat-turn="${data.turn}"]`) === null) return
      turnFoldRecord(sessionId, data.turn).userHandled = true
      groupExpansion.withdraw(sessionId, data.turn)
    }
    document.addEventListener('click', markHandled, true)
    document.addEventListener('beforematch', markReveal, true)
    return () => {
      document.removeEventListener('click', markHandled, true)
      document.removeEventListener('beforematch', markReveal, true)
    }
  }, [sessionId, data.turn])
  useLayoutEffect(() => {
    if (turnFold === 'follow' || !turnClosed) return
    // A split kernel renders one answer step as a reasoning row and a response
    // row with the same `data.step`; only the response row answers for it, or
    // the second one would re-apply over a manual fold.
    if (groupPart === 'reasoning') return
    if (turnProcess === undefined || !turnProcess.foldable) return
    // A sibling row of the same Turn (an earlier step added by a historical
    // page) must not answer either.
    if (data.step !== (turnProcess.spec.answerStep ?? 0)) return
    const wantOpen = turnFold === 'expanded'
    if (sessionId === undefined) {
      // 0.1.x seats have no Session identity: one write per mounted row.
      if (correctedTurnRef.current === data.turn) return
      correctedTurnRef.current = data.turn
      turnProcess.setOpen(wantOpen)
      return
    }
    // The kernel keeps the fold only as transient view state: scrolling,
    // paging history in, or its own next-input timing can drop it without
    // any reader action. Correct every time until the reader clicks this Turn.
    const record = turnFoldRecord(sessionId, data.turn)
    if (record.userHandled) {
      groupExpansion.withdraw(sessionId, data.turn)
      return
    }
    if (wantOpen) groupExpansion.want(sessionId, data.turn)
    else groupExpansion.withdraw(sessionId, data.turn)
    if (turnProcess.open !== wantOpen) turnProcess.setOpen(wantOpen)
    // The kernel also folds this Turn's step group into its header when the
    // Turn closes; that disclosure is local group state with no owner prop.
    // To honour a configured expansion the renderer opens it with a
    // programmatic click, which the listener above ignores (not trusted).
    if (wantOpen && currentSessionId === sessionId) {
      for (const group of document.querySelectorAll(`[data-chat-turn="${data.turn}"]`)) {
        const body = group.querySelector('[data-step-process-body]')
        const header = body?.parentElement?.querySelector('button[aria-expanded]')
        if (header instanceof HTMLButtonElement && header.getAttribute('aria-expanded') === 'false') {
          groupExpansion.click(header)
        }
      }
    }
  }, [turnFold, turnClosed, groupPart, turnProcess, data.turn, data.step, sessionId])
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
  const [textRevealActive, setTextRevealActive] = useState(false)
  const completionCandidate = !streaming
    && previousStreamingRef.current
    && blocks.some(block => block.kind === 'text' && block.text.trim() !== '')
  useLayoutEffect(() => {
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
    // Think growth is already paced by its own text reveal. Opening additional
    // speculative runway here exposes that runway as an empty gap above the
    // fixed turn status, especially when reasoning arrives in fast bursts.
    // The follower still smooths real height growth within the measured gap
    // and catches up any unsafe remainder in the same frame.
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
    () => owner === undefined ? undefined : fileMentions?.(owner),
    [fileMentions, owner],
  )
  const markdownLabels = useMemo(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
    footnotes: t('markdown.footnotes'),
  }), [t])
  const imageLoader: MessageImageLoader = loadImage ?? (async () => {
    throw new Error(t('image.serviceUnavailable'))
  })
  const hasVisible = streaming
    || data.status === 'interrupted'
    || blocks.some(block => block.kind !== 'tool-call')
  if (!hasVisible) return null
  const announcementText = blocks
    .filter(block => block.kind === 'text')
    .map(block => block.text)
    .join('\n')
  // 0.2.x reasoning rows see a blocks array filtered to reasoning only, so
  // `index === last` stays true while a later tool-call or text block runs in
  // the same step — the disclosure then waits for the whole step to settle
  // before snapping shut, and that late full-height collapse jumps the page.
  // Tail-ness must be judged against the ORIGINAL step blocks: any later
  // block of any kind closes the think box promptly, exactly as the 0.1.x
  // single-row layout did by construction.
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
    <div ref={guardRef} className={css.root} data-streaming={streaming || undefined}>
      <StreamAnnouncement text={announcementText} active={streaming && !reduced} />
      <FollowHost
        // The status can close before its final text arm drains. Retain this
        // same owner across that boundary; the candidate bridges the one
        // layout commit before the child reports its live reveal state.
        active={!reduced && (streaming || completionCandidate || textRevealActive)}
        speedCpsRef={rootSpeedRef}
        revealedCharsRef={rootRevealedCharsRef}
        revealScaleRef={rootRevealScaleRef}
        predictiveRef={rootPredictiveRef}
        controlScroll={controlScroll && rowOwnsPort}
      >
        <div className={css.body}>
          {rendered}
          {data.status === 'interrupted' && <span className={css.stopped}>{t('message.stopped')}</span>}
        </div>
      </FollowHost>
    </div>
  )
})
