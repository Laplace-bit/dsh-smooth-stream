/** 插件自有的 smooth-stream 设置 RPC 的分阶段表单状态。 */

import { createSnapshotStore, type SnapshotStore } from './clientStore.ts'
import { type FoldHeight, type FoldOverride, type FoldState } from '../fold-policy.ts'
import {
  DEFAULT_STREAM_DEBUG_TUNING,
  DEFAULT_STREAM_SETTINGS,
  type StreamDebugTuning,
  type StreamMotionPreference,
  type StreamSettings,
  type StreamSmoothingPreset,
} from '../settings.ts'
import type {
  StreamDebugSettingsView,
  StreamInstallationKind,
  StreamSettingsView,
} from '../settings-api.ts'
import type { SmoothStreamSettingsApi } from './smooth-stream-settings-api.ts'

/** smooth-stream 卡片渲染的内容。Host RPC 加载期间它保持可见。 */
export interface SmoothStreamCardState {
  status: 'loading' | 'ready' | 'unavailable'
  writable: boolean
  dirty: boolean
  saving: boolean
  failed: boolean
  enabled: boolean
  controlScroll: boolean
  preset: StreamSmoothingPreset
  motionPreference: StreamMotionPreference
  thinkRunning: FoldState
  thinkSettled: FoldState
  thinkHeight: FoldHeight
  turnFold: FoldOverride
  logarithmicFade: boolean
  debugEnabled: boolean
  debugTuning: StreamDebugTuning
  debugAvailable: boolean
  version: string | undefined
  installation: StreamInstallationKind
  canUpgrade: boolean
  upgrading: boolean
  upgradeFailed: boolean
  restartRequired: boolean
}

/** 注入到设置槽渲染器的注册侧接口。 */
export interface SmoothStreamCardFace {
  hooks: {
    smoothStreamCard: SnapshotStore<SmoothStreamCardState>
  }
  edit: (patch: Partial<StreamSettings>) => void
  save: () => void
  discard: () => void
  reload: () => void
  upgrade: () => void
}

/** 把插件受保护的 Host 接口桥接到分阶段设置表单。 */
export class SmoothStreamCardController {
  private readonly store = createSnapshotStore<SmoothStreamCardState>(this.projection())
  private loaded: StreamSettingsView | undefined
  private loadedDebug: StreamDebugSettingsView | undefined
  private stagedBase: Pick<StreamSettings, 'enabled' | 'controlScroll' | 'preset' | 'motionPreference' | 'thinkRunning' | 'thinkSettled' | 'thinkHeight' | 'turnFold' | 'logarithmicFade'> | undefined
  private stagedDebug: Pick<StreamSettings, 'debugEnabled' | 'debugTuning'> | undefined
  private saving = false
  private failed = false
  private upgrading = false
  private upgradeFailed = false
  private restartRequired = false
  private loadGeneration = 0
  private loadStatus: 'loading' | 'ready' | 'unavailable' = 'loading'

  constructor(private readonly api: SmoothStreamSettingsApi) {}

  /** 卡片注册后开始后台读取。 */
  start(): void {
    void this.load()
  }

  /** 周边可选服务卸载后，忽略迟到的响应。 */
  stop(): void {
    this.loadGeneration += 1
  }

  /** 当前卡片快照，流式偏好单元格也会消费。 */
  getSnapshot(): SmoothStreamCardState {
    return this.store.getSnapshot()
  }

  /** 订阅状态变化。 */
  subscribe(listener: () => void): () => void {
    return this.store.subscribe(listener)
  }

  /** 构建供设置槽渲染器消费的接口面。 */
  inject(): SmoothStreamCardFace {
    return {
      hooks: { smoothStreamCard: this.store },
      edit: (patch) => {
        if (this.saving) return
        if (patch.enabled !== undefined || patch.preset !== undefined || patch.motionPreference !== undefined || patch.thinkRunning !== undefined || patch.thinkSettled !== undefined || patch.thinkHeight !== undefined || patch.turnFold !== undefined || patch.logarithmicFade !== undefined) {
          this.stagedBase = {
            ...this.baseValues(),
            ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
            ...(patch.preset === undefined ? {} : { preset: patch.preset }),
            ...(patch.motionPreference === undefined ? {} : { motionPreference: patch.motionPreference }),
            ...(patch.thinkRunning === undefined ? {} : { thinkRunning: patch.thinkRunning }),
            ...(patch.thinkSettled === undefined ? {} : { thinkSettled: patch.thinkSettled }),
            ...(patch.thinkHeight === undefined ? {} : { thinkHeight: patch.thinkHeight }),
            ...(patch.turnFold === undefined ? {} : { turnFold: patch.turnFold }),
            ...(patch.logarithmicFade === undefined ? {} : { logarithmicFade: patch.logarithmicFade }),
          }
        }
        if (this.loadedDebug !== undefined && (patch.debugEnabled !== undefined || patch.debugTuning !== undefined)) {
          this.stagedDebug = {
            ...this.debugValues(),
            ...(patch.debugEnabled === undefined ? {} : { debugEnabled: patch.debugEnabled }),
            ...(patch.debugTuning === undefined ? {} : { debugTuning: { ...this.debugValues().debugTuning, ...patch.debugTuning } }),
          }
        }
        this.failed = false
        this.publish()
      },
      save: () => { void this.save() },
      discard: () => {
        if (this.stagedBase === undefined && this.stagedDebug === undefined && !this.failed) return
        this.stagedBase = undefined
        this.stagedDebug = undefined
        this.failed = false
        this.publish()
      },
      reload: () => { void this.load() },
      upgrade: () => { void this.upgrade() },
    }
  }

  private projection(): SmoothStreamCardState {
    return {
      status: this.loadStatus,
      writable: this.loaded?.writable ?? false,
      dirty: this.stagedBase !== undefined || this.stagedDebug !== undefined,
      saving: this.saving,
      failed: this.failed,
      ...this.baseValues(),
      ...this.debugValues(),
      debugAvailable: this.loadedDebug !== undefined,
      version: this.loaded?.version,
      installation: this.loaded?.installation ?? 'unmanaged',
      canUpgrade: this.loaded?.canUpgrade ?? false,
      upgrading: this.upgrading,
      upgradeFailed: this.upgradeFailed,
      restartRequired: this.restartRequired,
    }
  }

  private baseValues(): Pick<StreamSettings, 'enabled' | 'controlScroll' | 'preset' | 'motionPreference' | 'thinkRunning' | 'thinkSettled' | 'thinkHeight' | 'turnFold' | 'logarithmicFade'> {
    return this.stagedBase ?? {
      enabled: this.loaded?.enabled ?? DEFAULT_STREAM_SETTINGS.enabled,
      controlScroll: false,
      preset: this.loaded?.preset ?? DEFAULT_STREAM_SETTINGS.preset,
      motionPreference: this.loaded?.motionPreference ?? DEFAULT_STREAM_SETTINGS.motionPreference,
      thinkRunning: this.loaded?.thinkRunning ?? DEFAULT_STREAM_SETTINGS.thinkRunning,
      thinkSettled: this.loaded?.thinkSettled ?? DEFAULT_STREAM_SETTINGS.thinkSettled,
      thinkHeight: this.loaded?.thinkHeight ?? DEFAULT_STREAM_SETTINGS.thinkHeight,
      turnFold: this.loaded?.turnFold ?? DEFAULT_STREAM_SETTINGS.turnFold,
      logarithmicFade: this.loaded?.logarithmicFade ?? DEFAULT_STREAM_SETTINGS.logarithmicFade,
    }
  }

  private debugValues(): Pick<StreamSettings, 'debugEnabled' | 'debugTuning'> {
    return this.stagedDebug ?? {
      debugEnabled: this.loadedDebug?.debugEnabled ?? DEFAULT_STREAM_SETTINGS.debugEnabled,
      debugTuning: this.loadedDebug?.tuning ?? DEFAULT_STREAM_DEBUG_TUNING,
    }
  }

  /** 由实时 SettingsCell 桥接消费的完整设置投影。 */
  values(): StreamSettings {
    // 已停用的开关不可编辑；保存的文档保留 profile 中已有的值，
    // 卡片永远不会写入它。
    return {
      thinkAutoExpand: DEFAULT_STREAM_SETTINGS.thinkAutoExpand,
      diagnosticsEnabled: this.loadedDebug?.diagnosticsEnabled ?? false,
      ...this.baseValues(),
      ...this.debugValues(),
    }
  }

  private async load(): Promise<void> {
    const generation = ++this.loadGeneration
    this.loadStatus = 'loading'
    this.loaded = undefined
    this.loadedDebug = undefined
    this.publish()
    try {
      const view = await this.api.read()
      if (generation !== this.loadGeneration) return
      this.loaded = view
      this.loadStatus = 'ready'
      this.publish()
      try {
        const debug = await this.api.readDebug()
        if (generation !== this.loadGeneration) return
        this.loadedDebug = debug
      } catch {
        if (generation !== this.loadGeneration) return
        // 较旧的 Host 只暴露原始设置端点。保持卡片可用，并在 Host 升级前
        // 隐藏仅调试用的控件。
        this.loadedDebug = undefined
      }
    } catch {
      if (generation !== this.loadGeneration) return
      this.loaded = undefined
      this.loadedDebug = undefined
      this.loadStatus = 'unavailable'
    }
    this.publish()
  }

  private async save(): Promise<void> {
    if ((this.stagedBase === undefined && this.stagedDebug === undefined)
      || this.saving || this.loaded?.writable !== true) return
    const base = this.stagedBase
    const debug = this.stagedDebug
    this.saving = true
    this.failed = false
    this.publish()
    try {
      if (base !== undefined) {
        const combined = debug !== undefined && this.loadedDebug !== undefined
        this.loaded = await this.api.write(combined ? { ...base, ...debug } : base)
        this.stagedBase = undefined
        if (combined) {
          this.loadedDebug = {
            diagnosticsEnabled: this.loadedDebug?.diagnosticsEnabled ?? false,
            debugEnabled: debug.debugEnabled,
            tuning: { ...debug.debugTuning },
          }
          this.stagedDebug = undefined
        }
      }
      if (debug !== undefined && this.loadedDebug !== undefined && this.stagedDebug !== undefined) {
        this.loadedDebug = await this.api.writeDebug(debug)
        this.stagedDebug = undefined
      }
    } catch {
      this.failed = true
    }
    this.saving = false
    this.publish()
  }

  private async upgrade(): Promise<void> {
    if (this.loaded?.canUpgrade !== true || this.upgrading) return
    this.upgrading = true
    this.upgradeFailed = false
    this.restartRequired = false
    this.publish()
    try {
      const result = await this.api.upgrade()
      this.restartRequired = result.restartRequired
    } catch {
      this.upgradeFailed = true
    }
    this.upgrading = false
    this.publish()
  }

  private publish(): void {
    this.store.set(this.projection())
  }
}
