/**
 * smooth-stream 插件的用户自有设置，暴露给 Host 设置服务，并可在 Web 设置的
 * "plugin configuration" 页面中编辑。它是 {@link StreamConfig} 在运行时
 * 仍可编辑的补充：后者在加载时组合，只通过 boot 全局桥接一次，
 * 而这些偏好保存在持久化的用户设置文档中，并实时生效。
 */

import {
  DEFAULT_THINK_FOLD,
  DEFAULT_TURN_FOLD,
  type FoldHeight,
  type FoldOverride,
  type FoldState,
} from './fold-policy.ts'

/** 由 Host 注册、通过插件 RPC 提供的设置命名空间。 */
export const STREAM_SETTINGS_NS = 'smooth-stream'

/** 仅在诊断开关启用时暴露的运行时调节项。 */
export interface StreamDebugTuning {
  /** 应用于揭示节奏的乘数（1 = 预设默认值）。 */
  revealScale: number
  /** 自适应揭示队列中积压压力的乘数。 */
  queuePressure: number
  /** 揭示节奏的上限，单位为字符/秒。 */
  maxRevealCps: number
  /** 会话跟随器使用的弹簧刚度。 */
  springStiffness: number
  /** 会话跟随器使用的弹簧阻尼。 */
  springDamping: number
  /** 会话跟随器使用的弹簧质量。 */
  springMass: number
  /** 固定会话界面（chrome）之前预测预留的距离，单位为像素。 */
  runwayPx: number
  /** 打开/关闭预测预留区的响应时间，单位为 ms。 */
  reserveResponseMs: number
  /** 当视觉滞后占满安全的 paint 余量时的最低揭示乘数。 */
  backpressureMinScale: number
}

/** 默认值与生产引擎完全一致。 */
export const DEFAULT_STREAM_DEBUG_TUNING: StreamDebugTuning = {
  revealScale: 1,
  queuePressure: 0.85,
  maxRevealCps: 600,
  springStiffness: 130,
  springDamping: 24,
  springMass: 1,
  runwayPx: 72,
  reserveResponseMs: 180,
  backpressureMinScale: 0.55,
}

/**
 * 打字机式揭示如何响应操作系统的 reduced-motion 偏好。
 * 致谢：三态设计由 @Zn-Dk 在 #21/#22 中提出。
 */
export type StreamMotionPreference =
  /** 跟随操作系统偏好：偏好 reduced-motion 的用户直接获得原始文本（无障碍优先）。 */
  | 'auto'
  /** 始终运行平滑引擎，忽略操作系统偏好。 */
  | 'force-smooth'
  /** 始终渲染原始文本，忽略操作系统偏好。 */
  | 'force-reduced'

/**
 * 平滑节奏与阻尼配置档。
 */
export type StreamSmoothingPreset = 'realtime' | 'balanced' | 'silky'

/**
 * 用户可设置的偏好。刻意与 {@link StreamConfig} 分离，
 * 因为两者变化的时机不同：组合期的值经 boot 全局传递，
 * 实时 UI 编辑则经受保护的插件 RPC 传递。
 */
export interface StreamSettings {
  /**
   * 此插件是否接管并包装 Harness 的会话渲染器。
   * 关闭后，所有渲染职责交还给内置 UI。
   */
  enabled: boolean
  /** 兼容旧设置协议；会话贴底始终交给 Harness。 */
  controlScroll: boolean
  /**
   * 用于揭示节奏与跟随物理的平滑预设。
   */
  preset: StreamSmoothingPreset
  /**
   * 揭示如何遵循操作系统的 reduced-motion 偏好。`auto` 保留无障碍优先的
   * 默认行为；`force-smooth` 让引擎保持运行——在某些机器上，系统级的
   * reduce-motion 开关（性能工具、RDP 会话、强制浏览器标志）本会静默绕过它。
   */
  motionPreference: StreamMotionPreference
  /**
   * 已废弃，改用 {@link thinkRunning}。保留为可接受字段，以便旧版
   * `settings.yaml` 配置段整体导入：迁移会校验该配置段中的每个键，
   * 出现未知键就会拒绝全部键。没有任何代码读取此值。
   * @deprecated 改用 {@link thinkRunning}。
   */
  thinkAutoExpand: boolean
  /**
   * 推理（"Think"）块在作为流式尾部时如何折叠。
   * `expanded` 会在其流开始时展开；`collapsed` 保持关闭，
   * 手动展开则会保持到下一次阶段切换。
   */
  thinkRunning: FoldState
  /**
   * 块停止流式输出后如何折叠。`expanded` 让刚写入的内容保持可读；
   * `collapsed` 将其恢复为单行摘要。
   */
  thinkSettled: FoldState
  /**
   * 展开内容区的高度。`limited` 让块保持在自己的 300px 容器内；
   * `full` 让其在原位增长，并把滚动交给会话。
   */
  thinkHeight: FoldHeight
  /**
   * 已完成的 Turn 是否保持其过程展开。`follow` 交由内核的
   * work-details 策略决定；另外两个值会在每个 Turn 覆盖一次该策略，
   * 之后手动折叠重新生效。
   */
  turnFold: FoldOverride
  /** 答案与展开的思考正文使用的对数式文本渐隐。 */
  logarithmicFade: boolean
  /** 独立于可见面板在后台采集性能数据。 */
  diagnosticsEnabled?: boolean
  /** 是否启用实时渲染器诊断面板。 */
  debugEnabled: boolean
  /** 由诊断面板编辑的取值。 */
  debugTuning: StreamDebugTuning
}

/** 由 Host schema 与客户端兜底逻辑共享的默认值。 */
export const DEFAULT_STREAM_SETTINGS: StreamSettings = {
  enabled: true,
  controlScroll: false,
  preset: 'silky',
  motionPreference: 'auto',
  thinkAutoExpand: true,
  thinkRunning: DEFAULT_THINK_FOLD.running,
  thinkSettled: DEFAULT_THINK_FOLD.settled,
  thinkHeight: DEFAULT_THINK_FOLD.height,
  turnFold: DEFAULT_TURN_FOLD,
  logarithmicFade: true,
  diagnosticsEnabled: false,
  debugEnabled: false,
  debugTuning: DEFAULT_STREAM_DEBUG_TUNING,
}
