/**
 * 浏览器侧共享的诊断状态。
 *
 * 持久化由设置卡片负责。本模块是渲染器与聊天侧面板共用的实时桥接：
 * 渲染器循环发布测量数据，面板编辑则通过设置卡片控制器暂存。
 */

import { createSnapshotStore, type SnapshotStore } from './clientStore.ts'
import {
  DEFAULT_STREAM_DEBUG_TUNING,
  type StreamDebugTuning,
  type StreamSettings,
} from '../settings.ts'

export interface DebugMetrics {
  fps: number | null
  frameMs: number | null
  fpsDegraded: boolean
  streamActive: boolean
  streamBacklog: number
  streamSpeedCps: number
  streamTargetChars: number
  streamDisplayedChars: number
  followActive: boolean
  followLagPx: number
  followVelocityPxPerSec: number
  followReservePx: number
  followCapacityPx: number
  followRevealScale: number
  followFollowing: boolean
  followConstrained: boolean
  /**
   * 终端跟随阶段。`terminal-drain`（生产者已停止，揭示队列仍欠文本）与
   * `host-cascade`（宿主切换状态、折叠 Think、挂载尾部）需要相反的修正，
   * 因此必须在面板中可区分，而不能从 `followActive` 推断。
   */
  followTerminalPhase: FollowTerminalPhase
  /** 当前写入 DOM 的、由插件自行管理的物理底部边距。 */
  followRunwayPx: number
  /** 终端阶段可支配的预算，受 runway 上限约束。 */
  followTerminalBudgetPx: number
  /** `runwayPx - visibleReserve`：真正转化为可见位移的那一项。 */
  followBaselineShiftPx: number
  /** 本帧屏幕空间中的阅读锚点增量（无法测量时为 null）。 */
  followAnchorDeltaPx: number | null
  /** 生产者停止后，平滑器仍欠的揭示字符数。 */
  followRemainingRevealChars: number
  scrollTop: number | null
  scrollHeight: number | null
  clientHeight: number | null
  lastUpdatedMs: number | null
}

export type FollowTerminalPhase = 'live' | 'terminal-drain' | 'host-cascade' | 'natural'

/**
 * 免分配地读取最新的 stream 指标。跟随器每帧轮询它，以了解生产者是否已停止
 * 而揭示工作仍有剩余；若用 `getSnapshot()`，仅为了回答一个布尔值，每帧都要
 * 新分配一个 state 对象。
 */
export function readNewestStreamMetric(): { producerComplete: boolean; backlog: number } | null {
  let newest: StreamMetric | undefined
  for (const candidate of streamMetrics.values()) {
    if (newest === undefined || candidate.updatedAt > newest.updatedAt) newest = candidate
  }
  if (newest === undefined) return null
  return { producerComplete: newest.producerComplete, backlog: newest.backlog }
}

export interface DebugRuntimeState {
  available: boolean
  enabled: boolean
  collecting?: boolean
  writable: boolean
  dirty: boolean
  status: 'loading' | 'ready' | 'unavailable'
  tuning: StreamDebugTuning
  metrics: DebugMetrics
}

export type DebugSettingsPatch = Partial<Pick<StreamSettings, 'debugEnabled' | 'debugTuning'>>

export interface DebugPanelFace {
  hooks: {
    debugRuntime: SnapshotStore<DebugRuntimeState>
  }
  edit: (patch: DebugSettingsPatch) => void
  save: () => void
  discard: () => void
  reset: () => void
}

interface DebugSettingsActions {
  edit: (patch: DebugSettingsPatch) => void
  save: () => void
  discard: () => void
}

interface StreamMetric {
  backlog: number
  speedCps: number
  targetChars: number
  displayedChars: number
  active: boolean
  /**
   * 生产者（模型流）已停止，即使揭示队列仍欠字符。跟随器正需要这一位来区分
   * `terminal-drain` 与实时流式输出，而它无法仅从 `backlog > 0` 推导出来。
   */
  producerComplete: boolean
  updatedAt: number
}

interface FollowMetric {
  lagPx: number
  velocityPxPerSec: number
  reservePx: number
  capacityPx: number
  revealScale: number
  following: boolean
  constrained: boolean
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  active: boolean
  terminalPhase: FollowTerminalPhase
  runwayPx: number
  terminalBudgetPx: number
  baselineShiftPx: number
  readingAnchorDeltaPx: number | null
  remainingRevealChars: number
  updatedAt: number
}

const EMPTY_METRICS: DebugMetrics = {
  fps: null,
  frameMs: null,
  fpsDegraded: false,
  streamActive: false,
  streamBacklog: 0,
  streamSpeedCps: 0,
  streamTargetChars: 0,
  streamDisplayedChars: 0,
  followActive: false,
  followLagPx: 0,
  followVelocityPxPerSec: 0,
  followReservePx: 0,
  followCapacityPx: 0,
  followRevealScale: 1,
  followFollowing: false,
  followConstrained: false,
  followTerminalPhase: 'live',
  followRunwayPx: 0,
  followTerminalBudgetPx: 0,
  followBaselineShiftPx: 0,
  followAnchorDeltaPx: null,
  followRemainingRevealChars: 0,
  scrollTop: null,
  scrollHeight: null,
  clientHeight: null,
  lastUpdatedMs: null,
}

const INITIAL_STATE: DebugRuntimeState = {
  available: false,
  enabled: false,
  collecting: false,
  writable: false,
  dirty: false,
  status: 'loading',
  tuning: { ...DEFAULT_STREAM_DEBUG_TUNING },
  metrics: EMPTY_METRICS,
}

const store = createSnapshotStore<DebugRuntimeState>(INITIAL_STATE)
const streamMetrics = new Map<string, StreamMetric>()
const followMetrics = new Map<HTMLElement, FollowMetric>()
let actions: DebugSettingsActions | undefined
let lastMetricPublish = 0
const FRAME_HISTORY_SIZE = 4096
const frameTimes = new Float64Array(FRAME_HISTORY_SIZE)
const frameDeltas = new Float64Array(FRAME_HISTORY_SIZE)
let frameCount = 0
let frameIndex = 0
let lastFrameTime = -Infinity

/**
 * 共享时钟的每帧工作量，按三个阶段拆分。
 *
 * 时钟在同一帧内完成读取、模拟与写入，所以只有这里能说明慢帧的时间到底花在
 * 哪里：花在 READS 上的帧，是在为引擎写入之后才测量的几何数据买单；花在
 * WRITES 上的帧，则是在为样式抖动买单。
 */
const WORK_HISTORY_SIZE = 512
const workReadMs = new Float64Array(WORK_HISTORY_SIZE)
const workSimulateMs = new Float64Array(WORK_HISTORY_SIZE)
const workWriteMs = new Float64Array(WORK_HISTORY_SIZE)
const workTasks = new Float64Array(WORK_HISTORY_SIZE)
const workLayoutMs = new Float64Array(WORK_HISTORY_SIZE)
let workCount = 0
let workIndex = 0

/**
 * 同样的拆分，发布给调试面板。
 *
 * 面板是用户已经打开在对话旁边的那个界面，把帧预算放在这里，意味着
 * “帧的时间花到哪里去了”这个问题无需打开 profiler 就能得到回答。
 */
export interface FrameWorkSummary {
  samples: number
  readMs: number
  simulateMs: number
  writeMs: number
  tasks: number
  /** 浏览器为当前 DOM 自身付出的 layout 成本，按帧计。 */
  layoutMs: number
}

/**
 * 具名热路径计数器。
 *
 * 它们无需 profiler 就能回答“引擎的哪一部分开销大”：每个埋点上报自己被运行
 * 的次数与耗时，快照则暴露汇总值。CALLS 高但 MS 很低的计数器只是噪声；MS 高
 * 的那个才是成本所在。
 */
export interface HotPathCounter {
  calls: number
  totalMs: number
  maxMs: number
}

const hotPathCounters = new Map<string, HotPathCounter>()

export function reportHotPath(name: string, durationMs: number): void {
  if (!store.getSnapshot().enabled) return
  let counter = hotPathCounters.get(name)
  if (counter === undefined) {
    counter = { calls: 0, totalMs: 0, maxMs: 0 }
    hotPathCounters.set(name, counter)
  }
  counter.calls += 1
  counter.totalMs += durationMs
  if (durationMs > counter.maxMs) counter.maxMs = durationMs
}

function hotPathSnapshot(): Record<string, HotPathCounter> {
  const out: Record<string, HotPathCounter> = {}
  for (const [name, counter] of hotPathCounters) {
    out[name] = {
      calls: counter.calls,
      totalMs: counter.totalMs,
      maxMs: counter.maxMs,
    }
  }
  return out
}

function workSummary(values: Float64Array): { mean: number, p95: number, max: number } {
  if (workCount === 0) return { mean: 0, p95: 0, max: 0 }
  const sorted = Array.from(values.slice(0, workCount)).sort((left, right) => left - right)
  const total = sorted.reduce((sum, value) => sum + value, 0)
  return {
    mean: total / workCount,
    p95: sorted[Math.max(0, Math.ceil(workCount * 0.95) - 1)] ?? 0,
    max: sorted.at(-1) ?? 0,
  }
}

function resetMetrics(): void {
  hotPathCounters.clear()
  frameCount = 0
  frameIndex = 0
  lastFrameTime = -Infinity
  workCount = 0
  workIndex = 0
  streamMetrics.clear()
  followMetrics.clear()
  lastMetricPublish = 0
}

function resetRuntime(): void {
  actions = undefined
  resetMetrics()
  store.set({ ...INITIAL_STATE, metrics: EMPTY_METRICS })
}

function now(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now()
}

function sameTuning(left: StreamDebugTuning, right: StreamDebugTuning): boolean {
  return left.revealScale === right.revealScale
    && left.queuePressure === right.queuePressure
    && left.maxRevealCps === right.maxRevealCps
    && left.springStiffness === right.springStiffness
    && left.springDamping === right.springDamping
    && left.springMass === right.springMass
    && left.runwayPx === right.runwayPx
    && left.reserveResponseMs === right.reserveResponseMs
    && left.backpressureMinScale === right.backpressureMinScale
}

function currentMetrics(timestamp: number): DebugMetrics {
  let stream: StreamMetric | undefined
  for (const candidate of streamMetrics.values()) {
    if (stream === undefined || candidate.updatedAt > stream.updatedAt) stream = candidate
  }
  let follow: FollowMetric | undefined
  for (const candidate of followMetrics.values()) {
    if (follow === undefined || candidate.updatedAt > follow.updatedAt) follow = candidate
  }
  return {
    fps: store.getSnapshot().metrics.fps,
    frameMs: store.getSnapshot().metrics.frameMs,
    fpsDegraded: store.getSnapshot().metrics.fpsDegraded,
    streamActive: stream?.active ?? false,
    streamBacklog: stream?.backlog ?? 0,
    streamSpeedCps: stream?.speedCps ?? 0,
    streamTargetChars: stream?.targetChars ?? 0,
    streamDisplayedChars: stream?.displayedChars ?? 0,
    followActive: follow?.active ?? false,
    followLagPx: follow?.lagPx ?? 0,
    followVelocityPxPerSec: follow?.velocityPxPerSec ?? 0,
    followReservePx: follow?.reservePx ?? 0,
    followCapacityPx: follow?.capacityPx ?? 0,
    followRevealScale: follow?.revealScale ?? 1,
    followFollowing: follow?.following ?? false,
    followConstrained: follow?.constrained ?? false,
    followTerminalPhase: follow?.terminalPhase ?? 'live',
    followRunwayPx: follow?.runwayPx ?? 0,
    followTerminalBudgetPx: follow?.terminalBudgetPx ?? 0,
    followBaselineShiftPx: follow?.baselineShiftPx ?? 0,
    followAnchorDeltaPx: follow?.readingAnchorDeltaPx ?? null,
    followRemainingRevealChars: follow?.remainingRevealChars ?? 0,
    scrollTop: follow?.scrollTop ?? null,
    scrollHeight: follow?.scrollHeight ?? null,
    clientHeight: follow?.clientHeight ?? null,
    lastUpdatedMs: timestamp,
  }
}

function publishMetrics(force = false): void {
  const timestamp = now()
  if (!force && timestamp - lastMetricPublish < 80) return
  lastMetricPublish = timestamp
  store.set({ ...store.getSnapshot(), metrics: currentMetrics(timestamp) })
}

export const debugRuntime = {
  store,

  getSnapshot(): DebugRuntimeState {
    return store.getSnapshot()
  },

  subscribe(listener: () => void): () => void {
    return store.subscribe(listener)
  },

  /** 热路径埋点是否应做任何工作。 */
  isEnabled(): boolean {
    const snapshot = store.getSnapshot()
    return snapshot.collecting ?? snapshot.enabled
  },

  tuning(): StreamDebugTuning {
    return store.getSnapshot().tuning
  },

  /** 后台采集不应用可选面板的 tuning 取值。 */
  activeTuning(): StreamDebugTuning {
    return store.getSnapshot().enabled ? store.getSnapshot().tuning : DEFAULT_STREAM_DEBUG_TUNING
  },

  bindSettings(nextActions: DebugSettingsActions | undefined): () => void {
    actions = nextActions
    return () => {
      if (actions !== nextActions) return
      resetRuntime()
    }
  },

  syncSettings(input: {
    available?: boolean
    collecting?: boolean
    enabled: boolean
    writable: boolean
    dirty: boolean
    status: DebugRuntimeState['status']
    tuning?: StreamDebugTuning
  }): void {
    const current = store.getSnapshot()
    // 早于 Host 能力标志的调用方是本地诊断测试与渲染器探针；除非接线层明确
    // 上报 RPC 不可用，否则保留它们原有的 enabled 行为。
    const available = input.available ?? true
    const enabled = available && input.enabled
    const collecting = enabled
    const collectionChanged = (current.collecting ?? current.enabled) !== collecting
    if (collectionChanged) resetMetrics()
    const tuning = input.tuning === undefined
      ? current.tuning
      : { ...DEFAULT_STREAM_DEBUG_TUNING, ...input.tuning }
    if (
      current.available === available
      && current.enabled === enabled
      && current.collecting === collecting
      && current.writable === input.writable
      && current.dirty === input.dirty
      && current.status === input.status
      && sameTuning(current.tuning, tuning)
    ) return
    store.set({
      ...current,
      available,
      enabled,
      collecting,
      writable: input.writable,
      dirty: input.dirty,
      status: input.status,
      tuning,
      metrics: collectionChanged || !collecting ? EMPTY_METRICS : current.metrics,
    })
  },

  edit(patch: DebugSettingsPatch): void {
    const current = store.getSnapshot()
    const enabled = patch.debugEnabled ?? current.enabled
    const collecting = enabled
    const collectionChanged = (current.collecting ?? current.enabled) !== collecting
    if (collectionChanged) resetMetrics()
    const tuning = patch.debugTuning === undefined
      ? current.tuning
      : { ...current.tuning, ...patch.debugTuning }
    store.set({
      ...current,
      enabled,
      collecting,
      dirty: true,
      tuning,
      metrics: collectionChanged || !collecting ? EMPTY_METRICS : current.metrics,
    })
    actions?.edit({
      ...(patch.debugEnabled === undefined ? {} : { debugEnabled: patch.debugEnabled }),
      ...(patch.debugTuning === undefined ? {} : { debugTuning: tuning }),
    })
  },

  save(): void {
    actions?.save()
  },

  discard(): void {
    actions?.discard()
  },

  reset(): void {
    this.edit({ debugTuning: { ...DEFAULT_STREAM_DEBUG_TUNING } })
  },

  reportStream(id: string, metric: Omit<StreamMetric, 'updatedAt'> | null): void {
    if (!this.isEnabled()) return
    if (metric === null) streamMetrics.delete(id)
    else streamMetrics.set(id, { ...metric, updatedAt: now() })
    publishMetrics(metric === null)
  },

  reportFollow(port: HTMLElement, metric: Omit<FollowMetric, 'updatedAt'> | null): void {
    if (!this.isEnabled()) return
    if (metric === null) followMetrics.delete(port)
    else followMetrics.set(port, { ...metric, updatedAt: now() })
    publishMetrics(metric === null)
  },

  reportFrame(frameMs: number, timestamp: number): void {
    if (!this.isEnabled() || !Number.isFinite(frameMs) || !Number.isFinite(timestamp)
      || frameMs <= 0 || timestamp <= lastFrameTime) return
    frameTimes[frameIndex] = timestamp
    frameDeltas[frameIndex] = frameMs
    frameIndex = (frameIndex + 1) % FRAME_HISTORY_SIZE
    frameCount = Math.min(frameCount + 1, FRAME_HISTORY_SIZE)
    lastFrameTime = timestamp
  },

  /**
   * 记录共享时钟一帧的工作量。始终采样，而不只是慢帧：正是分布才能区分
   * 受 layout 制约的帧与受 style 制约的帧。
   */
  recordFrameWork(readMs: number, simulateMs: number, writeMs: number, tasks: number): void {
    if (!this.isEnabled()) return
    workReadMs[workIndex] = readMs
    workSimulateMs[workIndex] = simulateMs
    workWriteMs[workIndex] = writeMs
    workTasks[workIndex] = tasks
    workLayoutMs[workIndex] = 0
    workIndex = (workIndex + 1) % WORK_HISTORY_SIZE
    workCount = Math.min(workCount + 1, WORK_HISTORY_SIZE)
    // 按与其他指标相同的节流节奏发布给面板，这样面板本身永远不会变成每帧成本。
    publishMetrics()
  },

  /** 浏览器为当前 DOM 付出的 layout 成本，通过强制触发来测量。 */
  recordLayoutCost(durationMs: number): void {
    if (!this.isEnabled()) return
    workLayoutMs[workIndex] = durationMs
  },

  /** 当前的 frame-work 汇总，供调试面板使用。 */
  frameWorkSummary(): FrameWorkSummary {
    const read = workSummary(workReadMs)
    const simulate = workSummary(workSimulateMs)
    const write = workSummary(workWriteMs)
    const tasks = workSummary(workTasks)
    return {
      samples: workCount,
      readMs: read.mean,
      simulateMs: simulate.mean,
      writeMs: write.mean,
      tasks: tasks.mean,
      layoutMs: workSummary(workLayoutMs).mean,
    }
  },

  diagnosticsSnapshot() {
    const state = store.getSnapshot()
    const frames = Array.from({ length: frameCount }, (_, index) => {
      const slot = (frameIndex - frameCount + index + FRAME_HISTORY_SIZE) % FRAME_HISTORY_SIZE
      return { atMs: frameTimes[slot]!, frameMs: frameDeltas[slot]! }
    })
    const sorted = frames.map(frame => frame.frameMs).sort((left, right) => left - right)
    const meanMs = frames.reduce((sum, frame) => sum + frame.frameMs, 0) / (frameCount || 1)
    return {
      collecting: state.collecting ?? state.enabled,
      panelVisible: state.enabled,
      metrics: { ...state.metrics },
      frames,
      summary: {
        samples: frameCount,
        meanFps: frameCount === 0 ? null : 1000 / meanMs,
        p95FrameMs: sorted[Math.max(0, Math.ceil(frameCount * 0.95) - 1)] ?? null,
        maxFrameMs: sorted.at(-1) ?? null,
      },
      frameWork: {
        samples: workCount,
        readMs: workSummary(workReadMs),
        simulateMs: workSummary(workSimulateMs),
        writeMs: workSummary(workWriteMs),
        tasks: workSummary(workTasks),
        layoutMs: workSummary(workLayoutMs),
      },
      hotPath: hotPathSnapshot(),
    }
  },

  reportFps(fps: number, frameMs: number, degraded: boolean): void {
    if (!this.isEnabled()) return
    const current = store.getSnapshot()
    store.set({
      ...current,
      metrics: { ...current.metrics, fps, frameMs, fpsDegraded: degraded, lastUpdatedMs: now() },
    })
  },

  clearFps(): void {
    if (!this.isEnabled()) return
    const current = store.getSnapshot()
    store.set({
      ...current,
      metrics: {
        ...current.metrics,
        fps: null,
        frameMs: null,
        fpsDegraded: false,
        lastUpdatedMs: now(),
      },
    })
  },

  panelFace(): DebugPanelFace {
    return {
      hooks: { debugRuntime: store },
      edit: patch => { this.edit(patch) },
      save: () => { this.save() },
      discard: () => { this.discard() },
      reset: () => { this.reset() },
    }
  },

  resetRuntime(): void {
    resetRuntime()
  },
}
