/** 插件自有的设置 RPC 通道共用的通信词汇。 */

/** 由 Host 半注册的专用 RPC 通道，仅限回环地址。 */
export const STREAM_SETTINGS_RPC_CHANNEL = '/smooth-stream'

/** {@link STREAM_SETTINGS_RPC_CHANNEL} 接受的端点。 */
export const STREAM_SETTINGS_RPC = {
  read: 'settings.read',
  write: 'settings.write',
  debugRead: 'debug.read',
  debugWrite: 'debug.write',
  upgrade: 'plugin.upgrade',
} as const

/** 当前活动 profile 提供本插件的方式。 */
export type StreamInstallationKind = 'npm' | 'development' | 'unmanaged'

/** 返回给浏览器的、已脱敏的插件自有配置状态。 */
export interface StreamSettingsView {
  /** 当前运行在 Host 进程中的包版本。 */
  version: string
  /** 该包在当前活动 profile 中的来源类别。 */
  installation: StreamInstallationKind
  /** Host 设置提供者是否允许写入。 */
  writable: boolean
  /** smooth-stream 当前是否接管会话渲染。 */
  enabled: boolean
  /** smooth-stream 是否同时接管会话的贴底跟随。 */
  controlScroll: boolean
  /** 用于揭示节奏与跟随物理的平滑预设。 */
  preset: import('./settings.ts').StreamSmoothingPreset
  /** 揭示动效如何遵循操作系统的“减少动效”偏好。 */
  motionPreference: import('./settings.ts').StreamMotionPreference
  /** 推理块在流式输出期间的折叠方式。 */
  thinkRunning: import('./fold-policy.ts').FoldState
  /** 推理块停止流式输出后的折叠方式。 */
  thinkSettled: import('./fold-policy.ts').FoldState
  /** 展开后的推理正文高度。 */
  thinkHeight: import('./fold-policy.ts').FoldHeight
  /** 已完成的 Turn 的过程内容是否在插件控制下保留折叠状态。 */
  turnFold: import('./fold-policy.ts').FoldOverride
  /** 新的回答/思考文字是否淡入其原本颜色。 */
  logarithmicFade: boolean
  /** 是否可以安全地提供固定的 npm 更新命令。 */
  canUpgrade: boolean
}

/** 诊断 RPC 返回的仅调试用设置。 */
export interface StreamDebugSettingsView {
  diagnosticsEnabled?: boolean
  debugEnabled: boolean
  tuning: import('./settings.ts').StreamDebugTuning
}

/** 包更新成功的确认；加载新代码需要重启。 */
export interface StreamUpgradeView {
  restartRequired: true
}
