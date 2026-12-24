/**
 * 助手回复流式输出期间的会话端口跟随。
 *
 * 亚步进弹簧物理引擎驱动浮点 `animatedH`，
 * 而不是在每个字形落位时重新启动原生平滑滚动动画。
 * 剩余滞后由一个小型合成器变换承载，而真实 scrollport
 * 保持在其 floor。该变换受测得的 paint 间隙约束，
 * 该间隙位于会话 chrome 之前。此跟随器：
 *
 * - 通过 `data-follow-owned` 为兼容的 host 标记程序化写入；
 * - 设置 `overflow-anchor: none`，使 CSS scroll-anchoring 不会突变；
 * - 在 ResizeObserver 中（paint 之前）恢复 `animatedH`，使 layout
 *   过程不会闪现已突变的帧；
 * - 将安全滞后表达为消息行上的合成器变换；
 * - 在快速输出折行前打开速度自适应的 layout runway，在每种
 *   揭示速度下保持参考弹簧常量；
 * - 追赶在 turn status / composer chrome 之前无法容纳的任何滞后，
 *   使固定 chrome 永远不必反向位移，host 保持 at-bottom；
 * - 绝不裁剪或覆盖流式文本。
 *
 * 真实的读者手势会在变换清除前获得有效的视觉位置。
 * 生命周期完成则沉降到 floor。
 *
 * 方向性滚轮/触摸意图会立即取消固定；指针/键盘输入回退为
 * 基于引擎自身已写入位置的上滚增量。读者释放后，
 * 仅在回到真实 floor 后才重新获取跟随。
 */

import { useLayoutEffect, useRef, type RefObject } from 'react'
import { DEFAULT_STREAM_DEBUG_TUNING, type StreamDebugTuning } from '../settings.ts'
import { debugRuntime, readNewestStreamMetric, type FollowTerminalPhase } from './debugRuntime.ts'
import { FrameCoordinator } from './FrameCoordinator.ts'

/**
 * 为识别外部滚动所有权的 host 保留的程序化跟随标记。
 * 当前 Harness 也会看到写入落在 floor 上。
 */
const FOLLOW_OWNED_ATTR = 'data-follow-owned'

/** 来自 `ultimate_stream_physics_scroller.html` 的物理参数。 */
export const FOLLOW_SPRING_STIFFNESS = 130
export const FOLLOW_SPRING_DAMPING = 24
export const FOLLOW_SPRING_MASS = 1
export const FOLLOW_SPRING_SUBSTEPS = 4
export const FOLLOW_SPRING_MAX_STEP_MS = 32

/** 一次普通换行冲量所需的最小可见空间。 */
export const FOLLOW_RESERVE_MIN_PX = 31

/** 等于或低于此值的揭示速度为空闲；不保留预测空间。 */
export const FOLLOW_RESERVE_IDLE_CPS = 20

/** 压力缓冲打字机产生的揭示速度范围。 */
/** 保留给调整旧压力阈值的调用方。 */
export const FOLLOW_RESERVE_MIN_CPS = 90
export const FOLLOW_RESERVE_MAX_CPS = 600

/** 打开/关闭预测 paint 空间的时间常数。 */
export const FOLLOW_RESERVE_RESPONSE_MS = 180

/**
 * 参考引擎将物理时间限制为一个 32ms 视觉区间。
 * 在一次 paint 中重放 250ms 主线程停顿会使对话记录瞬移；
 * 将剩余距离留给弹簧，则下一批帧会改为
 * 平滑地追上。
 */
export const FOLLOW_MAX_FRAME_MS = 32

/** 保留为跟随 host 的中性揭示速度种子。 */
export const FOLLOW_SPEED_REF_CPS = 35

/** 读者返回/仍固定的边界，与 ChatView + demo 匹配。 */
export const FOLLOW_SLACK_PX = 25

/**
 * 当浏览器不暴露方向性滚轮/触摸事件时，用于释放固定的
 * 回退上滚距离。即使跟随写入抹掉了小幅物理增量，
 * 方向性意图也会立即释放。
 */
export const FOLLOW_UNPIN_GESTURE_PX = 8

/** 读者释放后的跟随只会在实际 floor 处重新获取。 */
export const FOLLOW_REPIN_PX = 1

/** ChatView 的 <=25px 底部区域仍由 host 固定；超出则释放。 */
export const FOLLOW_HOST_RELEASE_PX = FOLLOW_SLACK_PX + 1

/** status/composer chrome 之前的亚像素 paint 保护。 */
export const FOLLOW_PAINT_GUARD_PX = 1

/**
 * status/composer chrome 之前的最大预测 paint 空间。
 * 前馈阶段最多领先真实 floor 一行折行，因此
 * runway 必须容纳稳态滞后 + 一行 + 保护量（35 + 26 + 8 ≈ 72），
 * 否则在折行节奏下，领先位移会被 chrome 裁剪。
 */
export const FOLLOW_STATUS_RUNWAY_PX = 72

/**
 * 完成阶段 runway 退场的持续时间。最终 pad 是可见运动：
 * 其收缩的 floor 将对话记录带到自然静止
 * 位置。1.5s 使默认 72px runway 保持 48px/s（60Hz 下
 * 每帧 0.8px），匹配配置的默认阅读跟随速度，而不是
 * 旧的 160ms / 450px/s 阶梯式运动——那看起来像反复的完成
 * 跳变。
 */
export const FOLLOW_RUNWAY_RETIRE_MS = 1500

/** 手势保持 `isUserInteracting` 的时长，以便下一次滚动可以取消固定。 */
export const FOLLOW_GESTURE_MS = 800

/** 亚像素沉降阈值；低于该值清除不会产生可见回弹。 */
export const FOLLOW_SETTLE_EPSILON_PX = 0.25

/**
 * 完成沉降在跟随器释放端口前，等待 HOST 的完成级联——
 * status 行替换、think 自动折叠、metrics 尾部挂载——停止移动
 * 滚动范围的时间。过早释放会将仍在变化的 layout 交给
 * host 的硬 floor 对齐，那会把每个 host 动作绘制成
 * 整个对话记录的单帧猛跳。
 */
export const FOLLOW_SETTLE_QUIET_MS = 240

/**
 * flow 完成 pad 的上限。pad 支撑 floor，使
 * 固定视口能在 host 完成提交（行替换/插入）期间
 * 跟随阅读锚点；设置上限可限制长对话累积的
 * 折叠线以下空白。
 */
export const FOLLOW_SETTLE_PAD_CAP_PX = 2 * FOLLOW_STATUS_RUNWAY_PX

/** 为兼容诊断/测试而保留的视觉运动预算。 */
export const FOLLOW_CATCHUP_MAX_STEP_PX = 8

/**
 * 每帧绘制位移的最大变化，单位 px。一次换行会在单个 layout pass 中
 * 向 floor 增加一行高度（24-28px）；让位移立即跟随它
 * 会把整个步进绘制成最新行的硬跳。限制位移的
 * 每帧变化可将该步进分散到几帧，使行
 * 滑入（缓慢启动）而不是突变。
 */
/**
 * 绘制位移衰减侧（runway 退场与沉降）的每帧约束，
 * 会按同帧 floor 下降量放宽，使范围收缩
 * 始终被完整重绘——参见 `applyVisual` 中的钳制点。增长
 * 侧保持不限：它是锁定到同帧 floor 步进的
 * 换行补偿。
 */
export const FOLLOW_PAINT_SHIFT_MAX_STEP_PX = 8

/** 在 72px 预测 runway 之前由 bundle 发出的 runway 尺寸。 */
const LEGACY_RUNWAY_PX = 48

/** 弹簧 paint 空间不足时保留的最低揭示速率。 */
export const FOLLOW_REVEAL_MIN_SCALE = 0.55

/** 逐步降低揭示压力的安全滞后占用区间。 */
export const FOLLOW_BACKPRESSURE_START_RATIO = 0.1
export const FOLLOW_BACKPRESSURE_FULL_RATIO = 0.75

/** 缓慢释放可防止揭示速率在每次换行附近振荡。 */
export const FOLLOW_BACKPRESSURE_RELEASE_MS = 240

/** 有效滚动加速度预算，单位 px/ms²。 */
export const FOLLOW_TRAJECTORY_ACCELERATION = 0.00022

/** 在可见 runway 内保留一行相位范围。 */
export const FOLLOW_TRAJECTORY_PHASE_PX = 32

/** 防止自适应 runway 退场暴露过大的 chrome 间隙。 */
export const FOLLOW_TRAJECTORY_MIN_LAG_PX = 20

/** 相位居中响应；足够慢以保持连续速度。 */
export const FOLLOW_TRAJECTORY_CENTERING_MS = 120

const GESTURE_EVENTS = [
  'wheel',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
  'pointerdown',
  'keydown',
] as const

/** 当前揭示压力所需的可见 runway。 */
export function computeFollowReserve(
  speedCps: number,
  runwayPx = FOLLOW_STATUS_RUNWAY_PX,
): number {
  const available = Math.max(0, runwayPx)
  if (available <= 0) return 0
  if (speedCps <= FOLLOW_RESERVE_IDLE_CPS) return 0
  const normalized = Math.min(1, Math.max(0, (
    speedCps - FOLLOW_RESERVE_IDLE_CPS
  ) / (FOLLOW_RESERVE_MAX_CPS - FOLLOW_RESERVE_IDLE_CPS)))
  const minimum = Math.min(available, FOLLOW_RESERVE_MIN_PX)
  return minimum + normalized * (available - minimum)
}

export interface FollowTrajectoryInput {
  readonly positionPx: number
  readonly velocityPxPerMs: number
  readonly targetPx: number
  readonly targetVelocityPxPerMs: number
  readonly minLagPx: number
  readonly maxLagPx: number
  /** 用于将逻辑位置转换为绘制位移的真实滚动 floor。 */
  readonly paintFloorPx?: number
}

export interface FollowRevealPhaseOptions {
  readonly seedCharsPerLine?: number
  readonly seedLineHeightPx?: number
}

export interface FollowRevealPhase {
  readonly targetPx: number
  readonly phase: number
  readonly charsPerLine: number
  readonly lineHeightPx: number
}

/**
 * 针对阶梯式 layout floor 的字符域前馈。调用方只
 * 提供已提交的揭示进度和测得的 floor；折行容量与
 * 行高保留在本模块本地，并在真实折行发生时自适应。
 */
export class FollowRevealPhaseTracker {
  private charsPerLine: number
  private lineHeightPx: number
  private floorPx: number | null = null
  private wrapRevealCount = 0
  private lastRevealCount = 0

  constructor({
    seedCharsPerLine = 50,
    seedLineHeightPx = 26,
  }: FollowRevealPhaseOptions = {}) {
    this.charsPerLine = Math.max(1, seedCharsPerLine)
    this.lineHeightPx = Math.max(1, seedLineHeightPx)
  }

  advance(floorPx: number, revealedChars: number): FollowRevealPhase {
    const nextFloor = Math.max(0, floorPx)
    const nextRevealCount = Math.max(0, revealedChars)
    if (this.floorPx === null || nextRevealCount < this.lastRevealCount) {
      this.floorPx = nextFloor
      this.wrapRevealCount = nextRevealCount
      this.lastRevealCount = nextRevealCount
      return this.snapshot(nextFloor, 0)
    }

    const floorDelta = nextFloor - this.floorPx
    const lineStepThreshold = Math.max(4, this.lineHeightPx * 0.5)
    if (floorDelta >= lineStepThreshold) {
      const wrappedLines = Math.max(1, Math.round(floorDelta / this.lineHeightPx))
      const sampledLineHeight = floorDelta / wrappedLines
      const revealedSinceWrap = nextRevealCount - this.wrapRevealCount
      if (revealedSinceWrap >= this.charsPerLine * 0.5) {
        const sampledCharsPerLine = revealedSinceWrap / wrappedLines
        const alpha = 0.25
        this.charsPerLine += (sampledCharsPerLine - this.charsPerLine) * alpha
        this.lineHeightPx += (sampledLineHeight - this.lineHeightPx) * alpha
        this.wrapRevealCount = nextRevealCount
      } else {
        // flow 兄弟节点可能增长，而文本分支没有提交任何字形。
        // 将此视为无关的 layout 事件，避免其高度被并入
        // 下一次文本折行容量采样。
        this.wrapRevealCount = nextRevealCount
      }
    } else if (floorDelta <= -lineStepThreshold) {
      this.wrapRevealCount = nextRevealCount
    }

    this.floorPx = nextFloor
    this.lastRevealCount = nextRevealCount
    const phase = Math.min(1, Math.max(
      0,
      (nextRevealCount - this.wrapRevealCount) / this.charsPerLine,
    ))
    return this.snapshot(nextFloor, phase)
  }

  private snapshot(floorPx: number, phase: number): FollowRevealPhase {
    return {
      targetPx: floorPx + this.lineHeightPx * phase,
      phase,
      charsPerLine: this.charsPerLine,
      lineHeightPx: this.lineHeightPx,
    }
  }
}

/** 在阶梯式 floor 之后推进连续的有效滚动位置。 */
export function computeFollowTrajectoryStep(
  dtMs: number,
  input: FollowTrajectoryInput,
): { positionPx: number, shiftPx: number, velocityPxPerMs: number } {
  if (dtMs <= 0) {
    return {
      positionPx: input.positionPx,
      shiftPx: Math.max(0, (input.paintFloorPx ?? input.targetPx) - input.positionPx),
      velocityPxPerMs: input.velocityPxPerMs,
    }
  }
  const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, dtMs)
  const currentLagPx = input.targetPx - input.positionPx
  const maxLagPx = Math.max(0, input.maxLagPx)
  const minLagPx = Math.min(Math.max(0, input.minLagPx), maxLagPx)
  const centerLagPx = (minLagPx + maxLagPx) / 2
  const desiredVelocity = Math.max(
    0,
    input.targetVelocityPxPerMs
      + (currentLagPx - centerLagPx) / FOLLOW_TRAJECTORY_CENTERING_MS,
  )
  const maxVelocityChange = FOLLOW_TRAJECTORY_ACCELERATION * elapsedMs
  const velocityPxPerMs = desiredVelocity >= input.velocityPxPerMs
    ? Math.min(desiredVelocity, input.velocityPxPerMs + maxVelocityChange)
    : Math.max(desiredVelocity, input.velocityPxPerMs - maxVelocityChange)
  const minPosition = input.targetPx - maxLagPx
  const maxPosition = input.targetPx - minLagPx
  // 帧预算跟随受控速度，而不是依赖刷新率的
  // 像素常量。`elapsedMs` 已被限制在 32ms，因此
  // 停顿的浏览器在追帧时无法重放无界跳跃。
  const frameAdvancePx = velocityPxPerMs * elapsedMs
  const boundedPositionPx = Math.min(
    maxPosition,
    Math.max(minPosition, input.positionPx + frameAdvancePx),
  )
  const positionPx = Math.max(input.positionPx, boundedPositionPx)
  return {
    positionPx,
    shiftPx: Math.max(0, (input.paintFloorPx ?? input.targetPx) - positionPx),
    velocityPxPerMs,
  }
}

/**
 * 为弹簧保留一个换行余量所需的揭示速率乘数。
 * 仅在安全变换被占用四分之一后开始节流；
 * 受限的 paint 会立即落到最小值，使下一次揭示
 * 提交无法继续喂入已满的视觉缓冲。
 */
export function computeFollowRevealScale(
  lagPx: number,
  capacityPx: number,
  constrained = false,
  tuning: StreamDebugTuning = DEFAULT_STREAM_DEBUG_TUNING,
): number {
  if (constrained) return tuning.backpressureMinScale
  if (!Number.isFinite(capacityPx)) return 1
  if (capacityPx <= 0) return lagPx > 0 ? tuning.backpressureMinScale : 1
  const ratio = Math.min(1, Math.max(0, lagPx / capacityPx))
  if (ratio >= FOLLOW_BACKPRESSURE_FULL_RATIO) return tuning.backpressureMinScale
  const progress = Math.min(1, Math.max(0, (
    ratio - FOLLOW_BACKPRESSURE_START_RATIO
  ) / (FOLLOW_BACKPRESSURE_FULL_RATIO - FOLLOW_BACKPRESSURE_START_RATIO)))
  const eased = progress * progress * (3 - 2 * progress)
  return 1 - (1 - tuning.backpressureMinScale) * eased
}

export interface FollowGlideInput {
  /** 插值顶部落后 floor 的距离，单位 px。 */
  readonly lag: number
  /** 观测到的揭示速率，保留用于公开的 follow-step 契约。 */
  readonly speedEma: number
  /** 从上一帧携带的物理速度，单位 px/s。 */
  readonly velocityPxPerSec?: number
}

export interface FollowGlideStep {
  /** 本帧推进浮动内容范围的像素数。 */
  readonly advancePx: number
  /** 应用的 lerp 比例，供测试使用。 */
  readonly lerpStep: number
  /** 带入下一帧的物理速度，单位 px/s。 */
  readonly velocityPxPerSec: number
}

/** 每个 <=32ms 时间片执行四个子步的半隐式弹簧积分。 */
export function computeFollowStep(
  dtMs: number,
  input: FollowGlideInput,
  tuning: StreamDebugTuning = DEFAULT_STREAM_DEBUG_TUNING,
): FollowGlideStep {
  if (input.lag <= 0.1 || dtMs <= 0) {
    return { advancePx: 0, lerpStep: 0, velocityPxPerSec: 0 }
  }
  let lag = input.lag
  let velocity = Math.max(0, input.velocityPxPerSec ?? 0)
  const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, dtMs)
  const slices = Math.max(1, Math.ceil(elapsedMs / FOLLOW_SPRING_MAX_STEP_MS))
  const subDt = elapsedMs / 1000 / slices / FOLLOW_SPRING_SUBSTEPS
  for (let slice = 0; slice < slices; slice += 1) {
    for (let substep = 0; substep < FOLLOW_SPRING_SUBSTEPS; substep += 1) {
      const acceleration = (
        tuning.springStiffness * lag - tuning.springDamping * velocity
      ) / tuning.springMass
      velocity = Math.max(0, velocity + acceleration * subDt)
      const advance = velocity * subDt
      if (advance >= lag) return { advancePx: input.lag, lerpStep: 1, velocityPxPerSec: 0 }
      lag -= advance
    }
  }
  const advancePx = input.lag - lag
  return { advancePx, lerpStep: advancePx / input.lag, velocityPxPerSec: velocity }
}

/** 其 resize 表示 flow 增长的、用于 paint 前恢复的元素。 */
function resizeProxyOf(port: HTMLElement): HTMLElement | null {
  return port.querySelector('[data-chat-transcript]') ?? port.querySelector('[data-chat-flow]')
}

/**
 * 最外层消息表面；嵌套工具行跟随其父级。
 *
 * 另一个插件可能将自己的元素插入为 Chat 行的 flow 兄弟节点
 * （meow-memory 的折叠栏就是其一）。
 * 此类行不带 `data-chat-anchor-key`，因此只选择带锚点的
 * 行会使对话发生位移，而外来行仍停留在自然
 * 偏移处，让位移后的行绘制到它上面。因此每个直接 flow
 * 子节点都承载同一变换，保持该列的视觉顺序
 * 完整。
 */
interface SurfaceCacheRecord {
  flow: HTMLElement | null
  childCount: number
  firstElement: Element | null
  lastElement: Element | null
  surfaces: HTMLElement[]
  status: HTMLElement | null
  revision: number
  structureObserver: MutationObserver | null
}

const surfaceCache = new WeakMap<HTMLElement, SurfaceCacheRecord>()
const portRevisions = new WeakMap<HTMLElement, number>()

export function invalidateSurfaceCache(port?: HTMLElement | null): void {
  if (!port) return
  portRevisions.set(port, (portRevisions.get(port) ?? 0) + 1)
}

function watchSurfaceStructure(port: HTMLElement, flow: HTMLElement | null): MutationObserver | null {
  const Observer = port.ownerDocument.defaultView?.MutationObserver
  if (flow === null || Observer === undefined) return null
  const observer = new Observer(() => invalidateSurfaceCache(port))
  // 只有行拓扑重要。深层流式文本不得使历史失效。
  observer.observe(flow, { childList: true })
  return observer
}

function isSurfaceCacheValid(port: HTMLElement, cache: SurfaceCacheRecord): boolean {
  // 同数量的中间替换可能在 observer 投递前发生。
  // 排空记录，而不是在每一帧探测每个历史行。
  if (cache.structureObserver?.takeRecords().length) return false
  const currentRev = portRevisions.get(port) ?? 0
  if (cache.revision !== currentRev) return false

  const flow = flowElementOf(port)
  if (flow !== cache.flow) return false
  if (flow === null) return false

  if (flow.children.length !== cache.childCount) return false
  if (flow.firstElementChild !== cache.firstElement) return false
  if (flow.lastElementChild !== cache.lastElement) return false
  // 直接的行变更记录也覆盖同数量替换；整体替换还会移动
  // 子节点数量或首/末子节点。在此对每个 surface 用
  // `contains()` 探测，会在该列表的每一次解析中为每行
  // 消耗一次 DOM 调用——1200 行 harness 上每帧多次解析，
  // 约占流式帧的 4ms——而这一情况已被这些廉价检查和
  // flow observer 捕获。尾部探测使快路径对真正
  // 移动的那一行保持诚实。
  const tail = cache.surfaces.at(-1)
  if (tail !== undefined && !port.contains(tail)) return false

  return true
}

export function shiftSurfacesOf(port: HTMLElement): HTMLElement[] {
  const cached = surfaceCache.get(port)
  if (cached && isSurfaceCacheValid(port, cached)) {
    return cached.surfaces
  }

  cached?.structureObserver?.disconnect()
  const transcript = port.querySelector<HTMLElement>('[data-chat-transcript]')
  if (transcript !== null) {
    const flow = flowElementOf(port)
    const status = turnStatusOf(port)
    const entry: SurfaceCacheRecord = {
      flow,
      childCount: flow?.children.length ?? 0,
      firstElement: flow?.firstElementChild ?? null,
      lastElement: flow?.lastElementChild ?? null,
      surfaces: [transcript],
      status,
      revision: portRevisions.get(port) ?? 0,
      structureObserver: watchSurfaceStructure(port, flow),
    }
    surfaceCache.set(port, entry)
    return entry.surfaces
  }

  const anchored = [...port.querySelectorAll<HTMLElement>('[data-chat-anchor-key]')]
    .filter(row => row.parentElement?.closest('[data-chat-anchor-key]') === null)
  const flow = port.querySelector<HTMLElement>('[data-chat-flow]')
  if (flow === null) return anchored
  const status = turnStatusOf(port)
  const anchoredSet = new Set(anchored)
  // 一次文档顺序遍历：一个带锚点的行，或一个自身不包含
  // 带锚点行的外来子节点（包裹真实行的包装器会使
  // 其中的行重复位移）。
  const surfaces = [...flow.children].filter((child): child is HTMLElement =>
    child instanceof HTMLElement
    && child !== status
    && (anchoredSet.has(child) || child.querySelector('[data-chat-anchor-key]') === null))

  const entry: SurfaceCacheRecord = {
    flow,
    childCount: flow.children.length,
    firstElement: flow.firstElementChild,
    lastElement: flow.lastElementChild,
    surfaces,
    status,
    revision: portRevisions.get(port) ?? 0,
    structureObserver: watchSurfaceStructure(port, flow),
  }
  surfaceCache.set(port, entry)
  return surfaces
}

function currentShiftOf(element: HTMLElement | null | undefined): number {
  if (!element || !element.style) return 0
  return Number(
    /translate3d\(0(?:px)?,\s*(-?[\d.]+)px,\s*0(?:px)?\)/.exec(element.style.transform)?.[1] ?? 0,
  )
}

/* surface 内打开的固定 tooltip（role="tooltip"）是唯一会让
 * 朴素 translate 在跟随位移期间使内容错位的原因：应用的
 * 变换会把 surface 变成 tooltip 的包含块，并
 * 将气泡拖离其锚点。与其每帧重新推导视口
 * 坐标（一个需要四次后续修复的脆弱引擎），不如
 * 在 tooltip 打开时保持受影响的 surface 不应用变换。
 * tooltip 仅在 hover 期间存在于 DOM，因此瞬时的未位移行
 * 对读者不可见，并匹配 0.4.0 版本的释放手感；一旦
 * 它关闭，位移会在下一帧恢复。 */

function setDirectShift(element: HTMLElement, px: number): void {
  if (Math.abs(px) > 0.01) {
    if (
      Math.abs(currentShiftOf(element) - px) <= 0.01
      && element.style.willChange === 'transform'
      && element.style.clipPath === ''
    ) return
    element.style.transform = `translate3d(0, ${px}px, 0)`
    element.style.willChange = 'transform'
  } else {
    if (element.style.transform === '' && element.style.willChange === '' && element.style.clipPath === '') return
    element.style.transform = ''
    element.style.willChange = ''
  }
  element.style.clipPath = ''
}

function setShift(element: HTMLElement, px: number): void {
  // 保护：当打开的固定 tooltip 位于 surface 上时，保持其
  // 不应用变换（见上方注释）。当位移为零时 tooltip 无法
  // 脱离，因此完全跳过子树扫描，保持快路径。
  if (Math.abs(px) > 0.01 && element.querySelector('[role="tooltip"]') !== null) {
    setDirectShift(element, 0)
    return
  }
  setDirectShift(element, px)
}

/**
 * 补偿位移只需绘制到可见处：读者正在观察的
 * 尾部。该窗口以上的行在视口外数千像素，
 * 因此它们的变换不会改变任何像素——但过去每一行都
 * 携带 `will-change: transform`，这会将整个对话
 * 提升为合成层。在 1200 行 harness 上，那是 1200 层和约 14ms
 * 加到每个流式帧上（平均 7.0ms -> 20.7ms），并随对话长度
 * 线性增长：长对话出现的掉帧。遍历
 * 受其测量的高度约束，因此一帧的成本是可见行数，
 * 而不是对话记录长度。
 */
const FOLLOW_SHIFT_WINDOW_MAX_ROWS = 80
const FOLLOW_SHIFT_WINDOW_VIEWPORT_FACTOR = 1.5
/** 当前承载变换及其层提示的 surface，按端口记录。 */
const followShiftWindows = new WeakMap<HTMLElement, HTMLElement[]>()

function shiftWindowOf(port: HTMLElement, surfaces: readonly HTMLElement[]): HTMLElement[] {
  const viewport = port.clientHeight
  // 无可测量 scrollport（jsdom、分离的对话记录）：保留有界
  // 尾部集合，使“位移行携带提示”对 fixture 仍成立。
  if (!Number.isFinite(viewport) || viewport <= 0) {
    return surfaces.slice(-FOLLOW_SHIFT_WINDOW_MAX_ROWS)
  }
  const budget = viewport * FOLLOW_SHIFT_WINDOW_VIEWPORT_FACTOR
  const window: HTMLElement[] = []
  let covered = 0
  for (let index = surfaces.length - 1; index >= 0; index -= 1) {
    if (window.length >= FOLLOW_SHIFT_WINDOW_MAX_ROWS) break
    const surface = surfaces[index]!
    window.push(surface)
    covered += Math.max(0, surface.getBoundingClientRect().height)
    if (covered >= budget) break
  }
  window.reverse()
  return window
}

/**
 * 将 `shift` 绘制到可见尾部，并从刚离开窗口的行上
 * 移除变换。两个方向都跟随被跟踪窗口，因此一帧只触及
 * 移动的行，而不是对话中的每一行。
 * 滚回视口的行会在该帧重新位移，释放路径仍会
 * 遍历每个 surface，因此没有任何内容残留位移。
 */
function applyShiftWindow(port: HTMLElement, surfaces: readonly HTMLElement[], shift: number): void {
  const next = shiftWindowOf(port, surfaces)
  const nextSet = new Set(next)
  const previous = followShiftWindows.get(port)
  if (previous !== undefined) {
    for (const surface of previous) {
      if (!nextSet.has(surface)) setShift(surface, 0)
    }
  }
  for (const surface of next) setShift(surface, shift)
  followShiftWindows.set(port, next)
}

function turnStatusOf(port: HTMLElement): HTMLElement | null {
  return port.querySelector<HTMLElement>(
    // dsh 0.2.x 用 RunningStatus 替换了每轮 status 行——
    // whale tail 行 `[data-chat-running]`，是整个运行会话期间
    // flow 列的持久末子节点。其内部 `role="status"`
    // span 是视觉隐藏的，且不是直接 flow 子节点，因此旧
    // selector 会错过它，所有 status 感知路径（位移排除、
    // runway 承载、paint 上限、卸载补偿、完成
    // 级联）在 0.2.x 上都会静默失效。
    '[data-chat-turn-status], [data-chat-flow] > [role="status"], [data-chat-flow] > [data-chat-running]',
  )
}

/**
 * 底部锚定的 host（ChatView 用 `justify-content:
 * flex-end` 打包 flow）会把每次溢出前的增长转换为整个列的
 * 瞬间上移步进——一行落地，屏幕上所有内容上跳一个
 * 行高。任何滚动域引擎都无法平滑它，因为
 * 当 host 余量吸收增长时，`scrollHeight` 不会移动。
 *
 * 改为让 flow 拥有 `min-height` 来移除余量：列
 * 始终填满 scrollport，内容在可见处向下增长，
 * 真实溢出——弹簧确实能建模——从第一条折行
 * 就开始。该样式由页面 realm 注册表拥有，使
 * 重新注入的 bundle 采用它而不是与之对抗。
 *
 * 填充目标是可见的 client box，而不是原始 `clientHeight`。
 * 强制 `min-height: clientHeight` 会按 scroller 在 flow 之外
 * 持有的内容（自身的 padding-bottom、相邻 chrome）膨胀
 * `scrollHeight`；短内容时，引擎会看到一个等于该 padding 的
 * 幻影 floor，并将对话向上滚动——顶部边缘移出屏幕，
 * 而空白 padding 留在底部。过冲按端口测量一次
 * 并减去，因此短内容达到 `scrollHeight == clientHeight`，
 * floor 恰好为零。
 */
interface FollowFlowFill {
  readonly element: HTMLElement
  readonly original: string
  /** 由 flow 上方 padding/chrome 占用的 scroller 高度，单位 px。 */
  readonly overshootPx: number
}
const FOLLOW_FLOW_FILL_SYMBOL = Symbol.for('dsh-smooth-stream.follow-flow-fill')
const followFlowFillHost = globalThis as typeof globalThis & {
  [key: symbol]: WeakMap<HTMLElement, FollowFlowFill> | undefined
}
const followFlowFills = followFlowFillHost[FOLLOW_FLOW_FILL_SYMBOL]
  ?? new WeakMap<HTMLElement, FollowFlowFill>()
followFlowFillHost[FOLLOW_FLOW_FILL_SYMBOL] = followFlowFills
const FOLLOW_FLOW_FILL_USERS_SYMBOL = Symbol.for('dsh-smooth-stream.follow-flow-fill-users')
const followFlowFillUsersHost = globalThis as typeof globalThis & {
  [key: symbol]: WeakMap<HTMLElement, number> | undefined
}
const followFlowFillUsers = followFlowFillUsersHost[FOLLOW_FLOW_FILL_USERS_SYMBOL]
  ?? new WeakMap<HTMLElement, number>()
followFlowFillUsersHost[FOLLOW_FLOW_FILL_USERS_SYMBOL] = followFlowFillUsers

function flowElementOf(port: HTMLElement): HTMLElement | null {
  return port.querySelector<HTMLElement>('[data-chat-transcript]')
    ?? port.querySelector<HTMLElement>('[data-chat-flow]')
}

/** 在行替换期间将完成 padding 保留在稳定的 flow 包装器上。 */
function flowPadElementOf(port: HTMLElement): HTMLElement | null {
  return port.querySelector<HTMLElement>('[data-chat-flow]') ?? flowElementOf(port)
}

function ensureFlowFillsPort(port: HTMLElement): void {
  const element = flowElementOf(port)
  const owned = followFlowFills.get(port)
  if (element === null) {
    if (owned !== undefined) restoreFlowFill(port)
    return
  }
  const client = Math.max(0, port.clientHeight)
  let overshoot = owned?.overshootPx
  if (overshoot === undefined) {
    // 按端口测量一次：施加完整填充，读取 scrollHeight 的
    // 超出量（scroller padding / chrome），然后恢复自然状态。
    const pendingOriginal = element.style.minHeight
    element.style.minHeight = `${client}px`
    overshoot = Math.max(0, port.scrollHeight - client)
    element.style.minHeight = pendingOriginal
    if (owned !== undefined) restoreFlowFill(port)
  }
  const target = `${Math.max(0, client - overshoot)}px`
  if (owned !== undefined) {
    if (owned.element === element && owned.overshootPx === overshoot && element.style.minHeight === target) return
    restoreFlowFill(port)
  }
  const original = element.style.minHeight
  element.style.minHeight = target
  followFlowFills.set(port, { element, original, overshootPx: overshoot })
}

function restoreFlowFill(port: HTMLElement): void {
  const owned = followFlowFills.get(port)
  if (owned === undefined) return
  owned.element.style.minHeight = owned.original
  followFlowFills.delete(port)
}

/** 一个新挂载的 Chat 行提交的高度，包括其 flex gap。 */
function entranceExtentOf(root: HTMLElement): number {
  const row = root.closest<HTMLElement>('[data-chat-flow-key]') ?? root
  const rect = row.getBoundingClientRect()
  const height = Math.max(0, rect.height, rect.bottom - rect.top, row.offsetHeight)
  let previous = row.previousElementSibling
  while (previous instanceof HTMLElement) {
    const previousRect = previous.getBoundingClientRect()
    if (previousRect.height > 0 || previousRect.bottom > previousRect.top) {
      return Math.max(height, rect.bottom - previousRect.bottom)
    }
    previous = previous.previousElementSibling
  }
  return height
}

interface FollowRunway {
  readonly element: HTMLElement
  readonly offset: number
  readonly original: string
  readonly property: 'marginBottom' | 'marginTop'
  readonly requestedPx: number
  readonly normalizedLegacy?: boolean
}

/**
 * 插件可在不替换会话 DOM 的情况下重新注入。将
 * runway 所有权保留在页面 realm 中，使新 bundle 采用现有
 * margin，而不是将其视作 host layout 并再加 48px。
 */
const FOLLOW_RUNWAYS_SYMBOL = Symbol.for('dsh-smooth-stream.follow-runways')
const followRunwayRegistry = globalThis as typeof globalThis & {
  [key: symbol]: WeakMap<HTMLElement, FollowRunway> | undefined
}
const followRunways = followRunwayRegistry[FOLLOW_RUNWAYS_SYMBOL]
  ?? new WeakMap<HTMLElement, FollowRunway>()
followRunwayRegistry[FOLLOW_RUNWAYS_SYMBOL] = followRunways

interface FollowPaintLimit {
  readonly clientHeight: number
  readonly limit: number
  readonly measuredAtMs: number
  readonly composer: HTMLElement | null
  readonly status: HTMLElement | null
  readonly surface: HTMLElement | undefined
}

/**
 * 一次 rect 读取可能强制 layout flush。在 floor 处，flow 底部位于
 * scrollport 底部，因此内容流式输出时，paint 限制（chrome 顶部
 * 减去 flow 底部）是恒定的；它只在视口或
 * 会话 chrome 变化时真正改变。因此测得的限制在此时间段内
 * 保持可信，即使 contentHeight 增长，普通字形帧也永远不必支付
 * 一次强制 layout。
 */
export const FOLLOW_PAINT_LIMIT_TTL_MS = 250

const followPaintLimits = new WeakMap<HTMLElement, FollowPaintLimit>()
const followHadChrome = new WeakSet<HTMLElement>()
/** 本轮期间存在的 status 行会使其移除成为 host 级联。 */
const followHadStatus = new WeakSet<HTMLElement>()
/** 每个端口的最后绘制位移，用于将一次换行的一行步进分散到多帧。 */
const followLastShiftPx = new WeakMap<HTMLElement, number>()
/** 每个端口的最后沉降 floor，用于按范围收缩调整位移衰减约束。 */
const followLastFloorPx = new WeakMap<HTMLElement, number>()
/**
 * 每个端口的屏幕空间完成锚点，由每个跟随器分支和
 * 沉降循环共享。按分支闭包会使保护在完成级联期间
 * 不一致：block 分支在轮次中途移交主导权，每个新
 * 沉降循环在已跳变的位置重新播种自己的基线，级联的
 * 单帧钳制跳变被未补偿地绘制。每端口一个基线
 * 也使并发保护幂等——谁先补偿谁就
 * 恢复锚点，因此第二次测量读到约 0，不会授予任何东西。
 *
 * 锚点是阅读表面（当前轮的 assistant 行），而不是
 * 最底部的位移表面：级联会在列底部挂载/卸载行
 * （process/tail 挂载、status 替换），这会在保护中途切换
 * `at(-1)` 的身份。跨该切换测量会把新挂载的
 * 尾部行读作 >1000px 的“内容下移”推挤，并淹没
 * pad，而阅读表面的真实钳制跳变得不到补偿。
 */
interface FollowGuardAnchor {
  readonly element: HTMLElement
  /** 保持的视口顶部——读者应持续看到的位置。 */
  readonly top: number
  /** flow 子节点索引，用于区分原地替换与新轮次。 */
  readonly index: number
  /** 存储时的滚动几何，用于识别范围中性的滚动。 */
  readonly scrollTop: number
  readonly scrollHeight: number
  /**
   * 存储时的合成器位移和拥有的 pad。引擎通过两条通道在
   * 保护遍历之间移动渲染锚点——位移滑行（揭示衰减：
   * renderedΔ = −shiftΔ）和 pad 退场（floor 随 pad 下沉且
   * 固定跟随：renderedΔ = −padΔ）。只有超出两者的
   * 增量才是值得补偿的 host 运动。
   */
  readonly shift: number
  readonly pad: number
}
const followGuardAnchors = new WeakMap<HTMLElement, FollowGuardAnchor>()
/**
 * 其完成沉降循环拥有跟随的端口。沉降会排空
 * 揭示、退场 pad 并守护级联；结束该轮次的替换会在同一帧簇中
 * 重新挂载跟随器分支；新挂载的分支
 * 会以更高 generation 初始化，否则会窃取
 * 正在排空的端口——它的 observer 会错过级联变更（事后
 * 才武装），其状态初始化会重新物化引擎空间。
 * 所有权仅在沉降完成、读者做手势，
 * 或真正的新轮次到来（自交接以来加入了用户行）时释放。
 */
const followCompletionSettle = new WeakSet<HTMLElement>()
/** 交接时的用户行数，用于上方的新轮次检查。 */
const followCompletionSettleRows = new WeakMap<HTMLElement, number>()

interface UserRowCountCache {
  observer: MutationObserver
  dirty: boolean
  count: number
}
const userRowCounts = new WeakMap<HTMLElement, UserRowCountCache>()

/** flow 下方的用户行数；当 host 未用
 *  `data-chat-flow-kind` 标记行时返回 -1（引擎自身的审计 bench）：新轮次
 *  检查在那里不受支持，所有权保护必须保持关闭。
 *  @internal 导出以便针对性热路径回归测试。 */
export function countUserRows(port: HTMLElement): number {
  const flow = flowElementOf(port)
  if (flow === null) return -1
  let cached = userRowCounts.get(flow)
  if (cached === undefined) {
    const invalidate = (records: MutationRecord[]): void => {
      if (records.some(record => record.type === 'childList'
        ? record.target === flow
        : record.target.parentNode === flow)) cached!.dirty = true
    }
    const observer = new MutationObserver(invalidate)
    cached = { observer, dirty: true, count: -1 }
    userRowCounts.set(flow, cached)
    // 观察 kind 编辑以及同数量行替换。深层文本
    // 提交不会改变计数；忽略其 child-list 记录。
    observer.observe(flow, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-chat-flow-kind'],
    })
  }
  // 一帧可能在 observer 投递前运行。绝不要对新追加的
  // 用户行（或同步的 session/行替换）复用过期计数。
  for (const record of cached.observer.takeRecords()) {
    if (record.type === 'childList' ? record.target === flow : record.target.parentNode === flow) {
      cached.dirty = true
      break
    }
  }
  if (!cached.dirty) return cached.count
  let count = 0
  let sawKind = false
  for (const child of flow.children) {
    if (!(child instanceof HTMLElement)) continue
    const kind = child.getAttribute('data-chat-flow-kind')
    if (kind !== null) sawKind = true
    if (kind === 'user') count++
  }
  cached.count = sawKind ? count : -1
  cached.dirty = false
  return cached.count
}

/** 当此端口的完成沉降拥有跟随，且自交接以来
 *  没有新轮次到来时为 true。 */
function completionSettleGuardsPort(port: HTMLElement): boolean {
  if (!followCompletionSettle.has(port)) return false
  const baseline = followCompletionSettleRows.get(port) ?? -1
  const current = countUserRows(port)
  return baseline >= 0 && current >= 0 && current <= baseline
}
/**
 * 其完成沉降循环拥有跟随的端口。沉降循环会排空、
 * 退场 pad 并守护级联；在此设置期间以 `active === false`
 * （已沉降侧的静态分支在正是替换帧中挂载）初始化的分支
 * 绝不能夺取主导权——替换会重新渲染节点视图，
 * 新分支否则会在排空过程中以
 * `reservePx = ownedBottomSpace`（即 pad！）窃取端口，
 * 通过 applyVisual 重新物化等量 runway，
 * 双重计算范围，并在窗口剩余时间内对抗沉降自身的
 * 守护。流式分支（active === true，下一轮）仍会正常接管，沉降则让出。
 */

function readingAnchorOf(port: HTMLElement): { anchor: HTMLElement; index: number } | null {
  const flow = flowElementOf(port)
  if (flow === null) return null
  // 锚点是最后一个 assistant（或带 think）行，因此从
  // 尾部向前走，并在第一次命中时停止。它所取代的前向扫描
  // 会在跟随的每一帧用 `child.querySelector('[data-variant="think"]')`
  // 探测对话的每一行——1200 行 harness 上每帧 1200 次 DOM 查询，
  // 这是流式 CPU profile 中最大的单项开销（占帧的 15%），
  // 而答案几乎总是最后一行。
  const children = flow.children
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]
    if (!(child instanceof HTMLElement)) continue
    if (child.getAttribute('data-chat-flow-kind') === 'assistant'
      || child.querySelector('[data-variant="think"]') !== null) return { anchor: child, index }
  }
  const anchor = shiftSurfacesOf(port).at(-1)
  if (anchor === undefined) return null
  // 无标签的审计 flow 可能回退到对话记录包装器，而不是
  // 直接子节点。在这种情况下保留旧的 indexOf 结果（-1）。
  for (let index = children.length - 1; index >= 0; index -= 1) {
    if (children[index] === anchor) return { anchor, index }
  }
  return { anchor, index: -1 }
}

/**
 * 测量阅读表面自上次保护遍历以来的屏幕位移。
 * 当尚无可以比较的内容（首次观测），或锚点以
 * 并非原地 live→settled 替换的方式改变身份时
 * （新轮次的行加入——没有发生跳变，重新播种），返回 null。
 * 补偿点必须通过 `holdGuardAnchor` 存储补偿后的
 * 保持位置，否则保护会把自身的
 * 修正读成新的跳变并振荡。
 * @internal 导出以便针对性热路径回归测试。
 */
export function measureReadingAnchor(port: HTMLElement): { anchor: HTMLElement; index: number; top: number; delta: number } | null {
  const reading = readingAnchorOf(port)
  if (reading === null) {
    followGuardAnchors.delete(port)
    return null
  }
  // 尾部遍历已经知道槽位：在此复制并搜索完整
  // 历史会让每个 leader 帧变成 O(history)，即使锚点在尾部。
  const { anchor, index } = reading
  const rect = anchor.getBoundingClientRect()
  // 不可测量的几何（jsdom 的零 rect、分离的行）：屏幕空间
  // 比较没有意义——绝不要用它播种或补偿。
  if (!(rect.width > 0 || rect.height > 0)) return null
  const top = rect.top
  const shift = currentShiftOf(anchor)
  const pad = flowPadOf(port)
  const scrollTop = port.scrollTop
  const scrollHeight = port.scrollHeight
  const stored = followGuardAnchors.get(port)
  if (stored === undefined) {
    followGuardAnchors.set(port, { element: anchor, top, index, shift, pad, scrollTop, scrollHeight })
    return null
  }
  // host 的 bottom-follow 写入不是 layout 推挤。范围不变时，
  // scrollTop 变化只移动整个视口；为此授予 pad 会
  // 制造空白，然后还需要第二次“退场”运动。
  // 重建两个账本，让写入方保留其滚动位置。
  if (
    Math.abs(scrollHeight - stored.scrollHeight) <= 0.5
    && Math.abs(scrollTop - stored.scrollTop) > 0.5
  ) {
    followScrollLedgers.set(port, scrollTop)
    followGuardAnchors.set(port, { element: anchor, top, index, shift, pad, scrollTop, scrollHeight })
    return null
  }
  // 仅 host 引起的运动：引擎自身的位移滑行和 floor 变化
  // 会相互抵消（renderedΔ = topΔ + scrollΔ − shiftΔ + padΔ）。
  const scrollDelta = scrollTop - stored.scrollTop
  const delta = (top - stored.top) + scrollDelta - (shift - stored.shift) + (pad - stored.pad)
  if (stored.element === anchor) {
    // 在每次测量时把基线刷新到当前渲染位置：
    // 在保护遍历之间，视口会合理移动
    // （流式固定、揭示滑行），过期基线会把
    // 累积运动读成下一次提交时的巨大 host 跳变。
    followGuardAnchors.set(port, { element: anchor, top, index, shift, pad, scrollTop, scrollHeight })
    return { anchor, index, top, delta }
  }
  // 身份改变。原地替换（槽位相同、旧节点已分离）
  // 是 live→settled 替换：通过将阅读表面保持在
  // 替换前视口位置来桥接它。其他情况（下一轮的行
  // 从下方加入、会话替换）都是新 layout——重新播种，绝不保持。
  if (!stored.element.isConnected && stored.index === index) {
    return { anchor, index, top, delta }
  }
  followGuardAnchors.set(port, { element: anchor, top, index, shift, pad, scrollTop, scrollHeight })
  return null
}

/** 在修正后记录读者应持续看到的位置。 */
function holdGuardAnchor(
  port: HTMLElement,
  measured: { anchor: HTMLElement; index: number },
  heldTop: number,
): void {
  followGuardAnchors.set(port, {
    element: measured.anchor,
    index: measured.index,
    top: heldTop,
    shift: currentShiftOf(measured.anchor),
    pad: flowPadOf(port),
    scrollTop: port.scrollTop,
    scrollHeight: port.scrollHeight,
  })
}
/** 每个端口最后看到的 runway 偏移，用于在 margin 尺寸变化时重建范围。 */
const followRunwayOffsetHistory = new WeakMap<HTMLElement, number>()
/** 每个端口最后观测到的滚动 floor，用于 slack→overflow runway 重测。 */
const followFloorHistory = new WeakMap<HTMLElement, number>()
/** 一次性标志：过渡帧必须将完整 runway 作为基线绘制。 */
const followSlackTransition = new WeakSet<HTMLElement>()

/**
 * 完成沉降在 status 行下方留下的底部 padding。沉降
 * 通过将拥有的 runway 从 status 的顶部 margin（可见预留
 * 间隙）移动到 flow 的底部 padding（chrome 下方空间）来退场它：
 * 滚动范围保持不变，因此 floor——以及固定的
 * scrollTop 和每个内容像素——永不移动，同时 status 向上滑行
 * 与最后一行相接。pad 会被 `ensureRunway` 回收进下一流的
 * runway，因此完成不会累积死空间。
 */
interface FollowSettlePad {
  readonly element: HTMLElement
  readonly original: string
  readonly px: number
}
const followSettlePads = new WeakMap<HTMLElement, FollowSettlePad>()

/**
 * 已退场的跟随器空间作为 `padding-bottom` 存在于 FLOW 元素上——这是
 * 引擎已经拥有样式（flow-fill min-height）且 host 从不重写的
 * 唯一节点。Host 完成提交经常替换行元素
 * （live→settled 替换重新键控 assistant 行，status 行卸载），
 * 写在这些行上的任何引擎空间都会随它们消亡，使 floor 下沉
 * 并让固定对话记录猛跳一帧。flow 会存活。
 */
function flowPadOf(port: HTMLElement): number {
  return followSettlePads.get(port)?.px ?? 0
}
/**
 * 在失去的范围被重新打开为 pad 后，注册表条目若其元素
 * 不再连接，则声称的范围已不存在；删除它，使下一次
 * `ensureRunway` 重新测量，而不是重复计算。
 */
function pruneDeadRunway(port: HTMLElement): boolean {
  const runway = followRunways.get(port)
  if (runway !== undefined && !runway.element.isConnected) {
    restoreRunway(port)
    return true
  }
  return false
}

function setFlowPad(port: HTMLElement, px: number): void {
  const flow = flowPadElementOf(port)
  if (flow === null) return
  const existing = followSettlePads.get(port)
  const original = existing?.original ?? flow.style.paddingBottom
  if (px <= FOLLOW_SETTLE_EPSILON_PX) {
    if (existing !== undefined) {
      flow.style.paddingBottom = existing.original
      followSettlePads.delete(port)
    }
    return
  }
  flow.style.paddingBottom = original === ''
    ? `${px}px`
    : `calc(${original} + ${px}px)`
  followSettlePads.set(port, { element: flow, original, px })
}

/** 跟随器在内容下方拥有的范围：实时 runway margin 加上
 *  已退场的完成 pad。采用时，pad 会在同一帧、paint 前
 *  回收到新的预留中，因此 floor 永不跳变。 */
function ownedBottomSpaceOf(port: HTMLElement): number {
  return runwayOffsetOf(port) + flowPadOf(port)
}

/**
 * 完成窗口诊断。当跟随器移交到其沉降循环时武装；
 * 窗口内的每个引擎决策和每个外部写入的滚动
 * 位置都会打印一行紧凑的 console 日志，使实时
 * host 会话无需调试器即可与实验环境对比。
 */
let followTraceUntilMs = 0
function traceActive(): boolean {
  // 完成/收尾路径会自动武装短 trace 窗口。保留
  // 已发布 bundle 中的代码路径，但除非用户明确开启
  // 渲染诊断，否则不要发出 console 噪声。
  return debugRuntime.isEnabled() && performance.now() < followTraceUntilMs
}
function followTrace(event: string, detail: Record<string, number | string | boolean>): void {
  if (!traceActive()) return
  console.log(`[dsh-follow] ${event}`, JSON.stringify(detail))
}
/**
 * 每个端口在上一测量帧观测到的滚动长度。完成
 * 交接使用该增量，从页面实际提交的几何中播种增长
 * credit，而不是假设完整 runway 已经赚取。
 */
const followObservedContentHeight = new WeakMap<HTMLElement, number>()

/** 本次提交增加的增长，按 `applyVisual` 的最后测量。 */
function environmentCommitGrowthPx(port: HTMLElement): number {
  const previous = followObservedContentHeight.get(port)
  if (previous === undefined) return 0
  return Math.max(0, port.scrollHeight - previous)
}

function hostShOf(port: HTMLElement): number {
  return port.scrollHeight
}

/**
 * smoother 仍欠的揭示字符数，读取自 smoother 每帧
 * 发布的 stream 账本。只有与 `producerComplete` 一起
 * 才有意义：producer 运行时非零 backlog 是普通流式输出，
 * 它停止后相同 backlog 表示 `terminal-drain` 阶段。
 */
let followRemainingRevealChars = 0
function refreshTerminalRevealLedger(): { producerComplete: boolean; drain: boolean } {
  const stream = readNewestStreamMetric()
  followRemainingRevealChars = stream?.backlog ?? 0
  return {
    producerComplete: stream?.producerComplete ?? false,
    drain: (stream?.producerComplete ?? false) && (stream?.backlog ?? 0) > 0,
  }
}

/**
 * 仅用于诊断的屏幕空间阅读锚点增量。由 debug
 * runtime 门控，使生产热路径不付出任何成本；它复用共享的
 * `measureReadingAnchor` 账本，该账本已排除引擎自身的滑行，
 * 只报告跟随器未产生的运动。
 */
function measureAnchorDeltaForTelemetry(port: HTMLElement): number | null {
  if (!debugRuntime.isEnabled()) return null
  return measureReadingAnchor(port)?.delta ?? null
}

function invalidatePaintLimit(port: HTMLElement): void {
  followPaintLimits.delete(port)
}

interface FollowMotionState {
  readonly capacityPx: number
  readonly constrained: boolean
  readonly extent: number
  readonly lagPx: number
  readonly reservePx: number
  readonly velocityPxPerSec: number
  /** 本帧的终端跟随阶段（见 `FollowTerminalPhase`）。 */
  readonly terminalPhase?: FollowTerminalPhase
  /** 最后一次 `applyVisual` 写入的、由引擎拥有的底部 margin。 */
  readonly runwayPx?: number
  /** 上次 `applyVisual` 的 `runwayOffset - visibleReserve`。 */
  readonly baselineShiftPx?: number
  /** 本帧测得的屏幕空间阅读锚点增量（可用时）。 */
  readonly anchorDeltaPx?: number | null
  /** producer 已停止时仍排队的揭示字符数。 */
  readonly remainingRevealChars?: number
}

/**
 * 终端跟随阶段账本。`terminal-drain`（producer 已停止，揭示
 * 队列仍欠文本）和 `host-cascade`（host 正在替换 status 行、
 * 折叠 Think、挂载尾部）需要相反的修正：drain 只能
 * 继续向上靠近自然 floor，而级联可能需要临时
 * credit 来保持阅读锚点。将它们保存在一个可读
 * 字段中，才能使沉降路径不再把普通完成视为
 * 敌对的 host 事务。
 */
const followTerminalPhases = new WeakMap<HTMLElement, FollowTerminalPhase>()

/**
 * 每个端口的实测终端预算：producer 已停止且揭示工作仍在
 * 排空时，此端口允许保留的自有底部
 * 空间。它从真实测量播种（已拥有的偏移加上上次提交
 * 实际增加的长度），之后只能收缩——会增长
 * 的预算会在回复下方重新打开推测性空白，而这正是
 * 终端阶段要移除的“抬升”。
 */
const followTerminalBudgets = new WeakMap<HTMLElement, number>()

/**
 * 完成增长 CREDIT。读者在完成窗口实际获得的
 * floor 增长像素，可用于为位移上升提供额度。
 *
 * 这是账本而非每帧钳制，因为增长和匹配的
 * 位移上升不必落在同一帧：最终追加覆盖多次折行的
 * 完成会在两到三帧内提交其增长，而只与
 * 上一帧增长比较的钳制无法跨过该间隙累积任何
 * 额度。未覆盖的剩余量随后没有合法方式上升，
 * 于是作为真实偏移存活，并在之后由 pad 退场释放——
 * 这正是该 credit 要防止的可见“先释放再返回”。Credit
 * 仍受读者实际获得的增长约束，因此上升永远不能
 * 制造并非来自内容的运动。
 */
const followCompletionGrowthCredit = new WeakMap<HTMLElement, number>()

/** 一帧可从已存入的完成 credit 中资助的最大位移上升。 */
export const FOLLOW_COMPLETION_CREDIT_MAX_STEP_PX = 24

/** 逻辑位置和速度在 React 所有者交接和完成过程中存活。 */
const followMotionStates = new WeakMap<HTMLElement, FollowMotionState>()

/**
 * 必须在所有权交接后存活的读者释放记录。跟随器
 * 在流结束时关闭（finish/drain 分支切换、行生命周期翻转）会销毁
 * 持有 `following = false` 的闭包，接管的分支否则
 * 会把保持的视口读作“位于底部”，并硬吸附到
 * floor。存在于此 map 中意味着读者离开 floor 的取消固定
 * 仍然有效；当跟随器重新固定在 floor 时清除。
 */
interface FollowReaderHold {
  readonly atMs: number
}
const followReaderHolds = new WeakMap<HTMLElement, FollowReaderHold>()

/**
 * 提交时修正通道。在某帧 ResizeObserver 投递之后
 * 落地的揭示提交，否则会绘制一个中间帧——
 * 内容已增长，scrollTop/transform 尚未补偿——直到
 * 下一 tick 才修复。揭示分支在提交后立即调用 {@link notifyFollowCommit}，
 * 领先跟随器在同一任务中重新运行其几何，
 * 因此中间状态永远不会到达 paint。
 */
const followCommitListeners = new WeakMap<HTMLElement, Set<() => void>>()

export function notifyFollowCommit(fromInsidePort: HTMLElement | null): void {
  if (fromInsidePort === null) return
  const port = fromInsidePort.closest<HTMLElement>('[data-conversation-scroll]')
  const listeners = port === null ? undefined : followCommitListeners.get(port)
  if (listeners === undefined) return
  for (const listener of [...listeners]) listener()
}

function subscribeFollowCommit(port: HTMLElement, fn: () => void): () => void {
  let listeners = followCommitListeners.get(port)
  if (listeners === undefined) {
    listeners = new Set()
    followCommitListeners.set(port, listeners)
  }
  listeners.add(fn)
  return () => { listeners!.delete(fn) }
}

export function restoreRunway(port: HTMLElement): void {
  const runway = followRunways.get(port)
  for (const surface of shiftSurfacesOf(port)) {
    if (surface !== runway?.element && isLegacyRunway(surface.style.marginBottom)) surface.style.marginBottom = ''
  }
  const status = turnStatusOf(port)
  if (status !== null && status !== runway?.element && isLegacyRunway(status.style.marginTop)) status.style.marginTop = ''
  if (runway !== undefined) {
    runway.element.style[runway.property] = runway.original
    followRunways.delete(port)
  }
  invalidatePaintLimit(port)
}

function isLegacyRunway(value: string): boolean {
  if (value === '') return false
  const terms = [...value.matchAll(/([\d.]+)px/g)]
  if (terms.length === 0 || value.replaceAll(/calc|px|[\d.+()\s]/g, '') !== '') return false
  const values = terms.map(([, raw]) => Number(raw))
  if (values.some(px => !Number.isFinite(px))) return false
  return [LEGACY_RUNWAY_PX, FOLLOW_STATUS_RUNWAY_PX].some(unit => values.every(px => (
    px >= unit && Math.abs(px % unit) <= Number.EPSILON
  )))
}

/** 移除 v0.3.3 及更早 bundle 写入的无主 runway 残留。 */
function migrateLegacyRunway(
  port: HTMLElement,
  surfaces: readonly HTMLElement[],
  status: HTMLElement | null,
  composer: HTMLElement | null,
): boolean {
  if (followRunways.has(port)) return false
  let migrated = false
  if (status !== null && isLegacyRunway(status.style.marginTop)) {
    // Harness TurnStatus 没有内联 margin；这里的精确 48px 倍数
    // 是旧 runway 写入器发出的值，包括重载累积。
    status.style.marginTop = ''
    migrated = true
  }
  const last = surfaces.at(-1)
  if (
    status === null
    && composer !== null
    && last !== undefined
    && isLegacyRunway(last.style.marginBottom)
  ) {
    // 没有 TurnStatus 时，旧写入器使用当前最终消息作为其
    // 完成 runway。将迁移限制在相同的目标拓扑。
    last.style.marginBottom = ''
    migrated = true
  }
  if (migrated) invalidatePaintLimit(port)
  return migrated
}

function ensureRunway(
  port: HTMLElement,
  surfaces: readonly HTMLElement[],
  runwayPx = FOLLOW_STATUS_RUNWAY_PX,
): void {
  const status = turnStatusOf(port)
  const composer = port.querySelector<HTMLElement>('[data-composer-seat]')
  // 在迁移前采用一个精确的当前 runway。更大的精确倍数
  // 是旧 bundle 的累积残留，必须剥离。
  if (status !== null && followRunways.get(port) === undefined) {
    const inlinePx = Number.parseFloat(status.style.marginTop ?? '') || 0
    if (Math.abs(inlinePx - FOLLOW_STATUS_RUNWAY_PX) <= 0.5) {
      followRunways.set(port, {
        element: status,
        offset: inlinePx,
        property: 'marginTop',
        original: '',
        requestedPx: inlinePx,
      })
      invalidatePaintLimit(port)
    }
  }
  const migratedLegacy = migrateLegacyRunway(port, surfaces, status, composer)
  // 只有当自然对话已经有滚动 floor 供其等量消息变换
  // 搭载时，runway 才有用。在此之前，
  // applyVisual 会让每个 surface 处于普通流中，因此添加 status margin
  // 会把整个 runway 暴露为短/早期 Think 下方的空白。
  const naturalHeight = Math.max(0, port.scrollHeight - runwayOffsetOf(port))
  const existing = followRunways.get(port)
  const requestedRunwayPx = migratedLegacy || existing?.normalizedLegacy === true
    ? FOLLOW_STATUS_RUNWAY_PX
    : runwayPx
  if (requestedRunwayPx <= 0 || port.clientHeight <= 0 || naturalHeight <= port.clientHeight) {
    restoreRunway(port)
    return
  }
  const target = status === null
    ? { element: composer === null ? undefined : surfaces.at(-1), property: 'marginBottom' as const }
    : { element: status, property: 'marginTop' as const }
  if (target.element === undefined) {
    restoreRunway(port)
    return
  }
  const element = target.element
  const current = followRunways.get(port)
  if (current?.element === element
    && current.property === target.property
    && current.requestedPx === requestedRunwayPx) return

  restoreRunway(port)
  const beforeHeight = port.scrollHeight
  const original = element.style[target.property]
  element.style[target.property] = original === ''
    ? `${requestedRunwayPx}px`
    : `calc(${original} + ${requestedRunwayPx}px)`
  const offset = Math.max(0, port.scrollHeight - beforeHeight)
  followRunways.set(port, {
    element,
    offset,
    property: target.property,
    original,
    requestedPx: requestedRunwayPx,
    normalizedLegacy: migratedLegacy || existing?.normalizedLegacy === true,
  })
  invalidatePaintLimit(port)
}

function runwayOffsetOf(port: HTMLElement): number {
  return followRunways.get(port)?.offset ?? 0
}

/**
 * 将拥有的 runway margin 移入持久 flow pad，而不改变
 * 滚动范围。返回从 margin 中移除的实际 layout 像素。
 */
function transferRunwayToFlowPad(port: HTMLElement, requestedPx: number): number {
  const runway = followRunways.get(port)
  if (runway === undefined || requestedPx <= 0 || !runway.element.isConnected) return 0
  const nextRequestedPx = Math.max(0, runway.requestedPx - requestedPx)
  const beforeOffset = runway.offset
  const beforeHeight = port.scrollHeight
  runway.element.style[runway.property] = nextRequestedPx <= FOLLOW_SETTLE_EPSILON_PX
    ? runway.original
    : runway.original === ''
      ? `${nextRequestedPx}px`
      : `calc(${runway.original} + ${nextRequestedPx}px)`
  const nextOffset = Math.max(0, beforeOffset + port.scrollHeight - beforeHeight)
  const transferredPx = Math.max(0, beforeOffset - nextOffset)
  if (nextRequestedPx <= FOLLOW_SETTLE_EPSILON_PX || nextOffset <= FOLLOW_SETTLE_EPSILON_PX) {
    followRunways.delete(port)
  } else {
    followRunways.set(port, {
      ...runway,
      offset: nextOffset,
      requestedPx: nextRequestedPx,
    })
  }
  if (transferredPx > 0) {
    setFlowPad(port, flowPadOf(port) + transferredPx)
    invalidatePaintLimit(port)
  }
  return transferredPx
}

/** 最后一条消息下方、固定会话 chrome 之前的可用 paint 空间。 */
function safeShiftLimit(
  port: HTMLElement,
  surfaces: readonly HTMLElement[],
): number {
  const last = surfaces.at(-1)
  if (last === undefined) return 0
  const status = turnStatusOf(port)
  const composer = port.querySelector<HTMLElement>('[data-composer-seat]')
  if (status !== null) followHadStatus.add(port)
  if (status !== null || composer !== null) followHadChrome.add(port)
  const cached = followPaintLimits.get(port)
  // 仅内容增长不会移动该限制（在 floor 处测量，flow 底部
  // 跟随 scrollport 底部），因此缓存可跨字形帧存活，
  // 只有 chrome/视口变化或 TTL 才强制重测。
  if (
    cached !== undefined
    && performance.now() - cached.measuredAtMs <= FOLLOW_PAINT_LIMIT_TTL_MS
    && cached.clientHeight === port.clientHeight
    && cached.surface === last
    && cached.status === status
    && cached.composer === composer
  ) return cached.limit
  const ceiling = [status, composer]
    .filter((element): element is HTMLElement => element !== null)
    .map(element => ({ element, rect: element.getBoundingClientRect() }))
    // 分离或尚未测量的 sticky seat 会返回全零 rect。
    // 它尚不能约束 paint；视口顶部的真实 seat 仍然
    // 有效，因为其底部仍低于顶部。
    .filter(({ rect }) => Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.bottom > rect.top)
    .sort((first, second) => first.rect.top - second.rect.top)[0]
  if (ceiling === undefined) {
    // 没有会话 chrome 意味着没有需要重叠的内容。如果 chrome 已
    // 挂载但尚未测量，只允许 runway 零点，
    // 直到 ResizeObserver 提供真实天花板。
    return status === null && composer === null
      ? followHadChrome.has(port) ? 0 : Number.POSITIVE_INFINITY
      : runwayOffsetOf(port)
  }
  const ceilingTop = ceiling.rect.top - currentShiftOf(ceiling.element)
  const naturalBottom = last.getBoundingClientRect().bottom - currentShiftOf(last)
  const limit = Math.max(0, ceilingTop - naturalBottom - FOLLOW_PAINT_GUARD_PX)
  followPaintLimits.set(port, {
    clientHeight: port.clientHeight,
    limit,
    measuredAtMs: performance.now(),
    composer,
    status,
    surface: last,
  })
  return limit
}

function setFollowScrollTop(port: HTMLElement, nextTop: number): void {
  const ledger = followScrollLedgers.get(port)
  // 先声明所有权，使同一任务中运行的 Host ResizeObserver
  // 看到所有者，而不是带着自己的 bottom-follow 竞争。
  if (port.getAttribute(FOLLOW_OWNED_ATTR) === null) {
    port.setAttribute(FOLLOW_OWNED_ATTR, 'active')
  }
  // 自上次写入后其他人写入了 scrollTop（host floor 吸附、
  // 浏览器钳制、读者）：将其暴露——host 自己的跟随控制器
  // 与此引擎之间的争斗是完成抖动的嫌疑点。
  if (ledger !== undefined && traceActive() && Math.abs(port.scrollTop - ledger) > 1) {
    followTrace('external-scroll', { from: Math.round(port.scrollTop), to: Math.round(nextTop), ledger: Math.round(ledger) })
  }
  if (Math.abs(port.scrollTop - nextTop) > 0.01) port.scrollTop = nextTop
  followScrollLedgers.set(port, port.scrollTop)
  const ownedTop = String(port.scrollTop)
  if (port.getAttribute(FOLLOW_OWNED_ATTR) !== ownedTop) {
    port.setAttribute(FOLLOW_OWNED_ATTR, ownedTop)
  }
}

/**
 * 此引擎上次写入或接受的 scrollTop，按端口记录。读者意图是
 * 来自该账本的真实上滚增量；固定时（在 composer 中输入）
 * 按键或触摸不得释放固定，因为已释放的固定
 * 在内容远离读者位置流式输出时永远无法重新获取。
 */
const followScrollLedgers = new WeakMap<HTMLElement, number>()
const followActivityAt = new WeakMap<HTMLElement, number>()
interface FollowScrollOwnership {
  /** 交接时的用户行数；更大的计数意味着真正的新轮次。 */
  readonly userRows: number
}
/**
 * 滚动所有权必须在跟随器分支重新挂载后存活。按闭包状态让
 * 新的文本/工具分支重置 strike 计数器，导致同一 host 写入
 * 持续触发另一次引擎写入，并反复绘制可见的上下争斗。
 */
const followHostScrollPorts = new WeakMap<HTMLElement, FollowScrollOwnership>()

/** 仅当新用户轮次真正开始时清除 host 所有权。 */
function resetHostScrollOwnershipForNewTurn(port: HTMLElement): void {
  const ownership = followHostScrollPorts.get(port)
  if (ownership === undefined) return
  const userRows = countUserRows(port)
  if (userRows >= 0 && userRows > ownership.userRows) followHostScrollPorts.delete(port)
}

/** 此端口是否在足够近的时间内被拥有，以识别正在关闭的尾行。 */
export function hasRecentConversationFollow(port: HTMLElement, windowMs = 250): boolean {
  const last = followActivityAt.get(port)
  return last !== undefined && performance.now() - last <= windowMs
}

function readerScrolledUp(port: HTMLElement): boolean {
  return port.scrollTop < (followScrollLedgers.get(port) ?? 0) - FOLLOW_UNPIN_GESTURE_PX
}

/**
 * 绘制有界视觉滞后并返回有效逻辑范围。
 *
 * 这是最终几何不变量，而不仅是动画偏好：
 * 任何超出到 status/composer chrome 真实间隙的滞后都会在同一
 * 帧内被追赶。把该超出量带入 `scrollTop` 会使对话记录
 * 移向固定 chrome，也会让 host 暴露 jump-to-bottom。
 */
function applyVisual(
  port: HTMLElement,
  animatedH: number,
  reservePx: number,
  velocityPxPerSec = 0,
  runwayPx = FOLLOW_STATUS_RUNWAY_PX,
  shiftCeilingPx = Number.POSITIVE_INFINITY,
  promoteAtRest = false,
  trajectoryShiftPx?: number,
  dtMs = 16.7,
  writeScrollTop = true,
): number {
  const surfaces = shiftSurfacesOf(port)
  ensureFlowFillsPort(port)
  void runwayPx
  // 一旦生产停止且没有 status 表面可供
  // 动画，唯一正确的目标是端口当前的自然 floor。
  // 将该计算与 DOM 测量保持在同一帧：移除
  // 拥有的 layout 空间，清除合成器偏移，测量得到的
  // scrollHeight，然后精确写入该 floor。终端 pad/transform
  // 组合会让可见位置依赖之后的退场过程，也是
  // 流结束回弹的来源。
  if (
    followTerminalPhases.get(port) === 'terminal-drain'
    && turnStatusOf(port) === null
    && !followHadStatus.has(port)
  ) {
    restoreRunway(port)
    setFlowPad(port, 0)
    const contentHeight = Math.max(0, port.scrollHeight)
    const floor = Math.max(0, contentHeight - port.clientHeight)
    if (port.style.overflowAnchor !== 'none') port.style.overflowAnchor = 'none'
    if (port.style.scrollBehavior !== 'auto') port.style.scrollBehavior = 'auto'
    if (writeScrollTop) setFollowScrollTop(port, floor)
    followRunwayOffsetHistory.set(port, 0)
    followObservedContentHeight.set(port, contentHeight)
    followLastFloorPx.set(port, floor)
    followLastShiftPx.set(port, 0)
    followMotionStates.set(port, {
      capacityPx: Number.POSITIVE_INFINITY,
      constrained: false,
      extent: contentHeight,
      lagPx: 0,
      reservePx: 0,
      velocityPxPerSec: 0,
      terminalPhase: 'terminal-drain',
      runwayPx: 0,
      baselineShiftPx: 0,
      anchorDeltaPx: measureAnchorDeltaForTelemetry(port),
      remainingRevealChars: followRemainingRevealChars,
    })
    applyShiftWindow(port, surfaces, 0)
    FrameCoordinator.forDocument().markLayoutDirty()
    return contentHeight
  }
  // 在列仍适配视口时添加的 runway 会被 host 的底部
  // 余量吸收：其测得偏移为零，但一旦真实溢出
  // 开始，同一 margin 会产生滚动长度。在读取任何几何
  // 之前检测该过渡，并重新添加 margin，使其
  // 存储偏移按真实溢出后的 layout 测量。
  {
    const preFloor = Math.max(0, port.scrollHeight - port.clientHeight)
    const lastFloorSeen = followFloorHistory.get(port)
    if (lastFloorSeen !== undefined && lastFloorSeen === 0 && preFloor > 0 && followRunways.has(port)) {
      const owned = followRunways.get(port)
      restoreRunway(port)
      ensureRunway(port, surfaces, owned?.requestedPx ?? runwayPx)
      // 本帧 margin 会物化为滚动长度并在同一次写入中
      // 落入 floor；将保持的预留作为基线绘制
      // 会使其像素在屏幕上未补偿。仅在这一帧
      // 将完整 runway 作为基线消耗。
      followSlackTransition.add(port)
    }
    if (preFloor !== lastFloorSeen) {
      followFloorHistory.set(port, preFloor)
      invalidatePaintLimit(port)
    }
  }
  // 终端预算上限。producer 已停止且揭示工作仍在排空时，
  // 拥有的 margin 会按实测预算保持，而不是固定的
  // 72px 流式 runway。该上限刻意作为实时预留的底线
  // （`Math.max(budget, reservePx)`）：预算只会
  // 比此端口已预留的空间更紧，因此永远不会
  // 造成 `reservePx > runwayOffset` 不匹配——该差异会重绘
  // 整条消息。它只会将 margin 收缩到预留已经到达的
  // 程度，正好是此完成已支付的空间。
  const effectiveRunwayPx = followTerminalPhases.has(port)
    ? Math.max(Math.min(FOLLOW_STATUS_RUNWAY_PX, followTerminalBudgets.get(port) ?? FOLLOW_STATUS_RUNWAY_PX), reservePx)
    : FOLLOW_STATUS_RUNWAY_PX
  ensureRunway(port, surfaces, effectiveRunwayPx)
  const contentHeight2 = Math.max(0, port.scrollHeight)
  const runwayOffset2 = runwayOffsetOf(port)
  // 将弹簧范围重建到当前偏移域。targetHeight
  // = contentHeight − offset 和 animatedH 位于同一空间；当
  // margin 增长时，targetHeight 会按偏移增长量下降，因此 animatedH
  // 必须同步下降，否则整个 req（绘制位移）会被释放为
  // 向上突变。将两者平移相同增量可使绘制
  // 位移保持不变。
  const prevOffset2 = followRunwayOffsetHistory.get(port)
  if (prevOffset2 !== undefined && runwayOffset2 !== prevOffset2) {
    animatedH = Math.max(0, animatedH - (runwayOffset2 - prevOffset2))
  }
  followRunwayOffsetHistory.set(port, runwayOffset2)
  const contentHeight = contentHeight2
  const runwayOffset = runwayOffset2
  followObservedContentHeight.set(port, contentHeight2)
  const targetHeight = Math.max(0, contentHeight - runwayOffset)
  const floor = Math.max(0, contentHeight - port.clientHeight)
  const extent = Math.min(targetHeight, Math.max(0, animatedH))
  if (port.style.overflowAnchor !== 'none') port.style.overflowAnchor = 'none'
  if (port.style.scrollBehavior !== 'auto') port.style.scrollBehavior = 'auto'
  if (floor <= 0) {
    followRunwayOffsetHistory.set(port, 0)
    if (writeScrollTop) setFollowScrollTop(port, 0)
    followMotionStates.set(port, {
      capacityPx: Number.POSITIVE_INFINITY,
      constrained: false,
      extent: targetHeight,
      lagPx: 0,
      reservePx: 0,
      velocityPxPerSec: 0,
    })
    applyShiftWindow(port, surfaces, 0)
    followLastShiftPx.set(port, 0)
    const status = turnStatusOf(port)
    if (status !== null) setShift(status, 0)
    return targetHeight
  }
  // 间隙属于我们将要绘制的位置。在旧
  // scrollTop 处测量会低估折行或大型工具提交后的空间。
  if (writeScrollTop) setFollowScrollTop(port, floor)
  // 可见滚动位置跟随弹簧的平滑范围，使每个新
  // 揭示行以连续速度接近，而不是把整个折行突变到
  // 一帧内（残留的“不丝滑”跳变）。`animatedH` 按
  // 弹簧的有界每帧步进推进；最新的 ≤ `visibleReserve` 行
  // 隐藏在折叠线以下的 runway 中，同时 `scrollTop` 向上滑行
  // 揭示它们。具体而言：`scrollTop = floor − min(requestedLag, reserve)`，
  // 因此快速输入时 scrollTop 最多落后 floor 一个 runway（≤ 2
  // 行），并以弹簧节奏平滑推进；输入停止且滞后
  // 耗尽时，scrollTop 收敛到 floor。下方的位移仍保持
  // 预留，因此不会出现每次折行的尾部跳变。
  const limit = safeShiftLimit(port, surfaces)
  followSlackTransition.delete(port)
  const visibleReserve = Math.min(runwayOffset, Math.max(0, reservePx))
  const baselineShift = runwayOffset - visibleReserve
  const requestedLag = Math.max(0, targetHeight - extent)
  // 稳态尾部固定：保持预测预留时，以等于预留的固定
  // 偏移绘制位移后的 surface，使最新
  // 揭示行以恒定视口位置运行，每次折行的揭示
  // 都落在该空间内的折叠线以下——而不是按衰减的
  // 每次揭示滞后平移整条消息（那会使最新行按揭示
  // 节奏上下移动 = 残留的“轻微回弹来回”抖动）。流式输出期间预留
  // 保持不变；只有它退场（进入/沉降）时，位移才随其
  // 滑行。弹簧仍会在折叠线以下闭合，backpressure
  // 读取未平移的 requestedLag，因此揭示节奏不变。
  const availableShift = Math.min(
    Math.max(0, limit),
    Math.max(0, shiftCeilingPx),
  )
  const motionShift = Math.min(
    trajectoryShiftPx ?? baselineShift + requestedLag,
    availableShift,
  )
  const idlePromotion = promoteAtRest && motionShift <= 0.01 && availableShift > 0 ? 0.1 : 0
  let shift = Math.max(motionShift, idlePromotion)
  const previousShift = followLastShiftPx.get(port)
  // 每帧衰减约束控制引擎自身的滑行（margin
  // 转移以远低于 8px/帧 的速度退场，因此限制器从不对其
  // 生效）。它绝不能限制引擎未选择的 floor 的补偿：
  // host 完成级联（think 自动折叠、status 替换）
  // 会在一帧内收缩范围数十 px，scrollTop 1:1 跟随
  // floor，而 8px/帧 的衰减上限会把未绘制的
  // 剩余量留在屏幕上——完成回弹（可见的 14-26px/帧 下沉）。
  // 按 floor 下降量放宽约束，使位移始终能重绘
  // 范围带走的部分；退场滑行不受影响，因为其
  // motionShift 从不移动。
  const previousFloor = followLastFloorPx.get(port)
  const floorDropPx = Math.max(0, (previousFloor ?? floor) - floor)
  const maxDecayPx = Math.max(
    dtMs <= 0
      ? FOLLOW_PAINT_SHIFT_MAX_STEP_PX
      : Math.max(1, (FOLLOW_PAINT_SHIFT_MAX_STEP_PX / 16.67) * dtMs),
    floorDropPx,
  )
  followLastFloorPx.set(port, floor)
  if (previousShift !== undefined && shift < previousShift - maxDecayPx) {
    // 仅衰减侧限速。增长是换行补偿：floor 已在
    // 同一 layout pass 中跳了一行，且 `scrollTop` 已跟随，因此
    // 匹配的位移增量会精确抵消该步进。对它限速
    // 会把未覆盖的剩余量绘制成可见的单帧跳变（
    // “换行 18px 跳变”）。只有衰减侧——runway 退场和沉降——
    // 才是真实动画，并保留其每帧约束。
    shift = previousShift - maxDecayPx
  }
  // 完成上升资助。在完成窗口内，位移上升只有在
  // 抵消读者实际获得的 floor 增长时才不可见。
  // 交接会在 think 折叠仍处于
  // 收缩时重新打开 runway：基于测得范围增长资助的同任务 paint
  // 会按过渡在 paint 落地前回缩的量过度覆盖——
  // drain 起始回弹。因此同任务绘制者会被冻结在天花板
  // （见下方 observer 和交接），而此钳制资助
  // 沉降在 rAF 帧中的上升，依据自上一 paint 以来确认的
  // 增长；没有折叠的完成会在第一帧
  // 完整覆盖 runway（drain 契约）。流式路径从不进入
  // 该分支——那里的换行补偿保持不限。
  //
  // 额度以 CREDIT（`followCompletionGrowthCredit`）形式存入，而不是
  // 从上一帧重新推导：多次折行的完成会在
  // 多帧内提交其增长，仅按帧比较会忘记
  // 早期帧的增长，导致一旦 layout 停止增长，
  // 位移完全无法上升。这个卡住的剩余量后来由 pad
  // 退场释放为可见的返回。
  if (followCompletionSettle.has(port) && previousShift !== undefined && previousFloor !== undefined) {
    const confirmedGrowthPx = Math.max(0, floor - previousFloor)
    let credit = (followCompletionGrowthCredit.get(port) ?? 0) + confirmedGrowthPx
    if (shift > previousShift) {
      // 增长资助的上升：消耗部分存款，按帧约束，使
      // 单次突发不能使最新行瞬移。
      const rise = shift - previousShift
      const funded = Math.min(rise, FOLLOW_COMPLETION_CREDIT_MAX_STEP_PX)
      const spend = Math.min(funded, credit)
      const unfunded = rise - spend
      if (unfunded > 0) shift -= unfunded
      credit -= spend
    }
    followCompletionGrowthCredit.set(port, credit)
  }
  followLastShiftPx.set(port, shift)
  const requestedShift = trajectoryShiftPx ?? (baselineShift + requestedLag)
  const effectiveLag = Math.max(0, shift - baselineShift)
  const capacityPx = Math.max(0, limit - baselineShift)
  const effectiveExtent = targetHeight - effectiveLag
  const isConstrained = requestedShift > availableShift + FOLLOW_SETTLE_EPSILON_PX
    || (limit <= 0 && requestedShift > baselineShift)
  if (writeScrollTop) setFollowScrollTop(port, floor)
  followMotionStates.set(port, {
    capacityPx,
    constrained: isConstrained,
    extent: effectiveExtent,
    lagPx: effectiveLag,
    reservePx: visibleReserve,
    velocityPxPerSec,
    terminalPhase: followTerminalPhases.get(port) ?? 'live',
    runwayPx: runwayOffset,
    baselineShiftPx: baselineShift,
    anchorDeltaPx: followTerminalPhases.has(port) ? measureAnchorDeltaForTelemetry(port) : null,
    remainingRevealChars: followRemainingRevealChars,
  })
  applyShiftWindow(port, surfaces, shift)
  const status = turnStatusOf(port)
  if (status !== null) setShift(status, 0)
  // 本次 pass 写入了影响 layout 的状态（padding、min-height、拥有的
  // scrollTop、surface 变换）。将几何标记为脏，使共享时钟
  // 在 NEXT 帧开头重新读取，而不是在写入中途读取。
  FrameCoordinator.forDocument().markLayoutDirty()
  return effectiveExtent
}

function clearMotion(port: HTMLElement): void {
  port.removeAttribute(FOLLOW_OWNED_ATTR)
  port.style.overflowAnchor = ''
  port.style.scrollBehavior = ''
  for (const surface of shiftSurfacesOf(port)) setShift(surface, 0)
  const status = turnStatusOf(port)
  if (status !== null) setShift(status, 0)
  // 释放已清扫每个 surface，因此被跟踪窗口已过期。
  followShiftWindows.delete(port)
}

function clearVisual(port: HTMLElement): void {
  clearMotion(port)
  restoreRunway(port)
  followMotionStates.delete(port)
  followLastShiftPx.delete(port)
  followLastFloorPx.delete(port)
  invalidatePaintLimit(port)
}

/** 将已提升的 surface 保持在零，直到一次稳定的最终 paint 落地。 */
function holdCompositorAtRest(element: HTMLElement): void {
  element.style.transform = 'translate3d(0, 0px, 0)'
  element.style.willChange = 'transform'
  element.style.clipPath = ''
}

/** 移除等比偏移，落到 floor，然后安静地退场合成器。 */
function finishAtNaturalFloor(
  port: HTMLElement,
  retainCompositor = true,
  writeScrollTop = true,
  /** 交接释放会保留当前变换，直到其 pad 消失。 */
  deferCompositor = false,
): void {
  followCompletionSettle.delete(port)
  // 此调用后不保留引擎拥有的几何：将端口标记为 `natural`，
  // 使最终 telemetry 采样报告结束状态，而不是它刚离开的
  // 级联。
  followTerminalPhases.set(port, 'natural')
  followCompletionGrowthCredit.delete(port)
  followShiftWindows.delete(port)
  followTraceUntilMs = Math.max(followTraceUntilMs, performance.now() + 10000)
  followTrace('finish-enter', { sh: hostShOf(port), st: Math.round(port.scrollTop), pad: Math.round(flowPadOf(port)), retain: retainCompositor })
  const surfaces = shiftSurfacesOf(port)
  const status = turnStatusOf(port)
  if (!retainCompositor) {
    restoreRunway(port)
    if (writeScrollTop) settleAtFloor(port)
    clearMotion(port)
    followMotionStates.delete(port)
    return
  }
  const promoted = [...surfaces, ...(status === null ? [] : [status])]
    .filter(element => element.style.transform !== '' || element.style.willChange === 'transform')
  const promotedSet = new Set(promoted)
  if (writeScrollTop) settleAtFloor(port)
  port.removeAttribute(FOLLOW_OWNED_ATTR)
  port.style.overflowAnchor = ''
  port.style.scrollBehavior = ''
  if (deferCompositor) {
    followMotionStates.delete(port)
    return
  }
  for (const surface of surfaces) {
    if (promotedSet.has(surface)) holdCompositorAtRest(surface)
    else setShift(surface, 0)
  }
  if (status !== null) {
    if (promotedSet.has(status)) holdCompositorAtRest(status)
    else setShift(status, 0)
  }
  followMotionStates.delete(port)
  if (promoted.length === 0) return
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      for (const element of promoted) {
        if (Math.abs(currentShiftOf(element)) <= 0.01) setShift(element, 0)
      }
    })
  })
}

function settleAtFloor(port: HTMLElement): void {
  const floor = Math.max(0, port.scrollHeight - port.clientHeight)
  setFollowScrollTop(port, floor)
  followReaderHolds.delete(port)
}

interface FollowLeader {
  readonly generation: number
  readonly owner: object
}

/** 只有最新的活动跟随器可以写入某个端口的共享视觉状态。 */
const followLeaders = new WeakMap<HTMLElement, FollowLeader>()
let followGeneration = 0
/** 具有活动流式分支的端口；完成保护不得与其对抗。 */
const followActivePorts = new WeakSet<HTMLElement>()

/**
 * 当 `active` 为 true 时，拥有会话 scrollport 的 bottom-follow。
 *
 * @param rootRef - 会话 scrollport 内的一个元素。
 * @param active - 回复仍在揭示时为 true。
 * @param speedCpsRef - 来自 smoother 的实时揭示速率 EMA。
 * @param revealScaleRef - 文本揭示的可选 backpressure 控制。
 * @param predictive - 是否在增长之前预留 paint 空间。
 * @param entrance - 首个提交的行高是否应滑入。
 * @param onEntranceSettled - 追赶完成后释放一次性 entrance 所有者。
 * @param predictiveRef - 预测 runway 的可选实时可见性门。
 * @param entranceExtentRef - 通用行的可选实测增长增量。
 * @param revealedCharsRef - 前馈阶段的已提交码点计数。
 * @param controlScroll - 为 false 时，将 scrollport 完全留给 Host。
 */
export function useConversationFollow(
  rootRef: RefObject<HTMLElement | null>,
  active: boolean,
  speedCpsRef: { current: number },
  revealScaleRef?: { current: number },
  predictive = true,
  entrance = false,
  onEntranceSettled?: () => void,
  predictiveRef?: { current: boolean },
  entranceExtentRef?: { current: number | null },
  revealedCharsRef?: { current: number },
  controlScroll = true,
): void {
  const activeRef = useRef(active)
  const entranceRef = useRef(entrance)
  const onEntranceSettledRef = useRef(onEntranceSettled)
  entranceRef.current = entrance
  onEntranceSettledRef.current = onEntranceSettled
  activeRef.current = active
  const controlScrollRef = useRef(controlScroll)
  controlScrollRef.current = controlScroll

  useLayoutEffect(() => {
    if (!controlScroll) return
    if (!active) return
    const startedAsEntrance = entrance
    const owner = {}
    const generation = ++followGeneration
    let last = performance.now()
    let following = true
    let primed = false
    let animatedH = 0
    let reservePx = 0
    let velocityPxPerSec = 0
    /**
     * 最近一次观测到的提交实际增加的滚动长度。这是
     * 仍在排空的文本所需空间的诚实度量，也是
     * 用它替代固定 72px 流式 runway 来播种终端预算的
     * 依据。
     */
    let lastCommitGrowthPx = 0
    let lastObservedContentHeight = 0
    let interacting = false
    let readerGestureIntent = false
    let readerReleased = false
    let touchStartY: number | null = null
    let interactTimer: ReturnType<typeof setTimeout> | null = null
    let port: HTMLElement | null = null
    let resize: ResizeObserver | null = null
    let mutations: MutationObserver | null = null
    let observedTail: HTMLElement | null = null
    let statusWasPresent: boolean | null = null
    let lastStatusHeightPx = 0
    let trajectoryPositionPx: number | null = null
    let trajectoryVelocityPxPerMs = 0
    let trajectoryTargetVelocityPxPerMs = 0
    let trajectoryFloorPx: number | null = null
    let trajectoryGrowthAtMs: number | null = null
    let trajectoryAccumulatedGrowthPx = 0
    let trajectoryAccumulatedGrowthMs = 0
    let trajectoryGrowthSamples = 0
    let trajectoryWasActive = false
    const revealPhase = new FollowRevealPhaseTracker()
    let holding: HTMLElement | null = null
    let entrancePending = entranceRef.current

    /**
     * tall-row entrance 钳制。surface 位移最多只能掩盖到
     * status/composer chrome 的真实间隙；提交超过该间隙的行
     * （带 diff 的 Edit 调用、宽工具卡片）会把剩余部分重绘为
     * 瞬间上移步进——而 0.2.x host 的 order-length 尾部
     * 吸附会在同一任务中把 scrollTop 固定到新 floor，因此也无法携带
     * 滚动域滞后。改为通过包装器的真实高度
     * 揭示超出量：初始化时将其钳制为 0，并按弹簧节奏
     * 提升，使 floor 逐渐增长，每个 bottom
     * 写入方（此引擎和 host 吸附）都能让该行滑入。
     */
    let entranceClamp: {
      readonly element: HTMLElement
      readonly extent: number
      /** 钳制武装时已提交的包装器高度（挂载时为 0）。 */
      readonly basePx: number
      revealedPx: number
      readonly maxHeight: string
      readonly overflow: string
    } | null = null

    const releaseEntranceClamp = (): void => {
      if (entranceClamp === null) return
      const clamp = entranceClamp
      entranceClamp = null
      clamp.element.style.maxHeight = clamp.maxHeight
      clamp.element.style.overflow = clamp.overflow
    }

    const entranceClampLagPx = (): number => entranceClamp === null
      ? 0
      : Math.max(0, entranceClamp.extent - entranceClamp.revealedPx)

    const finishEntrance = (): void => {
      releaseEntranceClamp()
      if (!entrancePending) return
      entrancePending = false
      onEntranceSettledRef.current?.()
    }

    const updateRevealScale = (next: HTMLElement, elapsedMs: number, urgent = false): void => {
      if (revealScaleRef === undefined) return
      const tuning = debugRuntime.activeTuning()
      const state = followMotionStates.get(next)
      const target = state === undefined
        ? 1
        : computeFollowRevealScale(state.lagPx, state.capacityPx, state.constrained, tuning)
      const current = Math.min(1, Math.max(tuning.backpressureMinScale, revealScaleRef.current))
      if (target < current || urgent) {
        // 减速只影响未来的字形提交，因此可以立即反应，
        // 而不会在当前帧产生视觉不连续。
        revealScaleRef.current = Math.min(current, target)
        return
      }
      const releaseStep = 1 - Math.exp(-Math.max(0, elapsedMs) / FOLLOW_BACKPRESSURE_RELEASE_MS)
      revealScaleRef.current = current + (target - current) * releaseStep
    }

    const releaseRevealScale = (): void => {
      if (revealScaleRef !== undefined) revealScaleRef.current = 1
    }

    const reportFollow = (next: HTMLElement, isActive: boolean): void => {
      if (!debugRuntime.isEnabled()) return
      const state = followMotionStates.get(next)
      const phase: FollowTerminalPhase = followTerminalPhases.get(next) ?? (isActive ? 'live' : 'natural')
      const runwayPx = state?.runwayPx ?? runwayOffsetOf(next)
      debugRuntime.reportFollow(next, {
        // TEMP 审计来源：lagPx=-1 标记回退路径（本帧没有此报告器
        // 拥有的运动状态）。
        lagPx: state ? state.lagPx : -1,
        velocityPxPerSec: state?.velocityPxPerSec ?? 0,
        reservePx: state?.reservePx ?? 0,
        capacityPx: state ? state.capacityPx : -1,
        revealScale: revealScaleRef?.current ?? 1,
        following,
        constrained: state?.constrained ?? false,
        scrollTop: next.scrollTop,
        scrollHeight: next.scrollHeight,
        clientHeight: next.clientHeight,
        active: isActive,
        terminalPhase: phase,
        runwayPx,
        terminalBudgetPx: followTerminalBudgets.get(next) ?? runwayPx,
        baselineShiftPx: state?.baselineShiftPx ?? Math.max(0, runwayPx - (state?.reservePx ?? 0)),
        readingAnchorDeltaPx: state?.anchorDeltaPx ?? null,
        remainingRevealChars: followRemainingRevealChars,
      })
    }

    const isLeader = (next: HTMLElement): boolean => followLeaders.get(next)?.owner === owner

    const hold = (next: HTMLElement): void => {
      followActivityAt.set(next, performance.now())
      if (holding === next && isLeader(next)) return
      holding = next
      const leader = followLeaders.get(next)
      if ((leader === undefined || generation > leader.generation) && !completionSettleGuardsPort(next)) {
        followCompletionSettle.delete(next)
        followLeaders.set(next, { generation, owner })
      }
    }

    const yieldScrollOwnership = (next: HTMLElement, floor: number): void => {
      if (hostOwnsScroll) return
      hostOwnsScroll = true
      followHostScrollPorts.set(next, { userRows: countUserRows(next) })
      followTrace('yield-scroll', {
        from: Math.round(next.scrollTop),
        to: Math.round(floor),
      })
      // host 拥有的端口必须是干净的 host 渲染。保持
      // 引擎的 transform/reserve 存活会让其衰减对抗 host 的硬
      // bottom-follow；那正是交接后可见的上下抖动。
      clearVisual(next)
      const naturalFloor = Math.max(0, next.scrollHeight - next.clientHeight)
      setFollowScrollTop(next, naturalFloor)
      next.removeAttribute(FOLLOW_OWNED_ATTR)
      followLeaders.delete(next)
      releaseRevealScale()
      debugRuntime.reportFollow(next, null)
    }

    const detectHostScroll = (next: HTMLElement, floor: number): void => {
      if (followHostScrollPorts.has(next)) {
        hostOwnsScroll = true
        return
      }
      const ledger = followScrollLedgers.get(next)
      if (ledger === undefined || Math.abs(next.scrollTop - ledger) <= 1) return
      // 落在当前 floor 的写入与我们自己的 bottom-follow 语义相同
      // （包括手动跳到底部或收缩
      // 钳制）。重建账本并继续平滑；将其视为第二写入方
      // 会在本轮剩余时间内永久退场该效果。
      if (Math.abs(next.scrollTop - floor) <= 1) {
        followScrollLedgers.set(next, next.scrollTop)
        externalScrollStrikes = 0
        return
      }
      externalScrollStrikes += 1
      if (externalScrollStrikes >= 2) yieldScrollOwnership(next, floor)
    }

    const drop = (next: HTMLElement): void => {
      if (holding === next) holding = null
      if (isLeader(next)) {
        clearMotion(next)
        followMotionStates.delete(next)
        releaseRevealScale()
        debugRuntime.reportFollow(next, null)
      }
    }

    const handBackVisual = (next: HTMLElement): void => {
      const shift = currentShiftOf(shiftSurfacesOf(next).at(-1) ?? next)
      const transferableShift = shift > FOLLOW_SETTLE_EPSILON_PX ? shift : 0
      const visualTop = Math.max(0, next.scrollTop - transferableShift)
      // 预测 runway 只有在此跟随器拥有
      // floor 时才有意义。在选择读者落点前移除它；保留
      // 它跨越释放会绘制瞬时的自然间隙 + 48px 空白
      // 块，直到下一次跟随帧恢复等量变换。
      clearMotion(next)
      restoreRunway(next)
      const floor = Math.max(0, next.scrollHeight - next.clientHeight)
      // 当读者仍处于其 25px 余量带内时，host 会保留自己的
      // bottom-follow 位。在该带外一个像素处落点，使即使轻微的
      // 滚轮/触控板/触摸意图也能在同一帧释放两个所有者。
      next.scrollTop = Math.min(visualTop, Math.max(0, floor - FOLLOW_HOST_RELEASE_PX))
      followScrollLedgers.set(next, next.scrollTop)
    }

    const markGesture = (event: Event): void => {
      interacting = true
      if (event.type === 'wheel') {
        const deltaY = (event as WheelEvent).deltaY
        if (Number.isFinite(deltaY) && deltaY < 0) readerGestureIntent = true
      } else if (event.type === 'touchstart') {
        const touch = (event as TouchEvent).touches[0]
        touchStartY = touch?.clientY ?? null
      } else if (event.type === 'touchmove') {
        const touch = (event as TouchEvent).touches[0]
        if (touch !== undefined) {
          if (touchStartY === null) touchStartY = touch.clientY
          // 手指向下拖动会使对话记录移向更旧的内容。
          if (touch.clientY - touchStartY > 1) readerGestureIntent = true
        }
      } else if (event.type === 'touchend' || event.type === 'touchcancel') {
        touchStartY = null
      }
      if (interactTimer !== null) clearTimeout(interactTimer)
      interactTimer = setTimeout(() => {
        interacting = false
        readerGestureIntent = false
        interactTimer = null
      }, FOLLOW_GESTURE_MS)
    }

    /**
     * 最后观测到的滚动范围，由 paint 前修正和
     * 沉降循环共享，使 host layout 收缩无论哪个 observer 先看到
     * 都只重新打开一次。首次拥有观测前为 `-1`。
     */
    let settleRetiring = false
    // 引擎可以主导流式写入，但 host 也拥有一个
    // bottom-follow 控制器。账本不一致一次无伤大雅；
    // 反复不一致则证明存在第二写入方。立即将 scrollport
    // 交给该写入方：引擎保留合成器补偿，但
    // 不再写入 scrollTop。这是避免主机 bundle 不消费
    // `data-follow-owned` 时乒乓争斗的唯一方法。
    let hostOwnsScroll = false
    let externalScrollStrikes = 0
    let lastReadingAnchorPullAtMs = Number.NEGATIVE_INFINITY
    let readingAnchorPullBudgetPx = 0
    // 当此闭包的完成交接武装其沉降循环后设置。
    // 只有已交接分支的 observer 可以守护无 leader 端口：轮次中途
    // 从未交接的分支必须保持退出（entrance/流式
    // 后继者拥有端口），而沉降循环被
    // 主导权更替杀死的已交接分支，是级联落入
    // 无 leader 窗口时仅剩的 paint 前保护。
    let handedOff = false
    /**
     * 在 host 向上推挤（钳制跳变、live→settled 替换）后，将阅读
     * surface 带回其保持位置：先消耗持久 pad——
     * 降低 floor 让固定把文本带回下方——
     * 然后为 pad 无法覆盖的部分提升合成器位移，并
     * 重建弹簧范围，使上升在下次 applyVisual 后仍保留
     * （否则它会根据 lag 重新计算位移并抵消它）。
     */
    const pullReadingAnchorBack = (
      host: HTMLElement,
      measured: { anchor: HTMLElement; index: number; top: number; delta: number },
      trace = false,
    ): void => {
      // 实验性无回弹门：此处的向上修正已多次
      // 相对沉降循环的 floor 写入过度/不足补偿。保持
      // 新位置，而不是发出反向修正；单调的
      // 最终退场仍是唯一的释放路径。
      holdGuardAnchor(host, measured, measured.top)
      return
      const need = -measured.delta
      // 大幅 host 收缩不得在一次 paint 中耗尽全部 pad。用
      // 立即位移将屏幕锚定，然后以与最终退场相同的
      // 有界速率交还 floor。
      const now = performance.now()
      const elapsedPx = lastReadingAnchorPullAtMs === Number.NEGATIVE_INFINITY
        ? FOLLOW_PAINT_SHIFT_MAX_STEP_PX
        : Math.min(24, Math.max(0, now - lastReadingAnchorPullAtMs) * (FOLLOW_PAINT_SHIFT_MAX_STEP_PX / 16.7))
      readingAnchorPullBudgetPx = Math.min(need, readingAnchorPullBudgetPx + elapsedPx)
      lastReadingAnchorPullAtMs = now
      const released = Math.min(flowPadOf(host), readingAnchorPullBudgetPx)
      readingAnchorPullBudgetPx -= released
      if (released > FOLLOW_SETTLE_EPSILON_PX) {
        if (trace) {
          followTrace('anchor-pull', { screenDelta: Math.round(measured.delta), released: Math.round(released), st: Math.round(host.scrollTop) })
        }
        setFlowPad(host, flowPadOf(host) - released)
        animatedH = Math.max(0, animatedH - released)
      }
      const remainder = need - released
      let raise = 0
      if (remainder > 0.5) {
        const surfaces = shiftSurfacesOf(host)
        const limit = safeShiftLimit(host, surfaces)
        const current = currentShiftOf(surfaces.at(-1) ?? host)
        const target = Math.min(current + remainder, Math.max(0, limit - FOLLOW_PAINT_GUARD_PX))
        raise = target - current
        if (raise > 0) {
          applyShiftWindow(host, surfaces, current + raise)
          followLastShiftPx.set(host, current + raise)
          animatedH = Math.max(0, animatedH - raise)
        }
      }
      holdGuardAnchor(host, measured, measured.top + released + raise)
    }
    /**
     * 屏幕空间锚点保持，由每个入口点共享：
     * 结构 observer 路径（paint 前级联修正）、沉降
     * 循环的每帧轮询，以及 ACTIVE 循环的每帧轮询。
     * 排除位移后的增量将引擎自身运动（揭示滑行、
     * 换行同步）过滤到约 0，因此实时轮询可以安全补偿——这
     * 正是挽救完成替换的原因：已沉降侧分支在其
     * layout effect 中初始化并在级联帧内夺取主导权，其自身
     * observer 错过变更（事后才武装），只有此
     * 轮询能看到跳变，并仍能在 paint 前修正。
     * 返回测得的增量（没有可比较内容时为 null）。
     */
    const enforceReadingAnchor = (host: HTMLElement, trace = false): number | null => {
      const measured = measureReadingAnchor(host)
      if (measured === null) return null
      if (measured.delta > 0.5) {
        if (trace) {
          followTrace('anchor-hold', { screenDelta: Math.round(measured.delta), st: Math.round(host.scrollTop) })
        }
        if (pruneDeadRunway(host)) reservePx = 0
        holdGuardAnchor(host, measured, measured.top)
      } else if (measured.delta < -0.5) {
        if (pruneDeadRunway(host)) reservePx = 0
        pullReadingAnchorBack(host, measured, trace)
      } else {
        holdGuardAnchor(host, measured, measured.top)
      }
      return measured.delta
    }
    /** paint 前修正（observer、提交订阅）。 */
    const restoreBeforePaint = (): void => {
      if (!following || port === null) return
      if (hostOwnsScroll || followHostScrollPorts.has(port)) {
        hostOwnsScroll = true
        followScrollLedgers.set(port, port.scrollTop)
        return
      }
      if (!activeRef.current) {
        detectHostScroll(port, Math.max(0, port.scrollHeight - port.clientHeight))
      }
      // 仅让给 LIVE 所有者。Block 分支在轮次中途移交主导权，
      // 每次交接都会杀死前一个沉降循环；完成
      // 级联经常落在该死亡与后继者首帧之间的
      // 无 leader 窗口。只要主导权
      // 缺失就退出，会让级联的钳制跳变得不到补偿。当
      // 当 SOMEONE 持有端口时，死 observer 不得对抗活动
      // 保护；当无人持有时，已交接分支的已武装 observer 是
      // 仅剩的保护，共享的 followGuardAnchors 基线使其保持
      // 幂等。
      const leaderless = !isLeader(port)
      if (!activeRef.current && followActivePorts.has(port)) return
      if (leaderless && (followLeaders.has(port) || !handedOff)) return
      // 无 leader 窗口：此分支的闭包状态在其循环死亡时冻结。
      // 同步到最后活动循环写入的共享每端口运动账本，
      // 否则下方 applyVisual 会在补偿级联时把过期的
      // extent/reserve 重放进 runway 和 pad 账本。
      if (leaderless) {
        const sharedMotion = followMotionStates.get(port)
        if (sharedMotion !== undefined) {
          animatedH = Math.min(port.scrollHeight, Math.max(0, sharedMotion.extent))
          reservePx = sharedMotion.reservePx
          velocityPxPerSec = sharedMotion.velocityPxPerSec
        }
      }
      // host 的键控替换可能在 MutationObserver 运行前
      // 断开承载我们 margin 的元素。删除过期注册表条目；
      // 将其存为 pad 会保留一个立即变成
      // 缓慢退场回弹的范围。同任务的 ensureRunway / applyVisual 路径
      // 只重新打开仍然需要的 runway。
      pruneDeadRunway(port)
      // 固定状态下的 HOST 完成提交必须在本次
      // paint 前任务中修正：沉降循环的 rAF 保护在 host 自身的
      // follow 效果之后运行，否则级联提交（status 替换、尾部挂载）
      // 会绘制一帧固定在下沉 floor 上的画面。屏幕空间
      // 锚点保持读取共享的每端口基线（见
      // followGuardAnchors）；它只为结构提交运行，并在此沉降的
      // 退场滑行期间退出（那是我们自己的运动）。
      if (!settleRetiring) {
        const measured = measureReadingAnchor(port)
        if (measured !== null && measured.delta > 0.5) {
          if (pruneDeadRunway(port)) reservePx = 0
          holdGuardAnchor(port, measured, measured.top)
        } else if (measured !== null && measured.delta < -0.5) {
          if (pruneDeadRunway(port)) reservePx = 0
          if (!activeRef.current) {
            // 完成窗口：先使用 pad，然后位移上升吸收
            // pad 无法覆盖的部分（替换跳变走此路径）。
            pullReadingAnchorBack(port, measured)
          } else {
            // 实时流式输出：原始语义——只释放
            // pad 持有的量，把剩余交给帧循环自身的
            // 同步。此处的位移上升会抵消揭示滑行。
            const released = Math.min(flowPadOf(port), -measured.delta)
            if (released > FOLLOW_SETTLE_EPSILON_PX) {
              setFlowPad(port, flowPadOf(port) - released)
              animatedH = Math.max(0, animatedH - released)
            }
            holdGuardAnchor(port, measured, measured.top + released)
          }
        } else if (measured !== null) {
          holdGuardAnchor(port, measured, measured.top)
        }
      }
      // 揭示提交改变的是测得的尾部，而不是固定 chrome。保持
      // 此处 paint-limit TTL 不变；ResizeObserver 和视口/chrome
      // 变化会在缓存几何失效时使其失效。
      // 同任务修正仍会运行，但普通字形提交不会
      // 强制重新读取 chrome rect。
      const tuning = debugRuntime.activeTuning()
      const predictGrowth = predictiveRef?.current ?? predictive
      const floor = Math.max(0, port.scrollHeight - port.clientHeight)
      // 折行或其他 layout 增长会改变真实 floor，也可能改变
      // 自然尾部间隙。重新测量该边界；同 floor 的字形
      // 提交可以继续使用缓存的 chrome 几何。
      if (followFloorHistory.get(port) !== floor) invalidatePaintLimit(port)
      const isReasoningSurface = rootRef.current?.querySelector('[data-variant="think"]') !== null
      const trajectoryShift = predictGrowth
        && !isReasoningSurface
        && runwayOffsetOf(port) > 0
        && trajectoryPositionPx !== null
        ? floor - trajectoryPositionPx
        : undefined
      animatedH = applyVisual(
        port,
        animatedH,
        reservePx,
        velocityPxPerSec,
        tuning.runwayPx,
        // 完成上升冻结：此 observer 在变更的
        // microtask 中运行，但 paint 在一个 vsync 后落地——CSS
        // 过渡在此期间回缩的范围，会使此处资助的任何上升
        // 正好按该回缩量过度覆盖（drain 起始回弹）。
        // 同任务冻结上升；沉降的 rAF 帧会在自己的 paint tick 内
        // 重新读取 floor，并在那里资助已确认的增长。
        activeRef.current
          ? Number.POSITIVE_INFINITY
          : (followLastShiftPx.get(port) ?? Number.POSITIVE_INFINITY),
        !predictGrowth,
        trajectoryShift,
        0,
        activeRef.current && !hostOwnsScroll,
      )
      if (trajectoryShift !== undefined) {
        const currentShift = followLastShiftPx.get(port) ?? (floor - (trajectoryPositionPx ?? floor))
        trajectoryPositionPx = floor - currentShift
      }
      updateRevealScale(port, 0, true)
      reportFollow(port, activeRef.current)
      // Host ChatView ResizeObserver 可能在此 observer 之后运行，并硬吸附
      // 到其 floor。在同一 microtask 中重新应用拥有的浮动顶部，
      // 在浏览器下一次 paint 之前；同时 scroll 事件捕获可防止
      // 程序化写入改变读者的 at-bottom 状态。
    }

    // 相同修正，与揭示提交同步运行（见
    // 上方 notifyFollowCommit）。在 bindPort 中按端口订阅。
    let unsubscribeCommit: (() => void) | null = null

    const bindPort = (next: HTMLElement): void => {
      if (port === next) return
      if (port !== null) {
        for (const name of GESTURE_EVENTS) port.removeEventListener(name, markGesture)
        resize?.disconnect()
        mutations?.disconnect()
      }
      unsubscribeCommit?.()
      port = next
      invalidatePaintLimit(port)
      unsubscribeCommit = subscribeFollowCommit(port, () => { restoreBeforePaint() })
      for (const name of GESTURE_EVENTS) {
        port.addEventListener(name, markGesture, { passive: true })
      }
      if (typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(() => {
          // resize 不是结构变化。在此提升 revision 会让
          // surface 列表在每个流式帧重建，因为
          // 被跟随的 flow 会随内容增长而 resize：每帧三次 O(所有行)
          // DOM 遍历（querySelectorAll、每行一次 closest()、
          // 每个子节点一次 querySelector），而列表并未移动。该列表在每次读取时
          // 都会对照 flow 的子节点验证，真实
          // child-list 事务会被下方 flow observer 捕获。
          //
          // 当活动跟随循环拥有端口时，帧循环每帧修正
          // 同一几何：尾行在每次揭示
          // 提交时增长，因此此 observer 在每次提交时触发，并
          // 为帧循环本来就会产生的结果运行第二次完整
          // measure+apply 周期。每帧强制同步 layout 的三次读取中，
          // 有两次来自这里。完成
          // 级联（回复已停止、帧循环已消失）仍然
          // 需要此修正，因此它会在那里继续运行。
          if (activeRef.current) return
          restoreBeforePaint()
        })
        resize.observe(port)
        const proxy = resizeProxyOf(port)
        if (proxy !== null) resize.observe(proxy)
      }
      // 完成主要是一次 child-list 事务（status 移除、
      // live-to-settled 替换、尾部插入）。由于 following
      // 会给 flow 一个视口 min-height，这些变更可能使
      // flow 的 border box 保持不变，从不通知 ResizeObserver。
      // 观察事务本身，使锚点保持仍在 paint 前运行。
      if (typeof MutationObserver !== 'undefined') {
        const flow = flowElementOf(port)
        if (flow !== null) {
          mutations = new MutationObserver(records => {
            // 只有 flow 的 OWN 子节点可以改变 surface 列表。
            // 流式文本在尾行内部增长，将其视为
            // 结构变化会在每次提交时重建整个 surface 数组：
            // 1200 行对话记录在帧预算内付出三次 O(所有行) 的
            // DOM 遍历（1200 行 harness 上约 5.6ms/帧），而列表
            // 并未移动。
            //
            // 修正遵循同一规则。揭示提交已经
            // 通过 follow-commit 订阅在同一任务中
            // 修正，因此从此 observer 再次运行它
            // 会为几何在此期间未移动的端口
            // 再次测量并重新应用。只有真实结构
            // 事务（新增、移除或替换行）才需要自己的
            // paint 前修正。
            if (!records.some(record => record.target === flow
              && (record.addedNodes.length > 0 || record.removedNodes.length > 0))) return
            invalidateSurfaceCache(port)
            restoreBeforePaint()
          })
          mutations.observe(flow, { childList: true, subtree: true })
        }
      }
    }

    /**
     * 将 observer 保持在 flow 的 TAIL surface 上。通过 min-height
     * 锁定到视口的 flow 在内部内容增长时不会 resize——
     * 只有最后一条消息行会，而错过该 resize 就意味着错过
     * 该帧折行的 paint 前修正。
     */
    const observeTailSurface = (): void => {
      if (resize === null || port === null) return
      const tail = shiftSurfacesOf(port).at(-1) ?? null
      if (tail === observedTail) return
      if (observedTail !== null) resize.unobserve(observedTail)
      observedTail = tail
      if (tail !== null) resize.observe(tail)
    }

    const coordinator = FrameCoordinator.forDocument()
    const frameTaskRef: { id: string | null } = { id: null }
    const stopFollowTask = (): void => {
      if (frameTaskRef.id === null) return
      coordinator.unregisterTask(frameTaskRef.id)
      frameTaskRef.id = null
    }
    const frame = (now: number): boolean => {
      // 弹簧时间会被钳制，使停顿后的一次 paint 无法使对话记录
      // 瞬移。runway 响应使用真实经过时间，否则长
      // 帧会在最需要的时候更慢地打开 paint 空间。
      const elapsedMs = Math.max(0.001, now - last)
      const dt = Math.min(FOLLOW_MAX_FRAME_MS, elapsedMs)
      const tuning = debugRuntime.activeTuning()
      last = now
      const root = rootRef.current
      if (root === null) return activeRef.current
      const nextPort = root.closest<HTMLElement>('[data-conversation-scroll]')
      if (nextPort === null) return activeRef.current
      bindPort(nextPort)
      observeTailSurface()
      resetHostScrollOwnershipForNewTurn(nextPort)
      hostOwnsScroll = followHostScrollPorts.has(nextPort)
      if (activeRef.current) followActivePorts.add(nextPort)
      else followActivePorts.delete(nextPort)
      // 隐藏/未测量的端口尚无有意义的 floor。保持此所有者
      // 未初始化，让共享时钟在 layout 后初始化它。
      if (nextPort.clientHeight <= 0) return true

      const floor = Math.max(0, nextPort.scrollHeight - nextPort.clientHeight)
      const reportedLag = floor - nextPort.scrollTop
      const extent = Math.min(
        nextPort.scrollHeight,
        Math.max(0, nextPort.scrollHeight - reportedLag),
      )

      if (!primed) {
        // 完成沉降拥有此端口（替换在同一帧簇中重新挂载了
        // 此分支）：保持被动观察者。在此接管
        // 会在退场中途将 pad 归零，并将其重新继承为 reserve——
        // 为一次巨大跳变重复计算范围。
        if (completionSettleGuardsPort(nextPort)) {
          primed = true
          following = false
          return activeRef.current
        }
        if (activeRef.current) {
          // 新的实时回复从前一回复留下的自然
          // 几何开始。不要将其终端账本带入本轮；
          // 否则直接终端 floor 路径可能在新 drain 被观测到
          // 之前拥有新流的首帧。
          followTerminalPhases.delete(nextPort)
          followTerminalBudgets.delete(nextPort)
          followCompletionGrowthCredit.delete(nextPort)
          followHadStatus.delete(nextPort)
        }
        const inherited = nextPort.hasAttribute(FOLLOW_OWNED_ATTR)
          ? followMotionStates.get(nextPort)
          : undefined
        if (inherited === undefined) {
          // 新 Agent 行在首帧就已属于 scrollHeight。
          // 从插入前范围开始，使初始 Context 和
          // Tool chrome 通过与后续高度增长相同的弹簧进入。
          // 预测 runway 在当前揭示压力下预先打开：
          // 它被等量变换抵消地运行，而等待
          // 响应斜坡结束会让最初几次折行未被固定。
          const entranceExtent = entrancePending
            ? entranceExtentRef?.current ?? entranceExtentOf(root)
            : 0
          const predictGrowth = predictiveRef?.current ?? predictive
          // 从插入前范围开始 entrance，而不是原始报告的
          // lag：在此保持读者的小幅首帧偏移会使
          // entrance 滞后高于沉降 epsilon 约一秒（弹簧在
          // 个位数 lag 下的推进是亚像素的），使
          // entrance 分支在已沉降替换后仍存活，并将
          // 完成沉降推迟到它最终关闭。
          animatedH = entrancePending
            ? Math.max(0, nextPort.scrollHeight - entranceExtent)
            : nextPort.scrollHeight
          // 位移路径无法掩盖高于 status/composer chrome 真实间隙的
          // entrance（applyVisual 中的几何不变量会在同一帧
          // 追赶超出量）。在此处钳制包装器的
          // 真实高度——下方 applyVisual 随后测量
          // entrance 前 floor，提交以零视觉增量落地——
          // 并让帧循环按弹簧节奏提升钳制。
          // MOUNT entrance 将包装器完整高度作为范围
          // （钳制从 0 开始）。已沉降行上的增长脉冲重新初始化
          // 只携带 DELTA：在那里从 0 开始会折叠
          // 整个已提交行（流式输出中途），并将视口上移其
          // 完整高度，因此钳制从增长前高度开始，
          // 只揭示增量。
          if (
            entrancePending
            && entranceExtent > safeShiftLimit(nextPort, shiftSurfacesOf(nextPort)) + FOLLOW_SETTLE_EPSILON_PX
          ) {
            const fullPx = root.offsetHeight
            if (fullPx > 0) {
              const basePx = Math.max(0, fullPx - entranceExtent)
              entranceClamp = {
                element: root,
                extent: entranceExtent,
                basePx,
                revealedPx: 0,
                maxHeight: root.style.maxHeight,
                overflow: root.style.overflow,
              }
              root.style.overflow = 'hidden'
              root.style.maxHeight = `${basePx}px`
            }
          }
          // 在首次 paint 前建立；下方的匹配 margin 会在
          // 同一提交中写入，因此这个保持并被抵消的空间
          // 永不移动一个像素。
          const hasStatus = turnStatusOf(nextPort) !== null
          if (hasStatus) followHadStatus.add(nextPort)
          // 零向下回弹：预留绝不能落到
          // 此端口已拥有的 margin 之下。base = margin − reservation 是
          // 绘制位移；小于已拥有 margin 的预留会在该分支的
          // 首帧把差值重绘为瞬间向下步进。
          // margin 保持由引擎拥有（见帧循环中的只增长
          // 规则），因此预留至少打开到与之匹配。
          reservePx = Math.max(
            ownedBottomSpaceOf(nextPort),
            predictGrowth && (hasStatus || speedCpsRef.current > FOLLOW_RESERVE_MIN_CPS)
              ? computeFollowReserve(speedCpsRef.current, tuning.runwayPx)
              : 0,
          )
          // 采用时回收，恰好一次，且在同一 paint 前任务中：
          // 前一次完成的 pad 成为此流的预留间隙，
          // 因此范围——以及固定 floor——在轮次之间永不跳变。
          // 仍拥有端口的完成沉降保留其账本：
          // 替换重新挂载的分支不得在退场中途将 pad 归零。
          if (!completionSettleGuardsPort(nextPort)) setFlowPad(nextPort, 0)
          statusWasPresent = hasStatus
          velocityPxPerSec = 0
          // 已提交的行/增长增量已移动新 floor。
          // 根据读者意图证据而非原始 lag 决定所有权：
          // 记录到超过我们自身账本的上移就是上拉；其他情况
          // （host 尚未重新固定时挂载的内容、
          // 完成钳制、首帧几何）必须继续跟随，
          // 否则整个流会回退到 host 的硬吸附。
          void reportedLag
          // 先前跟随器的读者释放记录优先于账本
          // 证据：其闭包在释放已将账本重置为保持位置后
          // 以 `following = false` 死亡，因此仅凭
          // 基于增量的检查已无法看到取消固定。
          following = !readerScrolledUp(nextPort)
            && !followReaderHolds.has(nextPort)
        } else {
          animatedH = Math.min(nextPort.scrollHeight, inherited.extent)
          reservePx = inherited.reservePx
          velocityPxPerSec = inherited.velocityPxPerSec
          following = true
        }
        if (following) {
          hold(nextPort)
          if (isLeader(nextPort)) {
            animatedH = applyVisual(
              nextPort,
              animatedH,
              reservePx,
              velocityPxPerSec,
              tuning.runwayPx,
              Number.POSITIVE_INFINITY,
              !(predictiveRef?.current ?? predictive),
              undefined,
              0,
              !hostOwnsScroll,
            )
            if (
              (predictiveRef?.current ?? predictive)
              && root.querySelector('[data-variant="think"]') === null
              && runwayOffsetOf(nextPort) > 0
            ) {
              const floor = Math.max(0, nextPort.scrollHeight - nextPort.clientHeight)
              const requestedMinLagPx = Math.max(
                FOLLOW_TRAJECTORY_MIN_LAG_PX,
                runwayOffsetOf(nextPort) - FOLLOW_TRAJECTORY_PHASE_PX,
              )
              const paintMaxLagPx = Math.max(0, safeShiftLimit(nextPort, shiftSurfacesOf(nextPort)) - FOLLOW_PAINT_GUARD_PX)
              const minLagPx = Math.min(requestedMinLagPx, paintMaxLagPx)
              const currentShift = currentShiftOf(shiftSurfacesOf(nextPort).at(-1) ?? nextPort)
              trajectoryPositionPx = floor - Math.min(paintMaxLagPx, Math.max(minLagPx, currentShift))
              trajectoryTargetVelocityPxPerMs = Math.max(0, speedCpsRef.current) * 0.4 / 1000
              trajectoryVelocityPxPerMs = trajectoryTargetVelocityPxPerMs
              trajectoryFloorPx = floor
              trajectoryGrowthAtMs = now
              trajectoryAccumulatedGrowthPx = 0
              trajectoryAccumulatedGrowthMs = 0
              trajectoryGrowthSamples = 0
              trajectoryWasActive = true
            }
            updateRevealScale(nextPort, elapsedMs)
            reportFollow(nextPort, activeRef.current)
            const runwayOffset = runwayOffsetOf(nextPort)
            const entranceLag = Math.max(
              0,
              nextPort.scrollHeight - animatedH - runwayOffset,
            ) + entranceClampLagPx()
            if (entranceLag <= FOLLOW_SETTLE_EPSILON_PX) finishEntrance()
          } else {
            finishEntrance()
          }
        } else {
          finishEntrance()
        }
        primed = true
        return activeRef.current
      }

      const repinSlack = readerReleased ? FOLLOW_REPIN_PX : FOLLOW_SLACK_PX
      const returnedToFloor = readerReleased
        && !readerGestureIntent
        && reportedLag <= FOLLOW_REPIN_PX
      if (!following && (!interacting || returnedToFloor) && reportedLag <= repinSlack) {
        following = true
        readerReleased = false
        followReaderHolds.delete(nextPort)
        animatedH = extent
        reservePx = 0
        velocityPxPerSec = 0
        trajectoryPositionPx = null
        trajectoryFloorPx = null
        trajectoryWasActive = false
        followScrollLedgers.set(nextPort, nextPort.scrollTop)
        hold(nextPort)
      } else if (following && interacting && (readerGestureIntent || readerScrolledUp(nextPort))) {
        // 方向性滚轮/触摸意图具有权威性，即使自动
        // 跟随已覆盖小幅物理滚动增量。
        following = false
        readerGestureIntent = false
        readerReleased = true
        followReaderHolds.set(nextPort, { atMs: performance.now() })
        handBackVisual(nextPort)
        animatedH = nextPort.scrollHeight
        reservePx = 0
        velocityPxPerSec = 0
        drop(nextPort)
        finishEntrance()
      }

      if (!activeRef.current || !following) {
        followScrollLedgers.set(nextPort, nextPort.scrollTop)
        reportFollow(nextPort, activeRef.current)
        return activeRef.current
      }
      detectHostScroll(nextPort, floor)
      if (hostOwnsScroll) {
        followScrollLedgers.set(nextPort, nextPort.scrollTop)
        reportFollow(nextPort, false)
        return false
      }
      hold(nextPort)
      if (!isLeader(nextPort)) {
        finishEntrance()
        return true
      }
      // runway 与等量变换在视觉上抵消。它是零点，
      // 不是残留运动：衰减到其下会滚过最终
      // 静止位置，并在移除 runway 时回弹。
      //
      // 预留随揭示压力缩放——空闲时不保留任何空间，
      // 因为静止时的推测空间在交还时是可见缺陷——
      // 但 runway MARGIN 在同一帧中 1:1 跟随预留，
      // 因此它们的差值（唯一能移动像素的部分）保持
      // 恒定。只增长预留而不增长 margin 会使整个
      // 列滑行；同时增长两者则不可见。
      const predictGrowth = predictiveRef?.current ?? predictive
      const statusElement = turnStatusOf(nextPort)
      const hasStatus = statusElement !== null
      if (hasStatus) followHadStatus.add(nextPort)
      if (statusElement !== null) lastStatusHeightPx = statusElement.offsetHeight
      const statusJustRemoved = predictGrowth && statusWasPresent === true && !hasStatus
      if (statusJustRemoved) {
        // 即将移除的 status 行会在一次提交中带走自己的 layout 高度以及
        // 搭载其上的 margin，使它们离开滚动范围。在同一帧中
        // 在下一个 surface 上重新打开 margin，尺寸覆盖两者，
        // 否则 floor 会下沉该高度，对话记录会在固定状态下
        // 下滑，直到替换 margin 落地。
        reservePx = Math.max(reservePx, tuning.runwayPx) + lastStatusHeightPx
      }
      statusWasPresent = hasStatus
      const reserveEnabled = hasStatus
        || statusJustRemoved
        || reservePx > FOLLOW_SETTLE_EPSILON_PX
        || speedCpsRef.current > FOLLOW_RESERVE_MIN_CPS
      const pressureReserveTarget = predictGrowth && reserveEnabled
        ? computeFollowReserve(speedCpsRef.current, tuning.runwayPx)
        : 0
      // 零向下回弹（根因）：当此跟随器拥有端口时，
      // 它将 scrollTop 固定到 floor，floor 1:1 跟随自有的底部
      // margin。在固定状态下收缩该 margin 会向下钳制 scrollTop
      // 并使整个对话记录下滑——这是此模块绝不能绘制的
      // 唯一运动；没有剩余位移可释放它，因为
      // 预留已覆盖 margin（base = margin − reservation
      // 保持不变）。因此自有的 margin 在此只会增长：预测
      // 关闭和揭示压力下降会将其冻结在当前尺寸，
      // 退场推迟到读者交还（用户驱动的滚动）或
      // 下一次拥有。增长保持不可见，因为预留
      // 在同一帧增长，且基线差值从不移动。
      const effectiveReserveTarget = Math.max(reservePx, pressureReserveTarget)
      const reserveStep = 1 - Math.exp(-elapsedMs / tuning.reserveResponseMs)
      reservePx += (effectiveReserveTarget - reservePx) * reserveStep
      // 终端 DRAIN：producer 已停止，但揭示队列仍欠
      // 文本。从此处起，拥有的 margin 不再能保持完整
      // 流式 runway——它会被限制在此完成实际测量的
      // 空间内，因此最终文本收敛到其自然 floor，而不是
      // 预留固定的 72px，之后再退回。
      //
      // 预算从真实测量播种（DOM 中已有的偏移加上上次
      // 观测提交增加的长度），之后只会
      // 收缩。它也永远不会低于此端口已做出的
      // 预留，因为 `runwayOffset < reservePx` 正是
      // 会重绘整条消息的不匹配。
      const terminalState = refreshTerminalRevealLedger()
      if (terminalState.drain) {
        if (!followTerminalPhases.has(nextPort)) {
          const seeded = Math.min(
            FOLLOW_STATUS_RUNWAY_PX,
            Math.max(runwayOffsetOf(nextPort), 0) + Math.max(0, lastCommitGrowthPx),
          )
          followTerminalPhases.set(nextPort, 'terminal-drain')
          followTerminalBudgets.set(nextPort, seeded)
          followTrace('terminal-drain', { budget: Math.round(seeded), reserve: Math.round(reservePx), backlog: followRemainingRevealChars })
        }
      }
      const terminalBudget = followTerminalPhases.has(nextPort)
        ? Math.max(
            Math.min(followTerminalBudgets.get(nextPort) ?? FOLLOW_STATUS_RUNWAY_PX, FOLLOW_STATUS_RUNWAY_PX),
            reservePx,
          )
        : FOLLOW_STATUS_RUNWAY_PX
      if (predictGrowth || runwayOffsetOf(nextPort) > 0.5) {
        ensureRunway(nextPort, shiftSurfacesOf(nextPort), terminalBudget)
      }
      const runwayOffset = runwayOffsetOf(nextPort)
      const contentHeight = nextPort.scrollHeight
      const floorNow = Math.max(0, contentHeight - nextPort.clientHeight)
      setFollowScrollTop(nextPort, floorNow)
      if (followFloorHistory.get(nextPort) !== floorNow) invalidatePaintLimit(nextPort)
      // 记录本次提交实际增加的长度，使终端预算从
      // 观测到的几何而非流式常量播种。
      lastCommitGrowthPx = lastObservedContentHeight > 0
        ? Math.max(0, contentHeight - lastObservedContentHeight)
        : 0
      lastObservedContentHeight = contentHeight
      const trajectoryActive = predictGrowth
        && root.querySelector('[data-variant="think"]') === null
        && runwayOffset > 0
      let trajectoryShift: number | undefined
      if (trajectoryActive) {
        const requestedMinLagPx = Math.max(
          FOLLOW_TRAJECTORY_MIN_LAG_PX,
          runwayOffset - FOLLOW_TRAJECTORY_PHASE_PX,
        )
        // 相位带的上界来自 paint 空间，而不是 runway 推导的
        // 常量：`minLag + 39` 可能超过到 status/composer
        // chrome 的真实间隙，并恰好在相位带要吸收的折行节奏下
        // 被裁剪成硬追赶（见 docs §3.1）。
        const paintLimit = safeShiftLimit(nextPort, shiftSurfacesOf(nextPort))
        const maxLagPx = Math.max(0, paintLimit - FOLLOW_PAINT_GUARD_PX)
        const minLagPx = Math.min(requestedMinLagPx, maxLagPx)
        if (trajectoryPositionPx === null || trajectoryFloorPx === null) {
          const currentShift = currentShiftOf(shiftSurfacesOf(nextPort).at(-1) ?? nextPort)
          trajectoryPositionPx = floorNow - Math.min(maxLagPx, Math.max(minLagPx, currentShift))
          trajectoryTargetVelocityPxPerMs = Math.max(0, speedCpsRef.current) * 0.4 / 1000
          trajectoryVelocityPxPerMs = trajectoryTargetVelocityPxPerMs
          trajectoryGrowthAtMs = now
        } else if (floorNow > trajectoryFloorPx + 0.5) {
          const intervalMs = Math.max(1, now - (trajectoryGrowthAtMs ?? now))
          if (trajectoryGrowthSamples > 0) {
            trajectoryAccumulatedGrowthPx += floorNow - trajectoryFloorPx
            trajectoryAccumulatedGrowthMs += intervalMs
            const measuredVelocity = trajectoryAccumulatedGrowthPx
              / trajectoryAccumulatedGrowthMs
            // 单个换行间隔会被 layout 量化，也可能跨越
            // 一帧丢失。不要用该阶梯采样替换轨迹目标：
            // 在几次换行上对其进行低通，使视觉速度
            // 在 host 繁忙或重试行改变 layout 时
            // 保持连续。
            const targetBlend = 1 - Math.exp(-intervalMs / 240)
            trajectoryTargetVelocityPxPerMs += (
              measuredVelocity - trajectoryTargetVelocityPxPerMs
            ) * targetBlend
          }
          trajectoryGrowthSamples += 1
          trajectoryGrowthAtMs = now
        } else if (floorNow < trajectoryFloorPx - 0.5) {
          trajectoryPositionPx = floorNow - minLagPx
          trajectoryGrowthAtMs = now
          trajectoryAccumulatedGrowthPx = 0
          trajectoryAccumulatedGrowthMs = 0
          trajectoryGrowthSamples = 0
        }
        trajectoryFloorPx = floorNow
        const phaseTarget = revealedCharsRef === undefined
          ? floorNow
          : revealPhase.advance(floorNow, revealedCharsRef.current).targetPx
        const trajectoryStep = computeFollowTrajectoryStep(elapsedMs, {
          positionPx: trajectoryPositionPx,
          velocityPxPerMs: trajectoryVelocityPxPerMs,
          targetPx: phaseTarget,
          targetVelocityPxPerMs: trajectoryTargetVelocityPxPerMs,
          minLagPx,
          maxLagPx,
          paintFloorPx: floorNow,
        })
        trajectoryPositionPx = trajectoryStep.positionPx
        trajectoryVelocityPxPerMs = trajectoryStep.velocityPxPerMs
        trajectoryShift = trajectoryStep.shiftPx
        trajectoryWasActive = true
        const baselineShift = runwayOffset - Math.min(runwayOffset, Math.max(0, reservePx))
        animatedH = contentHeight - runwayOffset - Math.max(0, trajectoryShift - baselineShift)
        velocityPxPerSec = trajectoryVelocityPxPerMs * 1000
      } else {
        if (trajectoryWasActive) {
          const currentShift = currentShiftOf(shiftSurfacesOf(nextPort).at(-1) ?? nextPort)
          animatedH = contentHeight - runwayOffset - Math.max(0, currentShift)
          velocityPxPerSec = trajectoryVelocityPxPerMs * 1000
          trajectoryPositionPx = null
          trajectoryWasActive = false
        }
        if (entranceClamp !== null) {
          // 钳制就是 entrance 滞后：弹簧驱动包装器的
          // 真实高度，每次底部写入（我们的和 host 吸附）都跟随
          // 增长的 floor，滚动域滞后保持排空。
          const clamp = entranceClamp
          const remainingPx = Math.max(0, clamp.extent - clamp.revealedPx)
          const clampStep = computeFollowStep(dt, {
            lag: remainingPx,
            speedEma: speedCpsRef.current,
            velocityPxPerSec,
          }, tuning)
          if (remainingPx <= 0.1) {
            clamp.revealedPx = clamp.extent
            clamp.element.style.maxHeight = `${clamp.basePx + clamp.extent}px`
            velocityPxPerSec = 0
          } else {
            clamp.revealedPx = Math.min(clamp.extent, clamp.revealedPx + clampStep.advancePx)
            clamp.element.style.maxHeight = `${clamp.basePx + clamp.revealedPx}px`
            velocityPxPerSec = clampStep.velocityPxPerSec
          }
          animatedH = contentHeight - runwayOffset
        } else {
          const lag = Math.max(0, contentHeight - animatedH - runwayOffset)
          const step = computeFollowStep(dt, {
            lag,
            speedEma: speedCpsRef.current,
            velocityPxPerSec,
          }, tuning)
          if (lag <= 0.1) {
            animatedH = contentHeight - runwayOffset
            velocityPxPerSec = 0
          } else {
            // 零向下回弹：预留不是真实 lag。在
            // 稳态尾部固定下，它已经作为基线抵消后的间隙运行
            // （shift = margin − reservation + reveal lag），因此强迫弹簧
            // 在自然 floor 之前提前 `reservePx` 停止——即尾部固定前的
            // “将预留保持为 lag”语义——会重复计算它，并在预测
            // 关闭的瞬间把差值重绘为瞬间向下步进。
            // 预测关闭。弹簧始终排空到自然
            // floor；绘制位移通过限速释放来衰减。
            animatedH = Math.min(
              contentHeight - runwayOffset,
              animatedH + step.advancePx,
            )
            velocityPxPerSec = step.velocityPxPerSec
          }
        }
      }
      animatedH = applyVisual(
        nextPort,
        animatedH,
        reservePx,
        velocityPxPerSec,
        tuning.runwayPx,
        Number.POSITIVE_INFINITY,
        !predictGrowth,
        trajectoryShift,
        elapsedMs,
        !hostOwnsScroll,
      )
      if (trajectoryActive) {
        const currentShift = followLastShiftPx.get(nextPort) ?? (trajectoryShift ?? 0)
        trajectoryPositionPx = floorNow - currentShift
      }
      updateRevealScale(nextPort, elapsedMs)
      reportFollow(nextPort, true)
      // 保留先前绘制的尾部作为完成交接基线。
      // 活动循环是唯一在 host live->settled 替换断开旧 surface
      // 之前看到它的地方。
      // 每帧锚点保持——仅完成窗口。实时
      // 流式输出时，本帧 applyVisual 中的同步已经
      // 抵消折行；在此运行保护会与其对抗（其 pad/raise 写入
      // 会改变下一帧的 lag 记账），并明显降低
      // 揭示效果。完成级联则不同：在替换帧中初始化的
      // 已沉降侧分支从挂载起 active=false，因此其
      // 首次轮询在 paint 前运行，并补偿较早分支的
      // observer 太晚（或权限不足）而无法修复的替换跳变。
      // 跟踪阅读表面的渲染位置，使完成保护在流交接时
      // 继承精确的最后绘制基线（绝不过期，
      // 也绝不采用已跳变的基线）。补偿不是
      // 由此轮询完成（活动循环自身同步旁边的保护
      // 会与其对抗并降低揭示效果），非 leader 分支也不得
      // 刷新基线：其测量会存储拥有保护即将修正的
      // 那个跳变，并使其下一次
      // 遍历失效。
      if (isLeader(nextPort)) {
        if (!activeRef.current) enforceReadingAnchor(nextPort)
        else measureReadingAnchor(nextPort)
      }
      const remainingEntranceLag = Math.max(
        0,
        nextPort.scrollHeight - animatedH - runwayOffsetOf(nextPort),
      ) + entranceClampLagPx()
      if (remainingEntranceLag <= FOLLOW_SETTLE_EPSILON_PX) finishEntrance()
      // 在回复流式输出或 entrance 沉降期间保持武装；
      // 两者都完成后，协调器会停放该循环。
      return true
    }

    // 在此 layout 阶段初始化所有权和最终提交高度。
    // producer-complete 的文本分支可能在下一帧前挂载并排空；
    // 推迟首次 pass 会让它在替换前一所有者后未初始化就卸载，
    // 把大型最终追加留在旧 scrollTop 处。
    // 之后共享时钟会保持此所有者成帧；只要回复既不流式输出
    // 也未被跟随，循环仍会自行停放。
    frameTaskRef.id = coordinator.registerTask({
      onSimulate: (_dtMs, now) => frame(now),
    })
    frame(performance.now())
    return () => {
      releaseEntranceClamp()
      if (!controlScrollRef.current) {
        stopFollowTask()
        if (port !== null) followActivePorts.delete(port)
        unsubscribeCommit?.()
        resize?.disconnect()
        mutations?.disconnect()
        if (port !== null) {
          for (const name of GESTURE_EVENTS) port.removeEventListener(name, markGesture)
        }
        if (interactTimer !== null) clearTimeout(interactTimer)
        const disabledHost = rootRef.current?.closest<HTMLElement>('[data-conversation-scroll]') ?? port
        if (disabledHost !== null) {
          clearVisual(disabledHost)
          followLeaders.delete(disabledHost)
          debugRuntime.reportFollow(disabledHost, null)
        }
        releaseRevealScale()
        return
      }
      stopFollowTask()
      if (port !== null) followActivePorts.delete(port)
      unsubscribeCommit?.()
      if (interactTimer !== null) clearTimeout(interactTimer)
      resize?.disconnect()
      mutations?.disconnect()
      if (port !== null) {
        for (const name of GESTURE_EVENTS) port.removeEventListener(name, markGesture)
      }
      const root = rootRef.current
      const host = root?.closest<HTMLElement>('[data-conversation-scroll]') ?? port
      if (host === null) return
      holding = null
      if (!isLeader(host)) return
      const preserveReader = interacting && (readerGestureIntent || readerScrolledUp(host))
      if (!following || !primed) {
        if (!following && primed) {
          // 已释放读者的跟随器必须将该事实带过
          // 此闭包的死亡：在此清理后挂载的排空分支
          // 否则会把保持的视口读作自己的
          // at-bottom 状态，并硬吸附到 floor。
          followReaderHolds.set(host, { atMs: performance.now() })
        }
        clearVisual(host)
        followLeaders.delete(host)
        releaseRevealScale()
        debugRuntime.reportFollow(host, null)
        return
      }
      if (preserveReader) {
        handBackVisual(host)
        followReaderHolds.set(host, { atMs: performance.now() })
        clearVisual(host)
        followLeaders.delete(host)
        releaseRevealScale()
        debugRuntime.reportFollow(host, null)
        return
      }

      // 完成可能在同一次提交中落地最终 Tool/command 高度。
      // 保留逻辑范围并在卸载后排空它，而不是在
      // 首次沉降 paint 前清除合成器状态。
      // NOTE：不要在此按保持的 reserve 向下钳制 animatedH——
      // reserve 是被抵消的空间（base = margin − reservation 保持平坦），
      // 将其视为真实 lag 会在主导权交给排空分支的
      // 确切时刻绘制整个 runway 高度的步进。沉降循环
      // 直接按收缩的范围限制 animatedH。
      // 沉降状态（在交接前声明，使完成路径可以
      // 对照其测量范围）：
      let settleQuietMs = 0
      let settleSig = ''
      const finalEntranceGrowth = startedAsEntrance
        && environmentCommitGrowthPx(host) > FOLLOW_SETTLE_EPSILON_PX
      if (!activeRef.current && !finalEntranceGrowth) {
        followTraceUntilMs = Math.max(followTraceUntilMs, performance.now() + 10000)
        followTrace('fast-gate', { sh: host.scrollHeight, st: Math.round(host.scrollTop), pad: Math.round(flowPadOf(host)) })
        const stableTail = turnStatusOf(host) === null
          && followTerminalPhases.get(host) !== 'host-cascade'
          && !followHadStatus.has(host)
        const ownedRunway = runwayOffsetOf(host)
        if (
          stableTail
          && (ownedRunway > FOLLOW_SETTLE_EPSILON_PX || flowPadOf(host) > FOLLOW_SETTLE_EPSILON_PX)
        ) {
          // 稳定的终端文本没有剩余 host surface 可供级联。在同一任务中
          // 移除拥有的空间并落到自然 floor；
          // 没有第二次 pad 退场动画会把消息
          // 带离目标再带回。
          restoreRunway(host)
          setFlowPad(host, 0)
          finishAtNaturalFloor(host, !startedAsEntrance, true)
          followLeaders.delete(host)
          followCompletionSettle.delete(host)
          releaseRevealScale()
          debugRuntime.reportFollow(host, null)
          return
        }
        restoreRunway(host)
        setFlowPad(host, 0)
        finishAtNaturalFloor(host, !startedAsEntrance, true)
        followLeaders.delete(host)
        followCompletionSettle.delete(host)
        releaseRevealScale()
        debugRuntime.reportFollow(host, null)
        return
      }
      const completionShift = currentShiftOf(shiftSurfacesOf(host).at(-1) ?? host)
      // 在同一任务 paint 中冻结，绝不提升——与上方 observer 相同的
      // 竞态；沉降的首个 rAF 帧资助重新打开。
      // Entrance 交接是挂载瞬态，期间没有进行中的折叠：
      // 其首次覆盖必须立即绘制（soften 契约）。
      const completionShiftCeiling = startedAsEntrance && completionShift <= FOLLOW_SETTLE_EPSILON_PX
        ? Number.POSITIVE_INFINITY
        : completionShift
      if (hostOwnsScroll) {
        clearVisual(host)
        setFollowScrollTop(host, Math.max(0, host.scrollHeight - host.clientHeight))
        host.removeAttribute(FOLLOW_OWNED_ATTR)
        followLeaders.delete(host)
        releaseRevealScale()
        debugRuntime.reportFollow(host, null)
        return
      }
      // 完成提交经常替换最后一个 surface（live→settled
      // 替换重新键控行），写在旧元素上的拥有 margin
      // 会在同一 layout pass 中随其消亡。不要将该损失存为 flow
      // pad：下一次 ensureRunway 会在同一 paint 前任务中打开
      // 完成 runway。将死 margin 转为 pad 会产生第二个
      // 拥有范围，之后必须作为可见的“缓慢回弹”退场。
      followTraceUntilMs = performance.now() + 15000
      // 终端阶段账本。drain 阶段（producer 已停止，揭示队列
      // 仍欠文本）只能向上收敛到自然 floor，因此其
      // 实测预算在交接后存活；只要真正移动 layout 的是
      // 真实 host 事务，就进入级联阶段。
      followTerminalPhases.set(
        host,
        finalEntranceGrowth || statusWasPresent === true || turnStatusOf(host) !== null || followHadStatus.has(host)
          ? 'host-cascade'
          : 'terminal-drain',
      )
      if (!followTerminalBudgets.has(host)) {
        followTerminalBudgets.set(host, Math.min(FOLLOW_STATUS_RUNWAY_PX, Math.max(0, reservePx)))
      }
      // 用此任务实际提交的内容播种增长 credit，使沉降的
      // 最初几帧可以支付其正在退场的 runway，而不是
      // 等待之后帧的增长来资助它。
      followCompletionGrowthCredit.set(host, Math.max(0, environmentCommitGrowthPx(host)))
      if (pruneDeadRunway(host)) {
        followTrace('cleanup-dead-margin', { sh: host.scrollHeight, st: Math.round(host.scrollTop), pad: Math.round(flowPadOf(host)) })
        reservePx = 0
      }
      // 完成交接至少保持一个真实 runway 打开，使
      // 最终高度有预留 paint 空间可排空：margin 为零时，
      // 整个最终高度会在一次 paint 中作为位移落地（offset
      // 空间坍缩到 paint 限制），正是此 drain 要防止的
      // 瞬移。排空分支从此处开始逐步提升其预留。
      const completionTuning = debugRuntime.activeTuning()
      const previousCompletionRunway = runwayOffsetOf(host)
      // 完成 pad 已在折叠线以下持有已退场范围；
      // 交接只打开 pad 未覆盖的 runway 空间，否则
      // 相同像素会被添加两次，恢复后的 floor 会过冲。
      ensureRunway(
        host,
        shiftSurfacesOf(host),
        Math.max(reservePx, Math.max(0, completionTuning.runwayPx - flowPadOf(host))),
      )
      const completionRunway = runwayOffsetOf(host)
      // 阅读锚点的基线已经活动（活动循环每帧刷新它，
      // 保护 observer 保持其最新）；仅当此端口
      // 没有基线时才在此播种，使首次
      // 完成提交有真实的屏幕空间基线可供比较，
      // 而不是静默采用已跳变的位置。
      measureReadingAnchor(host)
      // 在 paint 前将弹簧范围重建到新偏移域：
      // 添加 margin 会使 targetHeight 下降相同量，因此 animatedH
      // 必须同步下降，否则 margin 的 px 会作为瞬间位移释放。
      animatedH = Math.max(0, animatedH - (completionRunway - previousCompletionRunway))
      if (!hostOwnsScroll) settleAtFloor(host)
      animatedH = applyVisual(
        host,
        animatedH,
        reservePx,
        velocityPxPerSec,
        completionRunway,
        completionShiftCeiling,
        false,
        undefined,
        0,
        !hostOwnsScroll,
      )
      reportFollow(host, false)
      const runwayOffset = runwayOffsetOf(host)
      const remainingLag = Math.max(0, host.scrollHeight - animatedH - runwayOffset)
      if (
        remainingLag <= FOLLOW_SETTLE_EPSILON_PX
        && runwayOffset <= FOLLOW_SETTLE_EPSILON_PX
        && reservePx <= FOLLOW_SETTLE_EPSILON_PX
      ) {
        finishAtNaturalFloor(host, !startedAsEntrance, !hostOwnsScroll)
        followLeaders.delete(host)
        releaseRevealScale()
        debugRuntime.reportFollow(host, null)
        return
      }

      for (const name of GESTURE_EVENTS) {
        host.addEventListener(name, markGesture, { passive: true })
      }
      const settleTaskRef: { id: string | null } = { id: null }
      const stopSettleTask = (): void => {
        if (settleTaskRef.id === null) return
        coordinator.unregisterTask(settleTaskRef.id)
        settleTaskRef.id = null
      }
      const stopSettleListeners = (): void => {
        stopSettleTask()
        for (const name of GESTURE_EVENTS) host.removeEventListener(name, markGesture)
        resize?.disconnect()
        mutations?.disconnect()
        if (interactTimer !== null) {
          clearTimeout(interactTimer)
          interactTimer = null
        }
      }
      // 为整个完成级联重新武装 paint 前观察。活动
      // effect 的 observer 已在上方断开，但在分离的沉降循环
      // 拥有端口期间，status/尾部提交仍会继续。
      if (typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(() => {
          invalidateSurfaceCache(host)
          restoreBeforePaint()
        })
        resize.observe(host)
        const proxy = resizeProxyOf(host)
        if (proxy !== null) resize.observe(proxy)
      }
      if (typeof MutationObserver !== 'undefined') {
        const flow = flowElementOf(host)
        if (flow !== null) {
          mutations = new MutationObserver(() => {
            invalidateSurfaceCache(host)
            restoreBeforePaint()
          })
          mutations.observe(flow, { childList: true, subtree: true })
        }
      }
      // 从此处起，此闭包的 observer 是最后手段的
      // 完成保护（见上方 `handedOff`），且此沉降拥有端口，
      // 直到它完成。
      followCompletionSettle.add(host)
      followCompletionSettleRows.set(host, countUserRows(host))
      handedOff = true
      let settleLast = performance.now()
      // 沉降 pad 转移状态位于完成交接之前；下方循环
      // 只逐帧驱动它。`settleRetiring` 标记最终
      // 滑行：级联已安静，因此保持每个 host
      // 提交像素稳定的 pad 会按有界沉降速率交还给
      // layout，固定视口向下滑行到相对于 composer 的
      // 自然静止位置。
      const settleFrame = (now: number): boolean => {
        if (!isLeader(host)) {
          stopSettleListeners()
          return false
        }
        if (interacting && (readerGestureIntent || readerScrolledUp(host))) {
          readerGestureIntent = false
          handBackVisual(host)
          clearVisual(host)
          followCompletionSettle.delete(host)
          followLeaders.delete(host)
          releaseRevealScale()
          debugRuntime.reportFollow(host, null)
          stopSettleListeners()
          return false
        }
        const dt = Math.min(FOLLOW_MAX_FRAME_MS, Math.max(0, now - settleLast))
        const tuning = debugRuntime.activeTuning()
        settleLast = now
        detectHostScroll(host, Math.max(0, host.scrollHeight - host.clientHeight))
        if (hostOwnsScroll) {
          clearVisual(host)
          setFollowScrollTop(host, Math.max(0, host.scrollHeight - host.clientHeight))
          host.removeAttribute(FOLLOW_OWNED_ATTR)
          followCompletionSettle.delete(host)
          followLeaders.delete(host)
          releaseRevealScale()
          debugRuntime.reportFollow(host, null)
          stopSettleListeners()
          return false
        }
        // HOST 完成级联：完成前后，host 会将 status
        // 行替换为 process/tail 行，自动折叠 think 披露，
        // 并挂载 metrics 尾部——每次都是固定 floor 下的
        // 同帧 layout 收缩。在最后一个 surface 下方重新打开每个
        // 丢失像素（视野外；范围、floor 和固定 scrollTop 恢复），
        // 并保持所有权，直到级联安静
        // FOLLOW_SETTLE_QUIET_MS，使 host 自身的 floor 吸附
        // 永不将 host 动作绘制成整个对话记录的单帧猛跳。
        // ANCHOR SCREEN HOLD：完成级联会移动阅读锚点的
        // 视口位置（status 替换、live→settled 替换、
        // 钳制跳变）。阅读表面基线存在于共享的
        // followGuardAnchors 账本中；排除位移后的增量会过滤
        // 引擎自身的滑行，因此每帧轮询只响应真实 host
        // 运动。pad 退场期间，范围运动是我们自己的滑行——
        // 保持机制退出。
        const guardDelta = !settleRetiring && !followActivePorts.has(host)
          ? enforceReadingAnchor(host, true)
          : null
        settleQuietMs = !settleRetiring && (guardDelta === null || Math.abs(guardDelta) <= 0.5) ? settleQuietMs + dt : 0
        // 只有当敌对的 host 事务仍在屏幕上时，沉降才拥有端口。
        // 没有 status 行剩余时，这就是普通的终端
        // 文本 drain：收敛到自然 floor，而不是保留
        // 沉降路径否则会重新主张的固定流式 runway。
        if (followTerminalPhases.get(host) !== 'host-cascade') {
          followTerminalPhases.set(host, turnStatusOf(host) === null ? 'terminal-drain' : 'host-cascade')
        }
        // 零向下回弹（根因）：scrollTop 固定到 floor，
        // floor 1:1 跟随拥有的 margin，因此沉降绝不能
        // 收缩 margin——那会向下钳制 scrollTop，且没有
        // 剩余位移可释放（预留覆盖 margin，因此 base = margin
        // − reservation 永不移动）。改为让 margin 移动到
        // status 行下方：同一 layout pass 中 marginTop −δ 和 marginBottom +δ
        // 保持滚动范围恒定，因此 floor、固定
        // scrollTop 和每个内容像素都保持原位，同时 status 向上滑行
        // 闭合预留间隙——完成归位，且向下运动
        // 为零。
        const settleStatus = turnStatusOf(host)
        const ownedRunwayPx = runwayOffsetOf(host)
        if (ownedRunwayPx > FOLLOW_SETTLE_EPSILON_PX) {
          // CREDIT 有界转移（U3）。将 margin 移入 pad 是对 HOST
          // 事务的补偿——status 替换或行
          // 替换在固定状态下窃取 layout 高度。该 credit 必须
          // 被赚取：一旦级联安静且 drain 关闭，
          // 剩余 margin 不再是对任何事物的补偿，因此它
          // 由终端预算设上限，而不是完整转移
          // 然后按 `FOLLOW_RUNWAY_RETIRE_MS` 定时器退场。
          // 定时器路径仅作为 host 级联的回退保留。
          const terminalDrain = followTerminalPhases.get(host) === 'terminal-drain'
          const earnedBudgetPx = Math.min(
            FOLLOW_STATUS_RUNWAY_PX,
            Math.max(followTerminalBudgets.get(host) ?? FOLLOW_STATUS_RUNWAY_PX, reservePx),
          )
          const requestedTransferPx = settleStatus === null
            ? ownedRunwayPx
            : Math.min(
                reservePx,
                ((tuning.runwayPx || FOLLOW_STATUS_RUNWAY_PX) / FOLLOW_RUNWAY_RETIRE_MS) * dt,
              )
          const cappedTransferPx = terminalDrain
            ? Math.min(requestedTransferPx, Math.max(0, ownedRunwayPx - earnedBudgetPx))
            : requestedTransferPx
          const transferredPx = transferRunwayToFlowPad(host, cappedTransferPx)
          // 不要存入完成 pad。margin 释放和 pad 移除
          // 在同一 layout pass 中发生，因此没有额外范围需要在之后
          // 退场，也不会有级联安静后的第二次缓慢回弹。
          if (transferredPx > 0) setFlowPad(host, Math.max(0, flowPadOf(host) - transferredPx))
          reservePx = Math.max(0, reservePx - transferredPx)
          followTerminalBudgets.set(
            host,
            Math.max(reservePx, Math.min(earnedBudgetPx, runwayOffsetOf(host))),
          )
          // targetHeight = scrollHeight - runway。等量的 margin 到 pad
          // 转移保持 scrollHeight 不变，并将 runway 降低 δ，因此
          // 逻辑范围恰好上升 δ（不是 2δ）。此重建和
          // applyVisual 的偏移历史重建都是必需的：省略任一
          // 都会使弹簧停滞，或将残留运动泄漏到安静
          // 窗口（审计 burst-gap/ramp quiescence-move）。
          animatedH += transferredPx
        }
        const runwayOffset = runwayOffsetOf(host)
        const lag = Math.max(0, host.scrollHeight - animatedH - runwayOffset)
        // PAD 退场（收尾归位的最终滑行）：级联安静、drain
        // 关闭——保持每个 host 提交像素稳定的 pad 会按有界
        // 沉降速率交还给 layout。floor 随其下沉，
        // 固定视口向下滑行到相对于 composer 的自然静止
        // 位置；平滑且限速，绝不是原始 host 吸附绘制的
        // 单帧猛跳。
        if (
          !settleRetiring
          && lag <= FOLLOW_SETTLE_EPSILON_PX
          && reservePx <= FOLLOW_SETTLE_EPSILON_PX
          && settleQuietMs >= FOLLOW_SETTLE_QUIET_MS
          && flowPadOf(host) > FOLLOW_SETTLE_EPSILON_PX
        ) {
          followTrace('retire-start', { pad: Math.round(flowPadOf(host)), sh: host.scrollHeight, st: Math.round(host.scrollTop) })
          settleRetiring = true
        }
        if (settleRetiring) {
          const padPx = flowPadOf(host)
          const retirePx = Math.min(
            padPx,
            ((tuning.runwayPx || FOLLOW_STATUS_RUNWAY_PX) / FOLLOW_RUNWAY_RETIRE_MS) * dt,
          )
          if (padPx - retirePx <= FOLLOW_SETTLE_EPSILON_PX) {
            setFlowPad(host, 0)
            settleRetiring = false
          } else {
            setFlowPad(host, padPx - retirePx)
          }
        }
        if (
          lag <= FOLLOW_SETTLE_EPSILON_PX
          && (reservePx <= FOLLOW_SETTLE_EPSILON_PX || settleStatus === null)
          && flowPadOf(host) <= FOLLOW_SETTLE_EPSILON_PX
          && settleQuietMs >= FOLLOW_SETTLE_QUIET_MS
        ) {
          followTrace('finish', { st: Math.round(host.scrollTop), sh: host.scrollHeight, pad: Math.round(flowPadOf(host)) })
          animatedH = host.scrollHeight
          velocityPxPerSec = 0
          finishAtNaturalFloor(host, !startedAsEntrance, !hostOwnsScroll)
          followLeaders.delete(host)
          releaseRevealScale()
          debugRuntime.reportFollow(host, null)
          stopSettleListeners()
          return false
        }
        const step = computeFollowStep(dt, {
          lag,
          speedEma: speedCpsRef.current,
          velocityPxPerSec,
        }, tuning)
        animatedH = Math.min(
          host.scrollHeight - runwayOffset,
          animatedH + step.advancePx,
        )
        velocityPxPerSec = step.velocityPxPerSec
        if (!hostOwnsScroll) settleAtFloor(host)
        // 一旦 host 写入，就绝不再写 scrollTop。沉降
        // 仍会计算合成器位移并重建弹簧；host
        // 拥有 scrollport。增长范围的完成提交
        // 会改变 host floor；host 吸附，而 applyVisual 以
        // 匹配的位移上升回应——与活动循环为折行绘制的
        // 同步完全相同。
        animatedH = applyVisual(
          host,
          animatedH,
          reservePx,
          velocityPxPerSec,
          runwayOffset,
          Number.POSITIVE_INFINITY,
          false,
          undefined,
          0,
          !hostOwnsScroll,
        )
        if (traceActive()) {
          const sig = `${Math.round(host.scrollTop)}|${host.scrollHeight}|${Math.round(flowPadOf(host))}|${Math.round(reservePx)}|${settleRetiring}`
          if (sig !== settleSig) {
            followTrace('settle', { st: Math.round(host.scrollTop), sh: host.scrollHeight, pad: Math.round(flowPadOf(host)), reserve: Math.round(reservePx), lag: Math.round(lag * 10) / 10, retiring: settleRetiring })
            settleSig = sig
          }
        }
        reportFollow(host, false)
        return true
      }
      settleTaskRef.id = coordinator.registerTask({
        onSimulate: (_dtMs, now) => settleFrame(now),
      })
    }
  }, [active, rootRef, speedCpsRef, revealScaleRef, predictive, predictiveRef, controlScroll])

  useLayoutEffect(() => {
    const host = rootRef.current?.closest<HTMLElement>('[data-conversation-scroll]') ?? null
    if (host !== null) {
      followFlowFillUsers.set(host, (followFlowFillUsers.get(host) ?? 0) + 1)
    }
    return () => {
      if (host === null) return
      const remaining = Math.max(0, (followFlowFillUsers.get(host) ?? 1) - 1)
      if (remaining > 0) {
        followFlowFillUsers.set(host, remaining)
        return
      }
      followFlowFillUsers.delete(host)
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!followLeaders.has(host) && !followFlowFillUsers.has(host)) restoreFlowFill(host)
        })
      })
    }
  }, [rootRef])
}
