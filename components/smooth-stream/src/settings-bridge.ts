/**
 * 跨代适配 Harness settings 接缝的桥接层。
 *
 * `0.1.6` 及之前的内核把 `ctx.settings` 暴露为命名空间*注册表*：插件调用
 * `settings.register(ns, schema, { base, applies })`，拿回一个作用域，其
 * `get()`/`update()` 是持久化的权威来源。`0.1.7` 把该服务替换为对 profile
 * 配置条目的投影：插件自身的 `Config` schema 成为表单，用户编辑落在 profile
 * 补丁里，`register()` 不复存在。在那里调用它会在 apply 期间抛出
 * `settingsCtx.settings.register is not a function`，使整个插件处于半激活状态：
 * 既没有 RPC 通道，也没有设置卡片（issue：Web 半边在 0.1.7 上失效）。
 *
 * 本模块检测当前存在哪种接缝并双向适配，因此同一份构建既服务于桌面
 * `0.1.5-rc` 内核，也服务于 Web `0.1.7-alpha` 内核：
 *
 * - 传统（注册表）：`register()` 语义保持不变。安装时的 `base` 仍解析在用户层
 *   *之下*，从而让“用户从未选择”与“用户选择了组合值”保持可区分。
 * - 现代（投影）：同样的字段通过 {@link streamSettingsFields} 直接声明在插件的
 *   `Config` 上，并标记 `meta.volatile`，以便 profile 补丁可以承载它们。读取
 *   会投影条目的生效配置；写入走 `settings.update(entryId, patch, revision)`。
 *
 * `meta.volatile` 通过 `Schema#extra` 而非 `Schema#volatile` 设置：前者存在于
 * 本插件可能遇到的所有 schemastery 版本（3.18.1+），而 `volatile()` 到 3.18.4
 * 才出现——调用它会破坏桌面内核，该内核的 schemastery 为 3.18.2，且无论如何
 * 都会解析到本包自身的依赖（3.18.1）。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_STREAM_CONFIG, type StreamConfig } from './config.ts'
import {
  DEFAULT_THINK_FOLD,
  DEFAULT_TURN_FOLD,
  type FoldHeight,
  type FoldOverride,
  type FoldState,
} from './fold-policy.ts'
import {
  DEFAULT_STREAM_SETTINGS,
  STREAM_SETTINGS_NS,
  type StreamDebugTuning,
  type StreamSettings,
} from './settings.ts'

/** 单个折叠阶段的 schema；每个阶段自带默认值。 */
function foldStateSchema(defaultValue: FoldState): Schema<FoldState> {
  return Schema.union([
    Schema.const('expanded'),
    Schema.const('collapsed'),
  ] as const).default(defaultValue)
}

/** 展开正文高度的 schema。 */
function foldHeightSchema(defaultValue: FoldHeight): Schema<FoldHeight> {
  return Schema.union([
    Schema.const('limited'),
    Schema.const('full'),
  ] as const).default(defaultValue)
}

/** 轮次级折叠覆盖 schema。 */
function foldOverrideSchema(defaultValue: FoldOverride): Schema<FoldOverride> {
  return Schema.union([
    Schema.const('follow'),
    Schema.const('expanded'),
    Schema.const('collapsed'),
  ] as const).default(defaultValue)
}

/**
 * 诊断调优 schema，由传统的用户配置分区与现代的嵌套 config 分区共用，
 * 使两种接缝的校验行为完全一致。
 */
export const streamDebugTuningSchema: Schema<StreamDebugTuning> = Schema.object({
  revealScale: Schema.number().min(0.25).max(2).default(DEFAULT_STREAM_SETTINGS.debugTuning.revealScale),
  queuePressure: Schema.number().min(0).max(2).default(DEFAULT_STREAM_SETTINGS.debugTuning.queuePressure),
  maxRevealCps: Schema.number().min(120).max(1000).default(DEFAULT_STREAM_SETTINGS.debugTuning.maxRevealCps),
  springStiffness: Schema.number().min(40).max(320).default(DEFAULT_STREAM_SETTINGS.debugTuning.springStiffness),
  springDamping: Schema.number().min(8).max(80).default(DEFAULT_STREAM_SETTINGS.debugTuning.springDamping),
  springMass: Schema.number().min(0.5).max(3).default(DEFAULT_STREAM_SETTINGS.debugTuning.springMass),
  runwayPx: Schema.number().min(0).max(120).default(DEFAULT_STREAM_SETTINGS.debugTuning.runwayPx),
  reserveResponseMs: Schema.number().min(60).max(600).default(DEFAULT_STREAM_SETTINGS.debugTuning.reserveResponseMs),
  backpressureMinScale: Schema.number().min(0.25).max(1).default(DEFAULT_STREAM_SETTINGS.debugTuning.backpressureMinScale),
})

/** 用户自有字段的 schema，两代接缝共用。 */
export const streamSettingsSchema: Schema<StreamSettings> = Schema.object({
  enabled: Schema.boolean().default(DEFAULT_STREAM_SETTINGS.enabled),
  controlScroll: Schema.boolean().default(DEFAULT_STREAM_SETTINGS.controlScroll),
  preset: Schema.union([
    Schema.const('realtime'),
    Schema.const('balanced'),
    Schema.const('silky'),
  ] as const).default(DEFAULT_STREAM_SETTINGS.preset),
  motionPreference: Schema.union([
    Schema.const('auto'),
    Schema.const('force-smooth'),
    Schema.const('force-reduced'),
  ] as const).default(DEFAULT_STREAM_SETTINGS.motionPreference),
  thinkAutoExpand: Schema.boolean().default(DEFAULT_STREAM_SETTINGS.thinkAutoExpand),
  thinkRunning: foldStateSchema(DEFAULT_THINK_FOLD.running),
  thinkSettled: foldStateSchema(DEFAULT_THINK_FOLD.settled),
  thinkHeight: foldHeightSchema(DEFAULT_THINK_FOLD.height),
  turnFold: foldOverrideSchema(DEFAULT_TURN_FOLD),
  logarithmicFade: Schema.boolean().default(DEFAULT_STREAM_SETTINGS.logarithmicFade),
  diagnosticsEnabled: Schema.boolean().default(DEFAULT_STREAM_SETTINGS.diagnosticsEnabled ?? false),
  debugEnabled: Schema.boolean().default(DEFAULT_STREAM_SETTINGS.debugEnabled),
  debugTuning: streamDebugTuningSchema,
})

/**
 * 把字段标记为可通过 profile 补丁编辑。`extra` 是与版本无关的 `volatile()`
 * 写法：现代内核读取 `meta.volatile`，所有更旧的 schemastery 则直接忽略该元数据。
 */
export function volatileField<S, T>(schema: Schema<S, T>): Schema<S, T> {
  return (schema as unknown as { extra(key: string, value: unknown): Schema<S, T> })
    .extra('volatile', true)
}

/**
 * 现代接缝的用户自有字段，直接声明在插件的 `Config` 上。
 *
 * 它们保持扁平，而不嵌套在 `settings` 对象下，因为该接缝校验的是它从组合条目
 * 投影出的*生效表单值*，而在实测的内核（0.1.7-alpha.2）上，嵌套分区会被拒绝为
 * `Config field "…" is not volatile`。内置插件（`dsh-client-locale`）采用的正是
 * 扁平 volatile 叶子字段这种形态，它们作为普通条目配置持久化——最终 profile 补丁
 * 会在组合字段旁边保存 `config.enabled`、`config.preset` 等。
 */
export const streamSettingsFields = {
  enabled: volatileField(Schema.boolean().default(DEFAULT_STREAM_SETTINGS.enabled)),
  controlScroll: volatileField(Schema.boolean().default(DEFAULT_STREAM_CONFIG.controlScroll)),
  preset: volatileField(Schema.union([
    Schema.const('realtime'),
    Schema.const('balanced'),
    Schema.const('silky'),
  ] as const).default(DEFAULT_STREAM_SETTINGS.preset)),
  motionPreference: volatileField(Schema.union([
    Schema.const('auto'),
    Schema.const('force-smooth'),
    Schema.const('force-reduced'),
  ] as const).default(DEFAULT_STREAM_SETTINGS.motionPreference)),
  thinkAutoExpand: volatileField(Schema.boolean().default(DEFAULT_STREAM_SETTINGS.thinkAutoExpand)),
  thinkRunning: volatileField(foldStateSchema(DEFAULT_THINK_FOLD.running)),
  thinkSettled: volatileField(foldStateSchema(DEFAULT_THINK_FOLD.settled)),
  thinkHeight: volatileField(foldHeightSchema(DEFAULT_THINK_FOLD.height)),
  turnFold: volatileField(foldOverrideSchema(DEFAULT_TURN_FOLD)),
  logarithmicFade: volatileField(Schema.boolean().default(DEFAULT_STREAM_SETTINGS.logarithmicFade)),
  diagnosticsEnabled: volatileField(Schema.boolean().default(DEFAULT_STREAM_SETTINGS.diagnosticsEnabled ?? false)),
  debugEnabled: volatileField(Schema.boolean().default(DEFAULT_STREAM_SETTINGS.debugEnabled)),
  debugTuning: volatileField(streamDebugTuningSchema),
}

/**
 * 两侧共同读取的条目配置：组合字段，加上各 settings 接缝持久化的扁平
 * 用户字段集合。
 */
export type StreamEntryConfig = Partial<StreamSettings> & Partial<StreamConfig>

/**
 * 从任一 entry-config 形态解析出生效的用户设置。传统内核把它们保存在单独
 * 注册的命名空间中；现代内核则把它们扁平地放在条目配置上，与组合字段并列。
 * @param config - 经 schema 校验的插件配置。
 * @returns 应用了两代取值后的完整设置。
 */
export function resolveStreamSettings(
  config: StreamEntryConfig,
): StreamSettings {
  return {
    ...DEFAULT_STREAM_SETTINGS,
    ...Object.fromEntries(Object.entries(config).map(([key, value]) => [key,
      value !== null && typeof value === 'object' && typeof Reflect.get(value, 'get') === 'function'
        ? (value as unknown as { get(): unknown }).get() : value,
    ])),
    debugTuning: {
      ...DEFAULT_STREAM_SETTINGS.debugTuning,
      ...(config.debugTuning && typeof Reflect.get(config.debugTuning, 'get') === 'function'
        ? (config.debugTuning as unknown as { get(): StreamDebugTuning }).get() : config.debugTuning ?? {}),
    },
  }
}

/** Host 半边使用的读写句柄，与接缝代次无关。 */
export interface StreamSettingsScope {
  /** 当前解析后的设置：默认值，然后是组合层，最后是用户层。 */
  get(): StreamSettings
  /**
   * 把补丁合并进用户层并持久化。接缝会校验合并后的结果，因此调用方无法
   * 存入 schema 会拒绝的值。
   * @param patch - 要合并的部分设置。
   */
  update<P extends object>(patch: P): Promise<void>
  /** 当前激活的 profile 是否接受写入。 */
  writable(): boolean
}

/** 现代接缝的一个 config 表单，由 `settings.describe()` 返回。 */
interface ModernForm {
  /** 表单所属的 profile 条目 id。 */
  ns?: unknown
  /** 写入调用必须携带的 revision，用于检测并发编辑。 */
  revision?: unknown
  /** 生效的条目配置；投影接缝的实时读取侧。 */
  value?: unknown
}

/** 若未知的表单值是记录，则将其收窄为我们所拥有的设置形态。 */
function formConfig(value: unknown): StreamEntryConfig | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as StreamEntryConfig
    : undefined
}

/** 现代接缝面向插件的接口（`0.1.7` 及之后）。 */
interface ModernSettingsService {
  writable?: boolean
  describe(options?: { redactSecrets?: boolean }): ModernForm[]
  update(ns: string, patch: unknown, expectedRevision?: unknown): Promise<void>
}

/** 传统接缝面向插件的接口（直到 `0.1.6` 系列）。 */
interface LegacySettingsService {
  writable: boolean
  register(
    ns: SettingsNamespace,
    schema: Schema<StreamSettings>,
    options: { base?: Partial<StreamSettings>; applies?: 'live' | 'startup' },
  ): { get(): StreamSettings; update(patch: object): Promise<void> }
}

/** 检测现代投影接缝：注册表有 `register`，它没有。 */
function isModernSeam(service: unknown): service is ModernSettingsService {
  return typeof (service as { register?: unknown } | null | undefined)?.register !== 'function'
    && typeof (service as { describe?: unknown } | null | undefined)?.describe === 'function'
}

/**
 * 在当前内核提供的任一接缝上注册用户自有设置。
 * @param settingsCtx - 携带 `ctx.settings` 的 Context。
 * @param config - 已解析的插件配置，在传统接缝上用作组合 `base`，在现代接缝上
 * 用作由 Volatile 支撑的实时回退值。
 * @returns Host 半边据以读写的 scope。
 */
export function createStreamSettingsScope(
  settingsCtx: Context,
  config: StreamEntryConfig,
): StreamSettingsScope {
  const service = settingsCtx.settings as unknown

  if (typeof (service as { register?: unknown })?.register === 'function') {
    // 传统注册表接缝。`settingsNamespace()` 在 0.1.2 中被移除，因此改为在本地
    // 复现 rc 时代的品牌标记，而不是导入已被删除的符号。
    const legacy = service as LegacySettingsService
    const scope = legacy.register(STREAM_SETTINGS_NS as SettingsNamespace, streamSettingsSchema, {
      // 安装时的条目配置是组合 base，因此它解析在用户层*之下*：已保存的选择
      // 仍然生效，而“用户从未选择”则继续跟随 overlay（cordis.patch.yml / profile
      // config）。把它排除在 schema 默认值之外，正是这两种状态能够区分的关键。
      ...(config.preset === undefined ? {} : { base: { preset: config.preset } }),
      applies: 'live',
    })
    return {
      get: () => scope.get(),
      update: patch => scope.update(patch),
      writable: () => legacy.writable,
    }
  }

  const modern = isModernSeam(service) ? service : undefined
  // `describe()` 以 profile 条目 id 为每个表单的键，也就是插件自身 bundle 补丁
  // （`smooth-stream`）中的 loader id。缺失表单意味着该条目不可寻址，此时会拒绝
  // 写入，而不是静默丢弃。
  const formOf = (): ModernForm | undefined =>
    modern?.describe().find(form => form.ns === STREAM_SETTINGS_NS)

  return {
    // 读取走接缝而非 apply 时的参数：在这一代内核中，用户编辑落在 profile
    // 补丁里，只有 `describe()` 才能看到，因此捕获的 config 会一直返回旧值，
    // 直到条目重新挂载。
    get: () => resolveStreamSettings({ ...resolveStreamSettings(config), ...formConfig(formOf()?.value) }),
    update: async patch => {
      const form = formOf()
      if (form === undefined) {
        throw new Error(`smooth-stream has no configurable profile entry "${STREAM_SETTINGS_NS}"`)
      }
      if (!modern?.writable) throw new Error('smooth-stream settings are read-only')
      await modern.update(STREAM_SETTINGS_NS, patch, form.revision)
    },
    // 当 profile 没有可编辑文档时，现代接缝会拒绝写入，因此卡片必须如实反映
    // 这一点，而不是提供一个无效的保存按钮。
    writable: () => modern?.writable === true && formOf() !== undefined,
  }
}
