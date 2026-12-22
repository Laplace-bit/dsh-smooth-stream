import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_STREAM_CONFIG, type StreamConfig } from './config.ts'
import { injectStreamConfig } from './boot-config.ts'
import { isFoldHeight, isFoldOverride, isFoldState } from './fold-policy.ts'
import { STREAM_PACKAGE_NAME, STREAM_PACKAGE_VERSION } from '../../../shared/package-meta.ts'
import { inspectProfileInstallation, updateNpmProfilePackage } from './profile-installation.ts'
import { registerSettingsChannel } from '../../../shared/settings-channel.ts'
import {
  createStreamSettingsScope,
  streamSettingsSchema,
  streamSettingsFields,
  resolveStreamSettings,
} from './settings-bridge.ts'
import {
  STREAM_SETTINGS_RPC,
  STREAM_SETTINGS_RPC_CHANNEL,
  type StreamDebugSettingsView,
  type StreamSettingsView,
} from './settings-api.ts'
import {
  STREAM_SETTINGS_NS,
  type StreamDebugTuning,
  type StreamSettings,
} from './settings.ts'

/** 插件挂载期间由 Host loader 显示的显示名。 */
export const name = 'dsh-smooth-output'

/**
 * 从覆盖层的 `config` 段接受的插件配置。Cordis 在加载时会用此 schema 校验该值，
 * 并用共享默认值填充缺省字段，因此非法值会让加载显式失败。
 *
 * 用户自有的偏好项走同一份扁平入口配置：`0.1.6` 及更早的内核会把它们镜像到已注册
 * 的命名空间，而 `0.1.7` 及更高版本会从该入口把它们投影为 profile-patch 形式。
 * 声明为扁平（而非嵌套）正是投影接缝所接受的形式。
 */
export interface Config extends StreamConfig, Partial<Omit<StreamSettings, 'preset' | 'controlScroll'>> {}

export const Config: Schema<Config> = Schema.object({
  mode: Schema.union(['typewriter', 'teleprompter'] as const).default(DEFAULT_STREAM_CONFIG.mode),
  revealCharsPerSec: Schema.number()
    .min(5)
    .max(200)
    .default(DEFAULT_STREAM_CONFIG.revealCharsPerSec),
  scrollSpeedPxPerSec: Schema.number()
    .min(1)
    .max(200)
    .default(DEFAULT_STREAM_CONFIG.scrollSpeedPxPerSec),
  maxScrollSpeedPxPerSec: Schema.number()
    .min(1)
    .max(2000)
    .default(DEFAULT_STREAM_CONFIG.maxScrollSpeedPxPerSec),
  // 供投影接缝使用的用户自有字段，以扁平且 volatile 的形式声明。插件自身的
  // bundle patch 有意不为它们写入任何值：键缺失才能把“用户从未选择”与
  // “用户已选择”区分开。
  ...streamSettingsFields,
})

/**
 * 用户自有设置段的 schema，以旧版设置 *registry* 的形式注册。它与 {@link Config}
 * 的扁平字段共享，使两个接缝不会产生偏差。
 */
export const StreamSettingsSchema: Schema<StreamSettings> = streamSettingsSchema

/**
 * Host 侧：打印解析后的配置，并把它桥接到浏览器侧。Web boot 图不携带任何按入口
 * 区分的配置，因此校验后的值会作为 boot 全局变量注入每个受服务的 index 响应中，
 * 由 client 入口在 apply 时读取。
 * @param ctx - 组合时携带 web server 服务的 Host context。
 * @param config - 已通过 schema 校验并填充默认值的配置。
 */
export function apply(ctx: Context, config: Config): void {
  console.log(
    `[dsh-smooth-stream] plugin loaded! mode=${config.mode} preset=${resolveStreamSettings(config).preset} `
    + `seed=${config.revealCharsPerSec}cps scroll=${config.scrollSpeedPxPerSec}px/s `
    + `maxScroll=${config.maxScrollSpeedPxPerSec}px/s`,
  )
  ctx.inject(['webServer'], (httpCtx) => {
    httpCtx.effect(
      () => httpCtx.webServer.tapIndex(html => injectStreamConfig(html, { ...config, ...resolveStreamSettings(config) })),
      'dsh-smooth-stream: boot config bridge',
    )
  })
  // 核心 settings RPC 会刻意过滤第三方命名空间。保留接缝自身的持久层作为权威，
  // 但改为通过插件自己的仅回环连接通道暴露这一个 schema。该 bridge 兼容两代接缝：
  // `0.1.7` 的投影没有 `register()`，在那里调用它曾导致整个 apply 中断。
  ctx.inject(['settings'], (settingsCtx) => {
    const scope = createStreamSettingsScope(settingsCtx, config)
    const mountChannel = (channelCtx: Context): void => {
      let upgrade: Promise<void> | undefined

      const view = (): StreamSettingsView => {
        const installation = inspectProfileInstallation(settingsCtx.baseUrl, STREAM_PACKAGE_NAME)
        const resolved = scope.get()
        return {
          version: STREAM_PACKAGE_VERSION,
          installation: installation.kind,
          writable: scope.writable(),
          enabled: resolved.enabled,
          controlScroll: false,
          preset: resolved.preset ?? config.preset,
          motionPreference: resolved.motionPreference,
          thinkRunning: resolved.thinkRunning,
          thinkSettled: resolved.thinkSettled,
          thinkHeight: resolved.thinkHeight,
          turnFold: resolved.turnFold,
          logarithmicFade: resolved.logarithmicFade,
          canUpgrade: installation.kind === 'npm',
        }
      }

      const debugView = (): StreamDebugSettingsView => {
        const resolved = scope.get()
        return {
          diagnosticsEnabled: false, // 接受旧配置，但不再支持后台采集。
          debugEnabled: resolved.debugEnabled,
          tuning: { ...resolved.debugTuning },
        }
      }

      const validDebugTuning = (value: unknown): value is StreamDebugTuning => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
        const tuning = value as Record<string, unknown>
        return typeof tuning.revealScale === 'number'
          && tuning.revealScale >= 0.25 && tuning.revealScale <= 2
          && typeof tuning.queuePressure === 'number'
          && tuning.queuePressure >= 0 && tuning.queuePressure <= 2
          && typeof tuning.maxRevealCps === 'number'
          && tuning.maxRevealCps >= 120 && tuning.maxRevealCps <= 1000
          && typeof tuning.springStiffness === 'number'
          && tuning.springStiffness >= 40 && tuning.springStiffness <= 320
          && typeof tuning.springDamping === 'number'
          && tuning.springDamping >= 8 && tuning.springDamping <= 80
          && typeof tuning.springMass === 'number'
          && tuning.springMass >= 0.5 && tuning.springMass <= 3
          && typeof tuning.runwayPx === 'number'
          && tuning.runwayPx >= 0 && tuning.runwayPx <= 120
          && typeof tuning.reserveResponseMs === 'number'
          && tuning.reserveResponseMs >= 60 && tuning.reserveResponseMs <= 600
          && typeof tuning.backpressureMinScale === 'number'
          && tuning.backpressureMinScale >= 0.25 && tuning.backpressureMinScale <= 1
      }

      const handle: ConnectionRpcHandler = async (endpoint, payload) => {
        if (endpoint === STREAM_SETTINGS_RPC.read) return { ok: true, value: view() }
        if (endpoint === STREAM_SETTINGS_RPC.write) {
          if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
            || typeof (payload as { enabled?: unknown }).enabled !== 'boolean'
            || typeof (payload as { controlScroll?: unknown }).controlScroll !== 'boolean'
            || ((payload as { thinkRunning?: unknown }).thinkRunning !== undefined
              && !isFoldState((payload as { thinkRunning?: unknown }).thinkRunning))
            || ((payload as { thinkSettled?: unknown }).thinkSettled !== undefined
              && !isFoldState((payload as { thinkSettled?: unknown }).thinkSettled))
            || ((payload as { thinkHeight?: unknown }).thinkHeight !== undefined
              && !isFoldHeight((payload as { thinkHeight?: unknown }).thinkHeight))
            || ((payload as { turnFold?: unknown }).turnFold !== undefined
              && !isFoldOverride((payload as { turnFold?: unknown }).turnFold))
          ) {
            return {
              ok: false,
              error: {
                code: 'settings-rejected',
                message: 'enabled and controlScroll must be booleans; fold settings must be expanded|collapsed and limited|full',
                details: { ns: STREAM_SETTINGS_NS },
              },
            }
          }
          if (!scope.writable()) {
            return {
              ok: false,
              error: {
                code: 'settings-rejected',
                message: 'smooth-stream settings are read-only',
                details: { ns: STREAM_SETTINGS_NS },
              },
            }
          }
          try {
            const next = payload as {
              enabled: boolean
              controlScroll: boolean
              preset?: unknown
              motionPreference?: unknown
              thinkRunning?: unknown
              thinkSettled?: unknown
              thinkHeight?: unknown
              turnFold?: unknown
              logarithmicFade?: unknown
              debugEnabled?: unknown
              debugTuning?: unknown
            }
            if (
              next.preset !== undefined
              && next.preset !== 'realtime'
              && next.preset !== 'balanced'
              && next.preset !== 'silky'
            ) {
              return {
                ok: false,
                error: {
                  code: 'settings-rejected',
                  message: 'preset must be one of realtime | balanced | silky',
                  details: { ns: STREAM_SETTINGS_NS },
                },
              }
            }
            if (
              next.motionPreference !== undefined
              && next.motionPreference !== 'auto'
              && next.motionPreference !== 'force-smooth'
              && next.motionPreference !== 'force-reduced'
            ) {
              return {
                ok: false,
                error: {
                  code: 'settings-rejected',
                  message: 'motionPreference must be one of auto | force-smooth | force-reduced',
                  details: { ns: STREAM_SETTINGS_NS },
                },
              }
            }
            if (next.logarithmicFade !== undefined && typeof next.logarithmicFade !== 'boolean') {
              return {
                ok: false,
                error: {
                  code: 'settings-rejected',
                  message: 'logarithmicFade must be a boolean',
                  details: { ns: STREAM_SETTINGS_NS },
                },
              }
            }
            const hasDebug = next.debugEnabled !== undefined || next.debugTuning !== undefined
            if (hasDebug && (typeof next.debugEnabled !== 'boolean' || !validDebugTuning(next.debugTuning))) {
              return {
                ok: false,
                error: {
                  code: 'settings-rejected',
                  message: 'debugEnabled and debugTuning must be provided together and be valid',
                  details: { ns: STREAM_SETTINGS_NS },
                },
              }
            }
            await scope.update({
              enabled: next.enabled,
              controlScroll: false,
              ...(next.preset === undefined ? {} : { preset: next.preset }),
              ...(next.motionPreference === undefined ? {} : { motionPreference: next.motionPreference }),
              ...(next.thinkRunning === undefined ? {} : { thinkRunning: next.thinkRunning }),
              ...(next.thinkSettled === undefined ? {} : { thinkSettled: next.thinkSettled }),
              ...(next.thinkHeight === undefined ? {} : { thinkHeight: next.thinkHeight }),
              ...(next.turnFold === undefined ? {} : { turnFold: next.turnFold }),
              ...(next.logarithmicFade === undefined ? {} : { logarithmicFade: next.logarithmicFade }),
              ...(hasDebug ? { debugEnabled: next.debugEnabled, debugTuning: next.debugTuning } : {}),
            })
          } catch (cause) {
            // 接缝返回的拒绝信息是用户唯一能据此采取行动的信号（profile 只读、
            // 入口未知、版本过期），因此原样透传，而不是替换成泛化的失败描述。
            return {
              ok: false,
              error: {
                code: 'settings-rejected',
                message: `smooth-stream settings update failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                details: { ns: STREAM_SETTINGS_NS },
              },
            }
          }
          return { ok: true, value: view() }
        }
        if (endpoint === STREAM_SETTINGS_RPC.debugRead) return { ok: true, value: debugView() }
        if (endpoint === STREAM_SETTINGS_RPC.debugWrite) {
          if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
            return {
              ok: false,
              error: {
                code: 'settings-rejected',
                message: 'debug settings must be an object',
                details: { ns: STREAM_SETTINGS_NS },
              },
            }
          }
          const next = payload as { debugEnabled?: unknown; tuning?: unknown }
          if (typeof next.debugEnabled !== 'boolean' || !validDebugTuning(next.tuning)) {
            return {
              ok: false,
              error: {
                code: 'settings-rejected',
                message: 'debugEnabled and tuning are malformed',
                details: { ns: STREAM_SETTINGS_NS },
              },
            }
          }
          if (!scope.writable()) {
            return {
              ok: false,
              error: {
                code: 'settings-rejected',
                message: 'smooth-stream debug settings are read-only',
                details: { ns: STREAM_SETTINGS_NS },
              },
            }
          }
          try {
            await scope.update({ debugEnabled: next.debugEnabled, debugTuning: next.tuning })
          } catch {
            return {
              ok: false,
              error: {
                code: 'settings-rejected',
                message: 'smooth-stream debug settings update failed',
                details: { ns: STREAM_SETTINGS_NS },
              },
            }
          }
          return { ok: true, value: debugView() }
        }
        if (endpoint === STREAM_SETTINGS_RPC.upgrade) {
          const installation = inspectProfileInstallation(settingsCtx.baseUrl, STREAM_PACKAGE_NAME)
          if (installation.kind !== 'npm') {
            return { ok: false, error: { code: 'internal', message: 'smooth-stream is not an npm profile dependency', details: {} } }
          }
          if (upgrade !== undefined) {
            return { ok: false, error: { code: 'internal', message: 'smooth-stream update is already running', details: {} } }
          }
          upgrade = updateNpmProfilePackage(installation.profileDir, STREAM_PACKAGE_NAME)
          try {
            await upgrade
          } catch {
            return { ok: false, error: { code: 'internal', message: 'smooth-stream update failed', details: {} } }
          } finally {
            upgrade = undefined
          }
          return { ok: true, value: { restartRequired: true } }
        }
        return { ok: false, error: { code: 'internal', message: `unknown smooth-stream endpoint ${JSON.stringify(endpoint)}`, details: {} } }
      }
      registerSettingsChannel(channelCtx, STREAM_SETTINGS_RPC_CHANNEL, handle)
    }
    if (typeof (settingsCtx.settings as { register?: unknown }).register === 'function') {
      settingsCtx.inject(['connection'], mountChannel)
    } else {
      // 该通道同时使用这两个服务。即使服务已存在，当前 Harness 也会强制检查
      // Cordis 注入声明。
      settingsCtx.inject(['connection', 'webServer'], mountChannel)
    }
  })
}
