/** 面向 Host 侧 smooth-stream 设置 RPC 的浏览器端适配器。 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { DEFAULT_THINK_FOLD, DEFAULT_TURN_FOLD, isFoldHeight, isFoldOverride, isFoldState } from '../fold-policy.ts'
import type { StreamDebugTuning, StreamSettings } from '../settings.ts'
import {
  STREAM_SETTINGS_RPC,
  STREAM_SETTINGS_RPC_CHANNEL,
  type StreamDebugSettingsView,
  type StreamSettingsView,
  type StreamUpgradeView,
} from '../settings-api.ts'

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function settingsView(value: unknown): StreamSettingsView {
  const data = record(value)
  if (data === undefined
    || typeof data.version !== 'string'
    || !['npm', 'development', 'unmanaged'].includes(data.installation as string)
    || typeof data.writable !== 'boolean'
    || typeof data.enabled !== 'boolean'
    || typeof data.controlScroll !== 'boolean'
    || (data.preset !== undefined && !['realtime', 'balanced', 'silky'].includes(data.preset as string))
    || !['auto', 'force-smooth', 'force-reduced'].includes(data.motionPreference as string)
    || (data.thinkRunning !== undefined && !isFoldState(data.thinkRunning))
    || (data.thinkSettled !== undefined && !isFoldState(data.thinkSettled))
    || (data.thinkHeight !== undefined && !isFoldHeight(data.thinkHeight))
    || (data.turnFold !== undefined && !isFoldOverride(data.turnFold))
    || (data.logarithmicFade !== undefined && typeof data.logarithmicFade !== 'boolean')
    || typeof data.canUpgrade !== 'boolean') {
    throw new Error('dsh-smooth-stream: malformed settings response')
  }
  return {
    ...data,
    preset: (data.preset ?? 'balanced') as StreamSettingsView['preset'],
    logarithmicFade: data.logarithmicFade ?? true,
    thinkRunning: data.thinkRunning ?? DEFAULT_THINK_FOLD.running,
    thinkSettled: data.thinkSettled ?? DEFAULT_THINK_FOLD.settled,
    thinkHeight: data.thinkHeight ?? DEFAULT_THINK_FOLD.height,
    turnFold: data.turnFold ?? DEFAULT_TURN_FOLD,
  } as unknown as StreamSettingsView
}

function upgradeView(value: unknown): StreamUpgradeView {
  const data = record(value)
  if (data?.restartRequired !== true) throw new Error('dsh-smooth-stream: malformed update response')
  return { restartRequired: true }
}

function debugSettingsView(value: unknown): StreamDebugSettingsView {
  const data = record(value)
  const tuning = record(data?.tuning)
  if (data === undefined
    || (data.diagnosticsEnabled !== undefined && typeof data.diagnosticsEnabled !== 'boolean')
    || typeof data.debugEnabled !== 'boolean'
    || tuning === undefined
    || typeof tuning.revealScale !== 'number'
    || typeof tuning.queuePressure !== 'number'
    || typeof tuning.maxRevealCps !== 'number'
    || typeof tuning.springStiffness !== 'number'
    || typeof tuning.springDamping !== 'number'
    || typeof tuning.springMass !== 'number'
    || typeof tuning.runwayPx !== 'number'
    || typeof tuning.reserveResponseMs !== 'number'
    || typeof tuning.backpressureMinScale !== 'number') {
    throw new Error('dsh-smooth-stream: malformed debug settings response')
  }
  return {
    diagnosticsEnabled: data.diagnosticsEnabled ?? false,
    debugEnabled: data.debugEnabled,
    tuning: tuning as unknown as StreamDebugTuning,
  }
}

function accepted(result: Awaited<ReturnType<ConnectionHandle['rpc']['call']>>): unknown {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

/** 由分阶段的设置卡片 controller 消费的窄客户端契约。 */
export interface SmoothStreamSettingsApi {
  read(): Promise<StreamSettingsView>
  write(settings: Pick<StreamSettings, 'enabled' | 'controlScroll' | 'motionPreference' | 'thinkRunning' | 'thinkSettled' | 'thinkHeight' | 'turnFold' | 'logarithmicFade'> & Partial<Pick<StreamSettings, 'debugEnabled' | 'debugTuning'>>): Promise<StreamSettingsView>
  readDebug(): Promise<StreamDebugSettingsView>
  writeDebug(settings: Pick<StreamSettings, 'debugEnabled' | 'debugTuning'>): Promise<StreamDebugSettingsView>
  upgrade(): Promise<StreamUpgradeView>
}

/** 在通用 Connection RPC 服务之上构建带类型的门面。 */
export function createSmoothStreamSettingsApi(connection: ConnectionHandle): SmoothStreamSettingsApi {
  return {
    async read(): Promise<StreamSettingsView> {
      return settingsView(accepted(await connection.rpc.call(STREAM_SETTINGS_RPC_CHANNEL, STREAM_SETTINGS_RPC.read, {})))
    },
    async write(settings: Pick<StreamSettings, 'enabled' | 'controlScroll' | 'preset' | 'motionPreference' | 'thinkRunning' | 'thinkSettled' | 'thinkHeight' | 'turnFold' | 'logarithmicFade'> & Partial<Pick<StreamSettings, 'debugEnabled' | 'debugTuning'>>): Promise<StreamSettingsView> {
      return settingsView(accepted(await connection.rpc.call(
        STREAM_SETTINGS_RPC_CHANNEL,
        STREAM_SETTINGS_RPC.write,
        {
          enabled: settings.enabled,
          controlScroll: settings.controlScroll,
          preset: settings.preset,
          motionPreference: settings.motionPreference,
          thinkRunning: settings.thinkRunning,
          thinkSettled: settings.thinkSettled,
          thinkHeight: settings.thinkHeight,
          turnFold: settings.turnFold,
          logarithmicFade: settings.logarithmicFade,
          ...(settings.debugEnabled === undefined || settings.debugTuning === undefined
            ? {}
            : { debugEnabled: settings.debugEnabled, debugTuning: settings.debugTuning }),
        },
      )))
    },
    async readDebug(): Promise<StreamDebugSettingsView> {
      return debugSettingsView(accepted(await connection.rpc.call(
        STREAM_SETTINGS_RPC_CHANNEL,
        STREAM_SETTINGS_RPC.debugRead,
        {},
      )))
    },
    async writeDebug(settings: Pick<StreamSettings, 'debugEnabled' | 'debugTuning'>): Promise<StreamDebugSettingsView> {
      return debugSettingsView(accepted(await connection.rpc.call(
        STREAM_SETTINGS_RPC_CHANNEL,
        STREAM_SETTINGS_RPC.debugWrite,
        { debugEnabled: settings.debugEnabled, tuning: settings.debugTuning },
      )))
    },
    async upgrade(): Promise<StreamUpgradeView> {
      return upgradeView(accepted(await connection.rpc.call(STREAM_SETTINGS_RPC_CHANNEL, STREAM_SETTINGS_RPC.upgrade, {})))
    },
  }
}
