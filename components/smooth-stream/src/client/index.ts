import { createElement, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { installRunningClock } from './runningClock.ts'
import { installToolRowEntrance } from './toolRowEntrance.ts'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// 仅类型：connection 的 Context 合并，以及 plugins 分区的 SlotMap
// 条目（'settings.plugin.item'）。
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { markdownAvailable } from './primitives-compat.tsx'
import { TypewriterAssistantNodeView, type ReasoningBodySeat } from './TypewriterAssistantNodeView.tsx'
import type { AssistantStepPart } from './flowPart.ts'
import { wrapFollowNodeView, type FollowWrapProps } from './TypewriterToolNodeView.tsx'
import { SmoothStreamCard } from './SmoothStreamCard.tsx'
import { SmoothStreamPluginsPage } from './SmoothStreamPluginsPage.tsx'
// 在上游 merge 中保留下来的 fork 特性（上游没有这些）。
import { installTableHoverStability } from './tableHoverStability.ts'
import { installLongTranscriptContainment } from './longTranscriptContainment.ts'
import { installChatFlowStyleIsolation } from './chatFlowStyleIsolation.ts'
import { installStatsDialogPlacement } from './anchorOverlayPlacement.ts'

// 导出以便离线校验器能像两个 host 那样精确渲染构建后的 bundle ——
// 组件是这些开关的唯一载体，而 client specs 无法针对预构建的 bundle 运行。
export { SmoothStreamCard, type SmoothStreamCardProps } from './SmoothStreamCard.tsx'
export { SmoothStreamPluginsPage, type SmoothStreamPluginsPageProps } from './SmoothStreamPluginsPage.tsx'
import { SmoothStreamCardController } from './smooth-stream-card-controller.ts'
import { createSmoothStreamSettingsApi } from './smooth-stream-settings-api.ts'
import { DebugPanel } from './DebugPanel.tsx'
import { debugRuntime } from './debugRuntime.ts'
import { NS as SETTINGS_NS, CHAT_NS, en, zh, chatEn, chatZh } from './locales.ts'
import { DEFAULT_STREAM_CONFIG, STREAM_BOOT_GLOBAL, type StreamConfig } from '../config.ts'
import { DEFAULT_STREAM_SETTINGS, STREAM_SETTINGS_NS, type StreamSettings } from '../settings.ts'

/**
 * 浏览器端所需的 Cordis 服务。对流本身而言只有 `slots` 是必需的；
 * locale 和 Connection 用于驱动配置卡片，并通过下文的 `ctx.inject` 接入，
 * 因此即使部署中缺少它们，也能以默认配置继续流式渲染。
 */
export const inject = ['slots']

type AssistantProps = ChatNodeViewProps<'assistant-step'>

/**
 * 0.1.7 侧边栏 Plugins 页面所用 slot registry 的结构视图。
 *
 * 该页面的 `plugins.row.config` keyed slot 不在本包锁定的 client typings（`0.1.0-rc.6`）中，
 * 而一次注册只需要 `inject` 和 `register`，因此这里只声明这两个方法，
 * 而不是放宽整个 registry。
 */
interface PluginsPageSlots {
  inject(slot: string, register: () => unknown): unknown
  register(options: Record<string, unknown>, component: unknown): unknown
}

/**
 * 内核 `conversation.chat.reasoning.body` dispatch seat 的结构视图。
 * 本包锁定的 client typings 早于该 child slot，而 takeover 只会
 * dispatch 这一个 key，因此这里以结构化方式声明该 seat，
 * 而不是放宽整个 registry。
 */
interface ReasoningBodyDispatch {
  (key: 'conversation.chat.reasoning.body', owner: { text: string; running: boolean }): ReactNode
}

/** 与 uSES 兼容的布尔 store，表示一项由 slot 推导出的事实。 */
interface SlotFact {
  readonly getSnapshot: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  /** 重新读取 registry，仅在事实发生翻转时才唤醒订阅者。 */
  readonly sync: () => void
}

/**
 * 基于实时 registry 读取构建一个布尔信号，使渲染视图无需轮询
 * 即可跟踪某个 slot 的贡献数量。
 * @param read - 从 registry 读取当前真值。
 * @returns 该信号，以首次读取的结果作为初始值。
 */
function createSlotFact(read: () => boolean): SlotFact {
  let value = read()
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    sync: () => {
      const next = read()
      if (next === value) return
      value = next
      for (const listener of listeners) listener()
    },
  }
}

const STREAM_MODES: readonly string[] = ['typewriter', 'teleprompter']
const STREAM_PRESETS: readonly string[] = ['realtime', 'balanced', 'silky']

/**
 * assistant 渲染器拥有自己的字符队列和 conversation follower，
 * 因此再次包装它会创建两个 scroll owner。人工输入保持立即显示；
 * 每个由 Agent 拥有的输出渲染器都经过同一个通用 follow 边界。
 * 这里刻意按提供渲染器的 owner 划分，而不是按单个 tool 名称划分，
 * 因此新增的 Context、Command 和 Tool 行都会自动覆盖。
 *
 * Host chrome 和控制器按另一条规则排除：`turn-process`
 * （已完成轮次的 process 摘要控件）和 `turn-tail`（轮次用量页脚）
 * 不是 Agent 输出。Host 将它们渲染为裸控件并自行切换其可见性，
 * 因此包装它们有三项可度量的代价，且没有收益：
 *
 * 1. 包装元素会破坏 ChatView 的 `.flowItem:empty { display: none }` 规则。
 *    当 Host 的 fold 不可用（例如 `processWindowReady === false`）时，
 *    `turn-process` 渲染器会返回 null，而这个 null 渲染正是 `:empty`
 *    规则要擦除的情况；有了包装元素后，该行仍留在 flow 中，
 *    并继续消耗 16px 的列间距，在 fold 控件本应出现的位置绘制出一条空带。
 * 2. 摘要标签（`N tool calls · M messages`）不是流式模型文本，
 *    因此把它送进字符揭示引擎从构造上就是错误的。
 * 3. 该行会继承通用入场动画（opacity + clip-path），
 *    而 Host 可能在同一 commit 内挂载并隐藏这一行。
 */
const SKIP_WRAP = new Set([
  'assistant-step',
  'user',
  'steering',
  'command-input',
  'turn-process',
  'turn-tail',
  'tool-call',
])

/** React 函数/类组件，或 memo/forwardRef/lazy 之类的特殊组件。 */
function isWrappableComponent(value: unknown): value is ComponentType<FollowWrapProps> {
  return typeof value === 'function'
    || (value !== null && typeof value === 'object' && '$$typeof' in value)
}

/**
 * 单个已存储 entry 的 registrant 诊断标签。
 *
 * 所有已发布的内核都把它记录在 entry 自身上（`StoredEntry.registrant`），
 * 而不会放在 `options` 里：下面那种旧的 `options` 形状读取
 * 从未匹配过真实 runtime，导致 takeover 自身的注册只能靠组件身份排除。
 * 应读取真实字段，并保留 `options` 形状作为防御性回退。
 * @param entry - 来自 `slots.entries` 的一个 entry。
 * @returns registrant 标签；内核未记录任何标签时返回 undefined。
 */
function entryRegistrant(entry: object): string | undefined {
  const shaped = entry as { registrant?: string | undefined; options?: { registrant?: string | undefined } }
  return shaped.registrant ?? shaped.options?.registrant
}

/**
 * 读取由 Host 桥接的 boot config。内联脚本由本插件的 Host 半边
 * 根据经 schema 校验的值生成，因此这里只重新检查两半之间可能失效的
 * 结构保证：当 client 在没有对应 Host 入口的情况下运行时该 global
 * 缺失（此时使用默认值）；任何存在但格式错误的值都会直接报错，
 * 而不是渲染出一个只配置了一半的视图。
 * @returns 用于 assistant 节点视图的已解析配置。
 */
function readBootConfig(): StreamConfig {
  const raw = (globalThis as Record<string, unknown>)[STREAM_BOOT_GLOBAL]
  if (raw === undefined) {
    console.info('[dsh-smooth-stream] no host config bridge; using defaults')
    return DEFAULT_STREAM_CONFIG
  }
  if (
    typeof raw !== 'object' || raw === null
    || !STREAM_MODES.includes((raw as StreamConfig).mode)
    || !STREAM_PRESETS.includes((raw as StreamConfig).preset)
    || typeof (raw as StreamConfig).revealCharsPerSec !== 'number'
    || typeof (raw as StreamConfig).scrollSpeedPxPerSec !== 'number'
    || typeof (raw as StreamConfig).maxScrollSpeedPxPerSec !== 'number'
  ) {
    throw new Error(`[dsh-smooth-stream] malformed ${STREAM_BOOT_GLOBAL} boot global: ${JSON.stringify(raw)}`)
  }
  return raw as StreamConfig
}

/**
 * 就地包装除 assistant 渲染器之外所有由 Agent 拥有的 keyed Chat 行。
 * 由于 child slot 已被声明，使用相同 `children` 表再次注册会抛错，
 * 且只有胜出的 entry 会收到 `renderSlot`；替换 `entry.component`
 * 可保留原有的 children、locale 和 inject seat。下文会替换 `assistant-step`，
 * 使文本和 Think 使用打字机式揭示。包装器只负责共享的
 * layout 增长/follow 生命周期；Harness 保留各渲染器的控件、展开内容和卡片不变。
 * @param ctx - 携带 slot registry 的浏览器 context。
 * @returns 用于恢复原始组件的 restorer。
 */
function wrapAgentChatRows(
  ctx: ClientContext,
  useControlScroll: () => boolean,
): () => void {
  const restores: Array<() => void> = []
  const wrapped = new WeakSet<object>()

  const wrapAll = (): void => {
    for (const entry of ctx.slots.entries('conversation.chat.node')) {
      const key = entry.options.key
      if (key === undefined || SKIP_WRAP.has(key)) continue
      const current = entry.component
      if (!isWrappableComponent(current) || wrapped.has(current)) continue
      const inner = current as ComponentType<FollowWrapProps>
      const next = wrapFollowNodeView(inner, useControlScroll)
      wrapped.add(next)
      entry.component = next
      restores.push(() => {
        if (entry.component === next) entry.component = inner
      })
    }
  }

  wrapAll()
  const off = ctx.on('slots/changed', (key: string) => {
    if (key === 'conversation.chat.node') wrapAll()
  })
  return () => {
    off()
    for (const restore of restores) restore()
  }
}

/**
 * 由渲染器生命周期和 React 视图共享的实时 settings cell。
 * 它从共享默认值开始，并在可选的 settings 服务就绪后
 * 跟随插件自有的 controller。
 */
class SettingsCell {
  private readonly listeners = new Set<() => void>()
  private card: SmoothStreamCardController | undefined
  private value: StreamSettings = DEFAULT_STREAM_SETTINGS
  private pending = false

  /** 将 cell 重新指向插件自有的 settings controller。 */
  attach(card: SmoothStreamCardController): () => void {
    this.card = card
    this.refresh()
    const unsubscribe = card.subscribe(() => { this.refresh() })
    return () => {
      unsubscribe()
      if (this.card !== card) return
      this.card = undefined
      this.refresh()
    }
  }

  private read(): StreamSettings {
    const snapshot = this.card?.getSnapshot()
    if (snapshot === undefined || snapshot.status !== 'ready') return this.value
    return this.card?.values() ?? this.value
  }

  private refresh(): void {
    const next = this.read()
    const pending = this.card?.getSnapshot().status === 'loading'
    if (
      pending === this.pending
      && next.enabled === this.value.enabled
      && next.controlScroll === this.value.controlScroll
      && next.preset === this.value.preset
      && next.motionPreference === this.value.motionPreference
      && next.thinkRunning === this.value.thinkRunning
      && next.thinkSettled === this.value.thinkSettled
      && next.thinkHeight === this.value.thinkHeight
      && next.turnFold === this.value.turnFold
      && next.logarithmicFade === this.value.logarithmicFade
      && next.diagnosticsEnabled === this.value.diagnosticsEnabled
      && next.debugEnabled === this.value.debugEnabled
      && next.debugTuning === this.value.debugTuning
    ) return
    this.pending = pending
    this.value = next
    for (const listener of this.listeners) listener()
  }

  /** 当可用的 settings 服务正在解析其 authority 时为 false。 */
  takeoverEnabled(): boolean {
    return !this.pending && this.value.enabled
  }

  /**
   * 仅当已附加的 settings 服务产出其加载值后才为 true。
   * 在此之前 —— 以及完全没有组合任何 settings 服务时 —— `value`
   * 仍是共享的 client 默认值，因此那些不能让该默认值遮蔽
   * install-time config 的调用方必须先询问再信任它。
   */
  ready(): boolean {
    return this.card?.getSnapshot().status === 'ready'
  }

  readonly getSnapshot = (): StreamSettings => this.value

  readonly subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

/**
 * 在 conversation 包声明 keyed Chat node seat 之后注册 typewriter 渲染器。
 * 较低优先级会遮蔽内置的 assistant 行；其他所有 keyed 渲染器都被就地包装，
 * 使 Context、命令、Tool 卡片、重试和工作流运行共享同一个可扩展的 follow 边界。
 * Host 桥接的配置决定渲染方向、平滑 preset 和滑行速度；
 * 当 settings 界面被组合时，插件自有的 settings RPC 提供实时的自动展开偏好。
 * @param ctx - 携带共享 slot registry 的浏览器 context。
 */
export function apply(ctx: ClientContext): void {
  const config = readBootConfig()
  const settings = new SettingsCell()
  ctx.effect(() => installRunningClock(() => settings.takeoverEnabled()), 'dsh-smooth-output: rolling run clock')
  ctx.effect(() => installToolRowEntrance(() => {
    const motion = settings.getSnapshot().motionPreference
    return settings.takeoverEnabled() && (motion === 'force-smooth'
      || (motion === 'auto' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches))
  }), 'dsh-smooth-output: tool row entrance')
  // 所有行共用原生贴底，不因旧配置或设置加载时机切换跟随器。
  const useControlScroll = (): boolean => false

  /**
   * 是否有内核自身默认实现之外的 feature 替换了展开的 reasoning Body。
   *
   * takeover 自行绘制 reasoning，因此从不 dispatch
   * `conversation.chat.reasoning.body`，其中的所有贡献都会被静默丢弃 ——
   * 包括 dsh 0.2.x 原生的 chain-of-thought 翻译。内核会在内置
   * assistant-step entry 声明该 child slot 的那一刻注册恰好一个默认 Body，
   * 因此第二个 entry 按定义就是替换；此时 takeover 会把展开的 body
   * 交还给该 slot，而不是自己持有。
   *
   * `entries()` 在两次变更之间对每个 key 返回同一个缓存数组，
   * 因此其长度是稳定的 external-store 快照，而 slot 自身的
   * `slots/changed` 通知可覆盖在本插件之后挂载的翻译插件。
   */
  const reasoningBodyReplaced = createSlotFact(
    () => ctx.slots.entries('conversation.chat.reasoning.body' as never).length > 1,
  )
  ctx.on('slots/changed', (key: string) => {
    if (key === 'conversation.chat.reasoning.body' || key === 'conversation.chat.node') {
      reasoningBodyReplaced.sync()
    }
  })

  /**
   * 为 assistant 渲染器准备的分层 `t`。
   *
   * 渲染器的 key 没有单一 owner：在所有 Harness 版本中 `conversation` 拥有
   * `image.*` 系列，`chat`（0.1.5+）拥有 `message.think`，
   * 而三个 `message.*` key 在本包锁定的版本与当前版本之间
   * 从 `conversation` 迁移到了 `chat`。只把 slot 绑定到其中一个命名空间，
   * 会让 UI 中真实的一部分文案退化成原始 key，这正是此处要修复的缺陷。
   *
   * 顺序是刻意安排的：先 `conversation`，让锁定的 Harness 继续解析
   * 它仍在该命名空间下拥有的 key；再是 `chat`，用于已迁移或新增的 key；
   * 最后是本插件自己的命名空间，用于没有任何 Harness 版本提供的 key。
   * 未注册的命名空间会原样返回其 key（`LocaleRuntime.bind` 不会抛错），
   * 因此没有 `chat` 的旧版 Harness 会直接穿透。
   *
   * 该引用只构建一次并保持稳定：该 seat 供给一个已 memo 化的渲染器，
   * 每次渲染都生成新引用会破坏该 memo 化。在 locale 服务就绪之前，
   * 仍使用 seat 自身的绑定。
   */
  let assistantT: AssistantProps['t'] | undefined

  // locale 路由属于渲染器生命周期，而不属于可选的、由 Connection 支撑的
  // settings 卡片。保持该注入独立意味着：部署无需 Connection 也能流式渲染本地化回复，
  // 并且短暂的断连不会释放渲染器的回退字典。
  ctx.inject(['locale'], (localeCtx) => {
    localeCtx.effect(
      () => localeCtx.locale.register(CHAT_NS, { zh: chatZh, en: chatEn }),
      'dsh-smooth-stream: conversation fallback dictionary',
    )
    const conversationT = localeCtx.locale.bind('conversation')
    const chatT = localeCtx.locale.bind('chat') as (key: string, params?: Record<string, unknown>) => string
    const fallbackT = localeCtx.locale.bind(CHAT_NS) as (key: string, params?: Record<string, unknown>) => string
    const merged = (key: string, params?: Record<string, unknown>): string => {
      const primary = (conversationT as (k: string, p?: unknown) => string)(key, params)
      if (primary !== key) return primary
      const secondary = chatT(key, params)
      if (secondary !== key) return secondary
      return fallbackT(key, params)
    }
    const bound = merged as unknown as AssistantProps['t']
    assistantT = bound
    return () => {
      if (assistantT === bound) assistantT = undefined
    }
  })

  // 该卡片通过插件自有的 loopback RPC 通信，因此核心 settings 命名空间
  // allowlist 无法让它消失。当可选的 Settings UI 或 Connection 缺失时，
  // 流式渲染仍会以默认值生效。
  ctx.inject(['slots', 'locale', 'connection'], (settingsCtx) => {
    const card = new SmoothStreamCardController(
      // 共享的 Context 增强也携带 Host 侧的 Connection 形状。
      // 该浏览器入口在 client provider 安装其 handle 之后运行，
      // 因此这里通过 unknown 收窄到其 client 契约。
      createSmoothStreamSettingsApi(settingsCtx.get('connection') as unknown as ConnectionHandle),
    )
    const detachSettings = settings.attach(card)
    const syncDebug = (): void => {
      const snapshot = card.getSnapshot()
      debugRuntime.syncSettings({
        available: snapshot.debugAvailable,
        enabled: snapshot.debugEnabled,
        writable: snapshot.writable && !snapshot.saving,
        dirty: snapshot.dirty,
        status: snapshot.status,
        tuning: snapshot.debugTuning,
      })
    }
    const detachBinding = debugRuntime.bindSettings({
      edit: patch => { card.inject().edit(patch) },
      save: () => { card.inject().save() },
      discard: () => { card.inject().discard() },
    })
    const detachDebug = card.subscribe(syncDebug)
    syncDebug()
    card.start()
    settingsCtx.effect(() => settingsCtx.locale.register(SETTINGS_NS, { zh, en }), 'dsh-smooth-stream: settings dictionaries')
    settingsCtx.slots.inject('settings.plugin.item', () => settingsCtx.slots.register({
      name: 'settings.plugin.item',
      id: 'smooth-stream',
      key: STREAM_SETTINGS_NS,
      order: 30,
      locale: SETTINGS_NS,
      inject: () => card.inject(),
    // 旧版 Harness 将该 slot 声明为列表（`id`）；新版 Harness 使用由 Host
    // settings 命名空间过滤的 keyed slot（`key`）；0.2.x 完全移除了该 slot，
    // 因此此注册只会保持 pending，下面的 Plugins 面板成为唯一的 settings 界面 ——
    // 这正是 0.1.7+ 的方向走到了尽头。
    } as never, SmoothStreamCard))
    // 0.1.7 将插件配置从 Settings 移到了侧边栏的 Plugins 面板。
    // 同一个 controller 为其组件配置提供数据。
    // 在 0.1.5 上 bundle slot 不存在，注册会保持 pending，
    // 而此注册保持 pending，并继续在 Settings 中显示该卡片。
    // registry 之所以做结构化收窄，是因为锁定的 0.1.5 client typings
    // 完全没有声明该 slot。
    const pageSlots = settingsCtx.slots as unknown as PluginsPageSlots
    pageSlots.inject('plugins.row.config', () => pageSlots.register({
      name: 'plugins.row.config',
      key: 'dsh-smooth-stream#smooth-stream',
      locale: SETTINGS_NS,
      inject: () => card.inject(),
    }, SmoothStreamPluginsPage))
    settingsCtx.slots.inject('conversation.session.header.utilities', () => settingsCtx.slots.register({
      name: 'conversation.session.header.utilities',
      id: 'smooth-stream-debug',
      order: 40,
      locale: SETTINGS_NS,
      inject: () => debugRuntime.panelFace(),
    }, DebugPanel))
    return () => {
      card.stop()
      detachDebug()
      detachSettings()
      detachBinding()
    }
  })

  const configured = function StreamConfiguredView(props: AssistantProps) {
    const preferences = useSyncExternalStore(
      settings.subscribe,
      settings.getSnapshot,
      settings.getSnapshot,
    )
    // 跨渲染保持稳定，使 memo 化的渲染器仅在 fold 结果真正变化时
    // 才重新渲染。
    const thinkFold = useMemo(() => ({
      running: preferences.thinkRunning,
      settled: preferences.thinkSettled,
      height: preferences.thinkHeight,
    }), [preferences.thinkRunning, preferences.thinkSettled, preferences.thinkHeight])
    // 该替换保留了内置 entry 的 children 表，因此内核会向此组件传递
    // 与内置行所消费的相同的 child-seat dispatch。
    // shadow 回退不声明 children，因此也拿不到；
    // 在这种情况下，渲染器仍像以前一样自己持有 reasoning body。
    const foreignBodyPresent = useSyncExternalStore(
      reasoningBodyReplaced.subscribe,
      reasoningBodyReplaced.getSnapshot,
      reasoningBodyReplaced.getSnapshot,
    )
    const dispatch = (props as { renderSlot?: ReasoningBodyDispatch }).renderSlot
    const renderReasoningBody = useMemo<ReasoningBodySeat | undefined>(
      () => foreignBodyPresent && dispatch !== undefined
        ? (bodyText: string, bodyRunning: boolean) =>
          dispatch('conversation.chat.reasoning.body', { text: bodyText, running: bodyRunning })
        : undefined,
      [dispatch, foreignBodyPresent],
    )
    return createElement(TypewriterAssistantNodeView, {
      ...props,
      // 0.1.7 起的内核会把一个 assistant step 放在两个 flow part 上 ——
      // Turn 的 process disclosure 中的 reasoning 成员和 response 节点 ——
      // 并向 seat 传入 `groupPart`，使渲染器只绘制自己的块。
      // 锁定的内核版本未在 seat props 上声明该字段，
      // 因此这里做了收窄，在旧版内核上保持 undefined
      // （旧版内核每个步骤渲染一次，并期望所有块）。
      groupPart: (props as { groupPart?: AssistantStepPart }).groupPart,
      // 将内核的 reasoning Body 交还给替换它的那一方；
      // 若无替换，takeover 保留该 body 及其自身的翻译。
      renderReasoningBody,
      // 用上文描述的分层查找覆盖 seat 的单命名空间绑定。
      // 仅在 locale 服务从未到达时回退到 seat 自身的绑定
      // （此时渲染器收到的是它本来就有的 prop）。
      ...(assistantT === undefined ? {} : { t: assistantT }),
      mode: config.mode,
      // 已加载的 settings 持有解析后的 preset（用户层覆盖 install config），
      // 因此由它们掌管该 prop。没有它们时 —— 没有 settings 服务、
      // 加载失败，或首次读取落地前的若干帧 —— 共享的 client 默认值
      // 并非已安装 preset 的权威来源；boot config 才是。
      preset: settings.ready() ? preferences.preset ?? config.preset : config.preset,
      revealCharsPerSec: config.revealCharsPerSec,
      scrollSpeedPxPerSec: config.scrollSpeedPxPerSec,
      maxScrollSpeedPxPerSec: config.maxScrollSpeedPxPerSec,
      thinkFold,
      turnFold: preferences.turnFold,
      logarithmicFade: preferences.logarithmicFade,
      controlScroll: false,
      motionPreference: preferences.motionPreference,
    })
  }
  ctx.slots.inject('conversation.chat.node', () => {
    let releaseTakeover: (() => void) | undefined
    let usedSwap = false
    let disposed = false
    let syncQueued = false

    const assistantEntries = () => ctx.slots.entries('conversation.chat.node')
      .filter(entry => entry.options.key === 'assistant-step')
    const releaseAssistant = (): void => {
      const release = releaseTakeover
      releaseTakeover = undefined
      usedSwap = false
      release?.()
    }

    const syncTakeover = (): void => {
      // takeover 自行渲染 assistant 文本，因此需要内核的 markdown 渲染器。
      // 没有它，插件只能退化为纯文本 —— 比内核自身的视图更差 ——
      // 因此这里选择放弃该 slot。若内核的 primitive 包重命名了导出
      // （0.1.7 移除了带尺寸后缀的 icons），仍会通过内核渲染器继续流式渲染，
      // 而 `primitives-compat` 可避免其变成静默放弃此 entry 的崩溃。
      if (!markdownAvailable) {
        console.warn('[dsh-smooth-stream] markdown primitive unavailable; leaving assistant rendering to the kernel')
        return
      }
      const entries = assistantEntries()
      // DS Bot owns its reply markup and streaming when its conversation is mounted.
      const botOwnsReply = entries.some(({ component }) =>
        isWrappableComponent(component) && component.displayName === 'DsBot(AssistantCell)',
      )
      if (!settings.takeoverEnabled() || botOwnsReply) {
        releaseAssistant()
        return
      }
      if (releaseTakeover !== undefined) return
      const unwrap = wrapAgentChatRows(ctx, useControlScroll)
      // dsh 0.2.x 会把 `conversation.chat.node` 的每个 keyed entry 渲染为
      // 独立的 seat，因此较低优先级的注册不再遮蔽内置的 assistant 行 ——
      // 同一个 assistant step 会渲染两次（内置 + takeover），
      // 导致 transcript 中每个 reasoning 块都重复出现。
      // 改为就地替换内置 entry 的 component，与下面其他 keyed 行完全一致；
      // 这样在每个内核世代都能保留原有的 children、locale 和 inject seat。
      // shadow 注册只作为一种回退保留，用于那些没有可替换内置 assistant 行的组合。
      const builtin = entries.find(entry =>
        entryRegistrant(entry) !== 'dsh-smooth-stream' && entry.component !== configured,
      )
      let unshadow: () => void
      if (builtin !== undefined && isWrappableComponent(builtin.component)) {
        usedSwap = true
        const inner = builtin.component as ComponentType<FollowWrapProps>
        builtin.component = configured
        unshadow = () => {
          if (builtin.component === configured) builtin.component = inner
        }
      } else {
        unshadow = ctx.slots.register({
          name: 'conversation.chat.node',
          key: 'assistant-step',
          priority: -100,
          // `conversation`（而非 `chat`）：它是锁定的 Harness 实际注册的命名空间，
          // 因此必须保证它的 key 能持续解析。传给渲染器的分层 `t`
          // 覆盖了该命名空间不拥有的部分。若组合中未声明某命名空间，
          // 每个 `t()` 调用都会退化成原始 key。
          locale: 'conversation',
          registrant: 'dsh-smooth-stream',
        }, configured)
      }
      releaseTakeover = () => {
        // 在移除 takeover 之前停止监听 slot 变更。
        unwrap()
        unshadow()
      }
    }

    // 等宿主完成会话插槽的增删后，再判断是否需要让出或恢复接管。
    const offSlotChange = ctx.on('slots/changed', (key: string) => {
      if (key !== 'conversation.chat.node' || syncQueued) return
      syncQueued = true
      queueMicrotask(() => {
        syncQueued = false
        if (disposed) return
        if (!usedSwap && releaseTakeover !== undefined &&
          assistantEntries().some(entry => entry.component !== configured && isWrappableComponent(entry.component))) {
          releaseAssistant()
        }
        syncTakeover()
      })
    })

    const unsubscribe = settings.subscribe(syncTakeover)
    syncTakeover()
    return () => {
      disposed = true
      offSlotChange()
      unsubscribe()
      releaseAssistant()
    }
  })

  ctx.effect(installTableHoverStability, 'dsh-smooth-stream: stable table hover geometry')
  ctx.effect(installLongTranscriptContainment, 'dsh-smooth-stream: long transcript containment')
  ctx.effect(installChatFlowStyleIsolation, 'dsh-smooth-output: chat flow style isolation')
  ctx.effect(installStatsDialogPlacement, 'dsh-smooth-output: statistics dialog placement')
}
