/**
 * 流式平滑显示 hook。
 *
 * 缓冲模型输出的分块文本，并按跟踪观测到达速率的节奏逐步显示：
 * 长回复不会一次吐出整段内容，快速流也不会卡顿。移植自 lobe-ui 的
 * smoother：EMA 到达 cps + 分块大小、backlog 压力、随尾部长度加宽的
 * commit 间隔，以及输入空闲后按 flush 速度收敛排空。每次显示的决策由纯函数
 * {@link computeRevealStep} 完成，便于单元测试。
 *
 * `shouldHoldBack` 是性能守卫的否决开关：只要它返回 true，循环仍会继续测量，
 * 但跳过 DOM commit，使屏幕外的回复在帧率下降时不会与可见帧争抢资源。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DEFAULT_STREAM_DEBUG_TUNING, type StreamDebugTuning } from '../settings.ts'
import { debugRuntime, reportHotPath } from './debugRuntime.ts'

export type StreamSmoothingPreset = 'realtime' | 'balanced' | 'silky'

export interface StreamSmoothingPresetConfig {
  readonly activeInputWindowMs: number
  readonly defaultCps: number
  readonly emaAlpha: number
  readonly flushCps: number
  readonly largeAppendChars: number
  readonly maxActiveCps: number
  readonly maxCps: number
  readonly maxFlushCps: number
  readonly minCps: number
  readonly settleAfterMs: number
  readonly settleDrainMaxMs: number
  readonly settleDrainMinMs: number
  readonly targetBufferMs: number
}

export const PRESET_CONFIG: Record<StreamSmoothingPreset, StreamSmoothingPresetConfig> = {
  balanced: {
    activeInputWindowMs: 220,
    defaultCps: 80,
    emaAlpha: 0.35,
    flushCps: 180,
    largeAppendChars: 120,
    maxActiveCps: 360,
    maxCps: 240,
    maxFlushCps: 480,
    minCps: 24,
    settleAfterMs: 280,
    settleDrainMaxMs: 420,
    settleDrainMinMs: 120,
    targetBufferMs: 40,
  },
  realtime: {
    activeInputWindowMs: 140,
    defaultCps: 120,
    emaAlpha: 0.45,
    flushCps: 240,
    largeAppendChars: 180,
    maxActiveCps: 480,
    maxCps: 320,
    maxFlushCps: 640,
    minCps: 32,
    settleAfterMs: 200,
    settleDrainMaxMs: 280,
    settleDrainMinMs: 100,
    targetBufferMs: 24,
  },
  silky: {
    activeInputWindowMs: 280,
    defaultCps: 64,
    emaAlpha: 0.28,
    flushCps: 140,
    largeAppendChars: 100,
    maxActiveCps: 280,
    maxCps: 180,
    maxFlushCps: 400,
    minCps: 20,
    settleAfterMs: 360,
    settleDrainMaxMs: 520,
    settleDrainMinMs: 160,
    targetBufferMs: 56,
  },
}

/** 取自参考流渲染器的压力曲线。 */
export const QUEUE_BASE_SPEED_CPS = 90
export const QUEUE_ACCEL_EXPONENT = 1.25
export const QUEUE_PRESSURE_FACTOR = 0.85
export const QUEUE_MAX_SPEED_CPS = 600
/** 实时流中显示允许落后于输入的最大字符数硬上限。 */
export const LIVE_LAG_CHAR_CEILING = 32
const CATCHUP_SECONDS = 0.15

export const clamp = (value: number, min: number, max: number): number => {
  return Math.min(max, Math.max(min, value))
}

/**
 * 无遗留债务的帧所采用的参考压力缓冲显示量。
 * @param backlog - 尚未显示的字符数。
 * @param dtMs - 帧间隔，单位 ms。
 * @returns 本帧要显示的字符数。
 */
export function computeQueueReveal(backlog: number, dtMs: number): number {
  if (backlog <= 0 || dtMs <= 0) return 0
  return computeAdaptiveQueueStep(backlog, dtMs, 0).revealChars
}

export interface AdaptiveQueueStep {
  readonly revealChars: number
  readonly debt: number
  readonly speedCps: number
}

/** 来自 `ultimate_stream_physics_scroller.html` 的浮点债务队列积分。 */
export function computeAdaptiveQueueStep(
  backlog: number,
  dtMs: number,
  debt: number,
  revealScale = 1,
  tuning: StreamDebugTuning = DEFAULT_STREAM_DEBUG_TUNING,
): AdaptiveQueueStep {
  if (backlog <= 0 || dtMs <= 0) return { revealChars: 0, debt: 0, speedCps: 0 }
  const speedCps = Math.min(
    tuning.maxRevealCps,
    QUEUE_BASE_SPEED_CPS + Math.pow(backlog, QUEUE_ACCEL_EXPONENT) * tuning.queuePressure,
  )
  const effectiveScale = clamp(revealScale * tuning.revealScale, 0.05, 2)
  const accumulated = Math.max(0, debt) + speedCps * effectiveScale * (dtMs / 1000)
  const revealChars = Math.min(backlog, Math.floor(accumulated))
  return { revealChars, debt: revealChars >= backlog ? 0 : accumulated - revealChars, speedCps }
}

/** 统计用户感知的字符数（code point），而非 UTF-16 单元数。 */
export const countChars = (text: string): number => {
  let count = 0
  for (const char of text) {
    void char
    count += 1
  }
  return count
}

/**
 * 超出尾部滞后上限那部分 backlog 的排空速率：显示文本最多落后流
 * `backlogCharCeiling` 个字符、最多持续 `backlogSecondCeiling` 秒。这些常量
 * 属于平滑性不变量（正是有界滞后保证了显示过程不会在回复中途停滞），因此
 * 不作为配置项；部署时通过预设倍率来调节。
 */
export const BACKLOG_CHAR_CEILING = 300
export const BACKLOG_SECOND_CEILING = 2

export interface SettleDrainInput {
  readonly backlog: number
  readonly inputActive: boolean
  readonly settling: boolean
}

/** 帧循环与其测试共用的纯函数式 settle-drain 决策。 */
export function computeSettleDrain(config: StreamSmoothingPresetConfig, input: SettleDrainInput): number {
  if (input.inputActive || !input.settling) return 0
  // 已结束的流必须排空得足够快，才能及时收尾回复：
  // 超出上限的滞后会在该秒数上限内排空。
  const overflow = Math.max(0, input.backlog - BACKLOG_CHAR_CEILING)
  const overflowCps = (overflow * 1000) / BACKLOG_SECOND_CEILING
  const drainTargetMs = clamp(input.backlog * 8, config.settleDrainMinMs, config.settleDrainMaxMs)
  const settleCps = (input.backlog * 1000) / drainTargetMs
  return clamp(Math.max(settleCps, overflowCps), config.flushCps, config.maxFlushCps)
}

/**
 * 在截止时间内清空生产者已完成队列的固定速度。
 * 该目标仅用于完成阶段，可能超过实时流的 flush 上限。
 */
export function computeCompletionDrain(
  config: StreamSmoothingPresetConfig,
  backlog: number,
  initialCps = 0,
): number {
  if (backlog <= 0) return 0
  const drainTargetMs = clamp(backlog * 8, config.settleDrainMinMs, config.settleDrainMaxMs)
  const deadlineSeconds = drainTargetMs / 1000
  const rampAreaSeconds = SETTLE_RAMP_TAU_S * (1 - Math.exp(
    -deadlineSeconds / SETTLE_RAMP_TAU_S,
  ))
  const deadlineCps = (
    backlog - Math.max(0, initialCps) * rampAreaSeconds
  ) / Math.max(0.001, deadlineSeconds - rampAreaSeconds)
  return Math.max(
    deadlineCps,
    computeSettleDrain(config, { backlog, inputActive: false, settling: true }),
  )
}

/**
 * 输入结束后的排空速率倍率：剩余的 backlog 以稳态速率的该倍数显示，
 * 使结尾不会拖沓。
 */
export const SETTLE_DRAIN_MULTIPLIER = 1.8
/** 将完成排空速度从流式速率逐步抬升的时间常数。 */
export const SETTLE_RAMP_TAU_S = 0.09
/**
 * 完成排空阶段每帧字符显示量的硬上限，用于避免主线程 Long Task
 * （React commit + markdown 重新渲染造成的尖峰）。
 * 在 60-120Hz 下，400 字符/帧可提供 24k-48k cps 的吞吐，
 * 使 backlog 在 1-3 帧内平滑收敛，而不致 UI 冻结。
 */
export const MAX_COMPLETION_DRAIN_CHARS_PER_FRAME = 400

/**
 * 单帧显示节奏所依据的最大耗时切片。
 *
 * 显示量与帧的 dt 成正比，当某帧超出预算时就会形成正反馈：一次 long task、
 * 一次 GC 停顿或一次耗时的 paint 会让 dt 变大，该帧便按比例显示更多文本，
 * 下一帧更重——这就是可见的追赶快进。一个 32ms 的视觉间隔与 follow spring
 * 已采用的钳制相同（teleprompterGlide 中的 `FOLLOW_MAX_FRAME_MS`），
 * 因此文本增长与滚动 spring 以相同单位推进，卡顿会在后续帧中补偿，
 * 而不是在一帧内补完。
 */
export const REVEAL_MAX_GROWTH_MS = 32

/** 追赶仅在纯文本 thinking 中按需启用；Markdown 保持其视觉节奏。 */
export const MAX_LIVE_RECOVERY_CPS = 12000

/** 基于已耗时、有上限的追赶；绝不一次性倾倒整个排队的突发数据。 */
export function computeLiveBacklogStep(
  backlog: number,
  dtMs: number,
  debt: number,
  arrivalCps: number,
  maxLiveLagChars: number,
): AdaptiveQueueStep {
  if (!Number.isFinite(maxLiveLagChars) || maxLiveLagChars <= 0
    || backlog <= maxLiveLagChars || dtMs <= 0) {
    return { revealChars: 0, debt: 0, speedCps: 0 }
  }
  const incoming = Number.isFinite(arrivalCps) ? Math.max(0, arrivalCps) : 0
  const speedCps = Math.min(MAX_LIVE_RECOVERY_CPS,
    incoming + (backlog - maxLiveLagChars) / CATCHUP_SECONDS)
  const accumulated = Math.max(0, debt) + speedCps * Math.min(dtMs, REVEAL_MAX_GROWTH_MS) / 1000
  const revealChars = Math.min(backlog, MAX_COMPLETION_DRAIN_CHARS_PER_FRAME, Math.floor(accumulated))
  return { revealChars, debt: revealChars >= backlog ? 0 : accumulated - revealChars, speedCps }
}

export interface RevealStepInput {
  readonly backlog: number
  readonly chunkSizeEma: number
  readonly arrivalCpsEma: number
  readonly emaCps: number
  readonly inputActive: boolean
  readonly settling: boolean
  /** 固定显示速率；完全覆盖按到达速率跟踪的节奏。 */
  readonly steadyCps?: number | undefined
}

export interface RevealStepResult {
  readonly revealChars: number
  readonly targetLagChars: number
}

/** 帧循环与其测试共用的纯函数式逐帧显示决策。 */
export function computeRevealStep(config: StreamSmoothingPresetConfig, input: RevealStepInput, dtSeconds: number): RevealStepResult {
  // 取两个 EMA 中较快的一个，且不套用旧的 maxCps 低上限——
  // 正是那个上限导致快速模型有数百字符迟迟不显示。
  const trackedCps = Math.max(input.emaCps, input.arrivalCpsEma)
  const baseCps = clamp(trackedCps, config.minCps, config.maxFlushCps)
  const targetLagChars = input.inputActive
    ? Math.max(2, Math.round((baseCps * config.targetBufferMs) / 1000))
    : 0

  let currentCps: number
  if (input.steadyCps !== undefined) {
    currentCps = input.inputActive || input.settling
      ? clamp(
        input.steadyCps * (input.inputActive ? 1 : SETTLE_DRAIN_MULTIPLIER),
        config.minCps,
        config.maxFlushCps,
      )
      : 0
  } else if (input.inputActive) {
    const overflow = Math.max(0, input.backlog - LIVE_LAG_CHAR_CEILING)
    const catchup = overflow > 0 ? overflow / CATCHUP_SECONDS : 0
    currentCps = clamp(baseCps * 1.08 + catchup, config.minCps, config.maxFlushCps)
  } else if (input.settling) {
    currentCps = computeSettleDrain(config, input)
  } else {
    const idleFlushCps = Math.max(config.flushCps, baseCps * 1.8, input.arrivalCpsEma * 0.8)
    currentCps = clamp(idleFlushCps, config.flushCps, config.maxFlushCps)
  }

  const minRevealChars = input.inputActive ? 1 : 2
  return { revealChars: Math.max(minRevealChars, Math.round(currentCps * dtSeconds)), targetLagChars }
}

export interface UseSmoothStreamContentOptions {
  enabled?: boolean
  /** 生产者已完成；在不施加实时背压的情况下排空已排队文本。 */
  inputComplete?: boolean
  preset?: StreamSmoothingPreset
  /** 性能守卫否决：为 true 时暂停执行显示 commit。 */
  shouldHoldBack?: (() => boolean) | undefined
  /**
   * 固定显示速率，单位 chars/s。设置后，输入流式到达期间会以该恒定节奏显示
   * （而非跟踪到达速率），并以 {@link SETTLE_DRAIN_MULTIPLIER} 排空推断出的
   * 空闲 backlog。显式的生产者完成仍使用有界完成排空。
   */
  steadyCps?: number | undefined
  /**
   * 到达速率 EMA 的种子值。省略时使用预设的 `defaultCps`。
   * 实时速率随后跟踪观测到的到达情况；这并非上限。
   */
  defaultCps?: number | undefined
  /** 针对超过该 backlog 的纯文本按需启用追赶；不会绕过离屏挂起。 */
  maxLiveLagChars?: number | undefined
  /** 每次 commit 时写入实时到达速率 EMA，供 follow lerp 使用。 */
  speedCpsRef?: { current: number } | undefined
  /** 已真正 commit 到显示的累计 code point 数。 */
  revealedCharsRef?: { current: number } | undefined
  /**
   * 每次显示 commit 落入 DOM 后同步调用，使对话跟随逻辑能在同一个 task 内
   * 重新计算几何位置，从而没有任何中间态（已增长但未补偿）的帧能进入 paint。
   */
  onRevealCommit?: (() => void) | undefined
  /** 当安全视觉滞后正在填充时，由 follow spring 提供的实时倍率。 */
  revealScaleRef?: { current: number } | undefined
}

/**
 * 将分块的内容流平滑成按显示节奏推进的展示字符串。
 *
 * @param content - 目前为止累计的完整输入。
 * @param options - 预设、守卫与恒定速率的相关接线。
 * @returns 按平滑节奏逐步显示的内容。
 */
export function useSmoothStreamContent(
  content: string,
  {
    enabled = true,
    inputComplete = false,
    preset = 'balanced',
    shouldHoldBack,
    steadyCps,
    defaultCps,
    maxLiveLagChars,
    speedCpsRef,
    revealedCharsRef,
    revealScaleRef,
    onRevealCommit,
  }: UseSmoothStreamContentOptions = {},
): string {
  const config = PRESET_CONFIG[preset]
  const seedCps = defaultCps ?? config.defaultCps
  // 快速的 provider 可能在首次 Host 渲染时填满一大批内容。让启用状态的流
  // 从这批内容之后起步，以使其仍进入显示队列；
  // 禁用（已结束/历史）的内容则必须保持立即显示。
  // useRef 的参数在每次渲染时都会求值。不要为了丢弃结果而反复展开并计数
  // 一个 10 万字符的已结束/隐藏 thinking。
  const initialRef = useRef<{ content: string, count: number } | null>(null)
  if (initialRef.current === null) {
    const initialContent = enabled ? '' : content
    initialRef.current = { content: initialContent, count: countChars(initialContent) }
  }
  const initial = initialRef.current
  const [displayedContent, setDisplayedContent] = useState(initial.content)

  const displayedContentRef = useRef(initial.content)
  const displayedCountRef = useRef(initial.count)
  const targetContentRef = useRef(initial.content)
  // 仅为未读取的文本保留 code point，而不是再为每个历史 thinking 保留一个数组。
  // 计数仍保持绝对量，以满足跟随方的约定。
  const targetCharsRef = useRef<string[]>([])
  const targetBaseCountRef = useRef(initial.count)
  const targetCountRef = useRef(initial.count)

  const emaCpsRef = useRef(seedCps)
  const lastInputTsRef = useRef(0)
  const lastInputCountRef = useRef(initial.count)
  const chunkSizeEmaRef = useRef(1)
  const arrivalCpsEmaRef = useRef(seedCps)
  const rawArrivalCpsRef = useRef(seedCps)

  const rafRef = useRef<number | null>(null)
  const lastFrameTsRef = useRef<number | null>(null)
  const queueDebtRef = useRef(0)
  const settleCpsRef = useRef<number | null>(null)
  const lastDrainCpsRef = useRef(0)
  const holdBackRef = useRef(shouldHoldBack)
  const speedOutRef = useRef(speedCpsRef)
  speedOutRef.current = speedCpsRef
  const revealedCharsOutRef = useRef(revealedCharsRef)
  revealedCharsOutRef.current = revealedCharsRef
  const revealScaleOutRef = useRef(revealScaleRef)
  revealScaleOutRef.current = revealScaleRef
  const onRevealCommitOutRef = useRef(onRevealCommit)
  onRevealCommitOutRef.current = onRevealCommit
  const inputCompleteRef = useRef(inputComplete)
  inputCompleteRef.current = inputComplete
  const streamIdRef = useRef(`stream-${Math.random().toString(36).slice(2)}`)

  useEffect(() => {
    holdBackRef.current = shouldHoldBack
  }, [shouldHoldBack])

  const stopFrameLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    lastFrameTsRef.current = null
  }, [])

  const startFrameLoopRef = useRef<() => void>(() => {})

  const syncImmediate = useCallback(
    (nextContent: string) => {
      stopFrameLoop()
      const previous = targetContentRef.current
      const count = nextContent.startsWith(previous)
        ? targetCountRef.current + countChars(nextContent.slice(previous.length))
        : countChars(nextContent)
      const now = performance.now()
      targetContentRef.current = nextContent
      targetCharsRef.current = []
      targetBaseCountRef.current = count
      targetCountRef.current = count
      displayedContentRef.current = nextContent
      displayedCountRef.current = count
      queueDebtRef.current = 0
      settleCpsRef.current = null
      lastDrainCpsRef.current = 0
      const speedOut = speedOutRef.current
      if (speedOut !== undefined) speedOut.current = seedCps
      setDisplayedContent(nextContent)
      emaCpsRef.current = seedCps
      chunkSizeEmaRef.current = 1
      arrivalCpsEmaRef.current = seedCps
      rawArrivalCpsRef.current = seedCps
      lastInputTsRef.current = now
      lastInputCountRef.current = count
    },
    [seedCps, stopFrameLoop],
  )

  // 生产者完成时，过去会在这里用一次 commit 发布累计的源内容。
  // 当快速流在仍有 backlog 的情况下结束时，这一次 commit 就是肉眼可见的瞬移——
  // 数百字符在一帧内变成数千 px，正是本插件要对抗的渲染末尾抖动。
  // 帧循环的 producer-complete 分支已经以有界恒定速度排空队列
  // （computeCompletionDrain），会在接近其配置截止时间处结束，
  // 并让每一个 px 都经过 spring 滑行。Agent 停止后不会残留任何“打字”动作；
  // 尾部只是以排空速度收拢。
  //
  // 非追加式编辑和已禁用的流仍会在下方立即同步。

  const startFrameLoop = useCallback(() => {
    if (rafRef.current !== null) return

    const tick = (now: number) => {
      const targetCount = targetCountRef.current
      const displayedCount = displayedCountRef.current
      const backlog = targetCount - displayedCount

      if (backlog <= 0) {
        targetCharsRef.current = []
        targetBaseCountRef.current = targetCount
        queueDebtRef.current = 0
        settleCpsRef.current = null
        const speedOut = speedOutRef.current
        if (speedOut !== undefined) speedOut.current = seedCps
        debugRuntime.reportStream(streamIdRef.current, null)
        stopFrameLoop()
        return
      }

      if (lastFrameTsRef.current === null) {
        lastFrameTsRef.current = now
        rafRef.current = requestAnimationFrame(tick)
        return
      }

      const frameIntervalMs = Math.max(0, now - lastFrameTsRef.current)
      const dtSeconds = Math.max(0.001, Math.min(frameIntervalMs / 1000, 0.12))
      // 本帧可用于显示的时间量：以视觉间隔为界，避免超时叠加放大。
      // 真正依赖耗时的斜率仍使用真实的 dtSeconds。
      const growthMs = Math.max(1, Math.min(frameIntervalMs, REVEAL_MAX_GROWTH_MS))
      lastFrameTsRef.current = now

      const idleMs = now - lastInputTsRef.current
      const producerComplete = inputCompleteRef.current
      const debugTuning = debugRuntime.activeTuning()
      const inputActive = !producerComplete && idleMs <= config.activeInputWindowMs
      const settling = producerComplete || (!inputActive && idleMs >= config.settleAfterMs)
      if (!producerComplete) settleCpsRef.current = null

      let revealChars: number
      let revealSpeedCps: number
      let nextQueueDebt = 0
      if (producerComplete) {
        // 完成阶段使用单一有界目标速度，而不是 backlog 压力曲线。
        // 后者会随队列缩短而改变速度，并让最后换行的几行出现可见顿挫。
        const previousCps = lastDrainCpsRef.current > 0
          ? lastDrainCpsRef.current
          : Math.max(config.minCps, emaCpsRef.current)
        const drainTargetCps = settleCpsRef.current
          ?? computeCompletionDrain(config, backlog, previousCps)
        settleCpsRef.current = drainTargetCps
        const rampedCps = previousCps
          + (drainTargetCps - previousCps) * (1 - Math.exp(-dtSeconds / SETTLE_RAMP_TAU_S))
        const settleCps = Math.min(drainTargetCps, Math.max(previousCps, rampedCps))
        lastDrainCpsRef.current = Math.min(drainTargetCps, rampedCps)
        const accumulated = Math.max(0, queueDebtRef.current) + settleCps * (growthMs / 1000)
        const unclampedChars = Math.min(backlog, Math.floor(accumulated))
        revealChars = Math.min(unclampedChars, MAX_COMPLETION_DRAIN_CHARS_PER_FRAME)
        revealSpeedCps = settleCps
        nextQueueDebt = revealChars >= backlog ? 0 : accumulated - revealChars
        if (revealChars >= backlog) lastDrainCpsRef.current = 0
      } else if (steadyCps !== undefined) {
        const step = computeRevealStep(
          config,
          {
            backlog,
            chunkSizeEma: chunkSizeEmaRef.current,
            arrivalCpsEma: arrivalCpsEmaRef.current,
            emaCps: emaCpsRef.current,
            inputActive,
            settling,
            steadyCps,
          },
          growthMs / 1000,
        )
        revealChars = Math.min(Math.round(step.revealChars * debugTuning.revealScale), backlog)
        revealSpeedCps = frameIntervalMs > 0 ? (revealChars * 1000) / frameIntervalMs : 0
      } else {
        const step = computeAdaptiveQueueStep(
          backlog,
          growthMs,
          queueDebtRef.current,
          revealScaleOutRef.current?.current ?? 1,
          debugTuning,
        )
        revealChars = step.revealChars
        revealSpeedCps = step.speedCps
        nextQueueDebt = step.debt
      }

      // 纯文本 thinking 即使在常规美学上限（600 cps）低于到达速率时，
      // 也必须跟上快速的 provider。以有界帧切片追上；
      // 常规 Markdown 与显式恒定速率保持原有节奏。下方的 hold 否决依然优先。
      if (!producerComplete && steadyCps === undefined && maxLiveLagChars !== undefined) {
        const recovery = computeLiveBacklogStep(
          backlog, growthMs, queueDebtRef.current, rawArrivalCpsRef.current, maxLiveLagChars,
        )
        if (recovery.revealChars > revealChars) {
          revealChars = recovery.revealChars
          revealSpeedCps = recovery.speedCps
          nextQueueDebt = recovery.debt
        }
      }

      debugRuntime.reportStream(streamIdRef.current, {
        backlog,
        speedCps: revealSpeedCps,
        targetChars: targetCount,
        displayedChars: displayedCount,
        active: !producerComplete || backlog > 0,
        producerComplete,
      })

      // 性能守卫：当性能下降且回复在屏幕外时，跳过 DOM commit——
      // backlog 会持续累积，并在守卫解除或回复滚入视口时再冲出。
      if (holdBackRef.current?.() === true) {
        rafRef.current = requestAnimationFrame(tick)
        return
      }

      queueDebtRef.current = nextQueueDebt

      const speedOut = speedOutRef.current
      if (speedOut !== undefined) speedOut.current = revealSpeedCps

      if (revealChars <= 0) {
        rafRef.current = requestAnimationFrame(tick)
        return
      }
      const nextCount = displayedCount + revealChars
      const base = targetBaseCountRef.current
      const segment = targetCharsRef.current.slice(displayedCount - base, nextCount - base).join('')
      const revealStart = performance.now()
      if (segment) {
        const nextDisplayed = displayedContentRef.current + segment
        displayedContentRef.current = nextDisplayed
        displayedCountRef.current = nextCount
        setDisplayedContent(nextDisplayed)
      } else {
        displayedContentRef.current = targetContentRef.current
        displayedCountRef.current = targetCount
        setDisplayedContent(targetContentRef.current)
      }
      reportHotPath('reveal.commit', performance.now() - revealStart)
      reportHotPath('reveal.chars', revealChars)
      reportHotPath('reveal.displayedLen', displayedCountRef.current)
      // 以摊销方式压缩，而不是在整个长 reasoning 块的生命周期内保留已可见字符。
      const consumed = displayedCountRef.current - targetBaseCountRef.current
      if (displayedCountRef.current === targetCount) {
        targetCharsRef.current = []
        targetBaseCountRef.current = targetCount
      } else if (consumed >= 4096) {
        targetCharsRef.current = targetCharsRef.current.slice(consumed)
        targetBaseCountRef.current = displayedCountRef.current
      }

      rafRef.current = requestAnimationFrame(tick)
    }

    rafRef.current = requestAnimationFrame(tick)
  }, [config, seedCps, stopFrameLoop, steadyCps, maxLiveLagChars])

  // 在 commit 的 DOM 变更之后、paint 之前运行：
  // 即跟随方的同 task 校正钩子。
  useLayoutEffect(() => {
    const revealedCharsOut = revealedCharsOutRef.current
    if (revealedCharsOut !== undefined) revealedCharsOut.current = displayedCountRef.current
    if (displayedContent === '') return
    onRevealCommitOutRef.current?.()
  }, [displayedContent])

  useEffect(() => {
    startFrameLoopRef.current = startFrameLoop
  }, [startFrameLoop])

  useEffect(() => {
    if (!enabled) {
      syncImmediate(content)
      return
    }

    const prevTargetContent = targetContentRef.current
    if (content === prevTargetContent) return

    const now = performance.now()
    const appendOnly = content.startsWith(prevTargetContent)

    if (!appendOnly) {
      syncImmediate(content)
      return
    }

    const appended = content.slice(prevTargetContent.length)
    const appendedChars = [...appended]
    const appendedCount = appendedChars.length

    targetContentRef.current = content
    if (appendedCount > 10000) {
      for (let i = 0; i < appendedCount; i += 10000) {
        targetCharsRef.current.push(...appendedChars.slice(i, i + 10000))
      }
    } else {
      targetCharsRef.current.push(...appendedChars)
    }
    targetCountRef.current += appendedCount
    settleCpsRef.current = null

    const hadSample = lastInputTsRef.current > 0
    const deltaChars = targetCountRef.current - lastInputCountRef.current
    const deltaMs = Math.max(1, now - lastInputTsRef.current)

    // 跳过第一次采样：lastInputTs 从 0 开始，该间隔会是
    // “页面加载至今的时间”（或在 fake timers 下为 1ms），从而污染 EMA。
    if (hadSample && deltaChars > 0) {
      const instantCps = (deltaChars * 1000) / deltaMs
      const normalizedInstantCps = clamp(instantCps, config.minCps, config.maxFlushCps * 3)
      const chunkEmaAlpha = 0.45
      rawArrivalCpsRef.current += chunkEmaAlpha
        * (clamp(instantCps, 0, MAX_LIVE_RECOVERY_CPS) - rawArrivalCpsRef.current)
      chunkSizeEmaRef.current = chunkSizeEmaRef.current * (1 - chunkEmaAlpha) + appendedCount * chunkEmaAlpha
      arrivalCpsEmaRef.current = arrivalCpsEmaRef.current * (1 - chunkEmaAlpha) + normalizedInstantCps * chunkEmaAlpha
      emaCpsRef.current = emaCpsRef.current * (1 - config.emaAlpha) + normalizedInstantCps * config.emaAlpha
    }

    lastInputTsRef.current = now
    lastInputCountRef.current = targetCountRef.current

    startFrameLoop()
  }, [content, enabled, config, startFrameLoop, syncImmediate])

  useEffect(() => {
    return () => {
      stopFrameLoop()
      debugRuntime.reportStream(streamIdRef.current, null)
    }
  }, [stopFrameLoop])

  return displayedContent
}
