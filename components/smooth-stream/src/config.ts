/**
 * 共享的插件配置契约。Host 侧基于该形状定义 Schemastery schema
 * （默认值放在这里，使两侧保持对称）；当 Host 的启动配置桥缺失时
 * （纯客户端组合），客户端侧回退到同一组默认值。
 */

import type { StreamSmoothingPreset } from './client/useSmoothStreamContent.ts'

/** 保留的旧渲染模式取值，以确保既有 overlay 仍然有效。 */
export type StreamMode = 'typewriter' | 'teleprompter'

/** 由 Host schema 校验并桥接到浏览器侧的插件配置。 */
export interface StreamConfig {
  /** 兼容字段；两个取值都使用当前的自适应揭示引擎。 */
  readonly mode: StreamMode
  /** 揭示节奏的平滑预设。 */
  readonly preset: StreamSmoothingPreset
  /**
   * 运行时未使用；保留以确保既有 overlay 能加载。实时揭示会跟踪
   * 观测到的到达量，并忽略这个初始值。
   */
  readonly revealCharsPerSec: number
  /**
   * 运行时未使用；保留以确保既有 overlay 能加载。follow 采用
   * smooth-damp，而不是匀速巡航。
   */
  readonly scrollSpeedPxPerSec: number
  /** 运行时未使用；保留以确保既有 overlay 继续加载。 */
  readonly maxScrollSpeedPxPerSec: number
  /**
   * follow 引擎是否写入对话滚动位置。
   * 基于投影的内核（0.1.7 及以后）默认使用 Harness 原生滚动。
   * 在 profile 或设置页把该字段设为 true 可恢复接管。
   * 旧版设置注册表保留其默认开启的开关。
   */
  readonly controlScroll: boolean
}

/** Host schema 与客户端回退共享的默认值。 */
export const DEFAULT_STREAM_CONFIG: StreamConfig = {
  mode: 'typewriter',
  preset: 'silky',
  revealCharsPerSec: 80,
  scrollSpeedPxPerSec: 48,
  maxScrollSpeedPxPerSec: 1000,
  controlScroll: false,
}

/**
 * Host 写入所提供 index HTML 的 window 全局变量。浏览器启动图
 * 不携带按条目配置，因此对于组合式 web 插件，这段内联脚本是唯一的
 * Host 到客户端配置通道。
 */
export const STREAM_BOOT_GLOBAL = '__DSH_SMOOTH_STREAM_CONFIG__'
