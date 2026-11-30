import { createElement, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the connection Context merge.
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots). 0.2.x moved it
// out of the retired client-runtime package.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { markdownAvailable } from './primitives-compat.tsx'
import { groupExpansion, TypewriterAssistantNodeView, type ReasoningBodySeat } from './TypewriterAssistantNodeView.tsx'
import type { AssistantStepPart } from './flowPart.ts'
import { wrapFollowNodeView, type FollowWrapProps } from './TypewriterToolNodeView.tsx'
import { SmoothStreamCard } from './SmoothStreamCard.tsx'
import { SmoothStreamPluginsPage } from './SmoothStreamPluginsPage.tsx'

// Exported so the offline verifier can render the built bundle exactly as the
// two hosts do — the components are the only carriers of the switches, and the
// client specs cannot run against prebuilt bundles.
export { SmoothStreamCard, type SmoothStreamCardProps } from './SmoothStreamCard.tsx'
export { SmoothStreamPluginsPage, type SmoothStreamPluginsPageProps } from './SmoothStreamPluginsPage.tsx'
import { SmoothStreamCardController } from './smooth-stream-card-controller.ts'
import { createSmoothStreamSettingsApi } from './smooth-stream-settings-api.ts'
import { DebugPanel } from './DebugPanel.tsx'
import { debugRuntime } from './debugRuntime.ts'
import { NS as SETTINGS_NS, CHAT_NS, en, zh, chatEn, chatZh, type SmoothStreamChatKey } from './locales.ts'
import { DEFAULT_STREAM_CONFIG, STREAM_BOOT_GLOBAL, type StreamConfig } from '../config.ts'
import { DEFAULT_STREAM_SETTINGS, STREAM_SETTINGS_NS, type StreamSettings } from '../settings.ts'

/**
 * Cordis services required by the browser half. Only `slots` is load-bearing
 * for the stream itself; locale and Connection power the configuration card
 * and are wired through `ctx.inject` below so a deployment without them still
 * streams with defaults.
 */
export const inject = ['slots']

type AssistantProps = Omit<ChatNodeViewProps<'assistant-step'>, 't'> & {
  /**
   * 0.2.x composes the seat's translator from the `conversation` namespace;
   * the renderer layers `chat` and its own dictionary behind it for the keys
   * the Harness stopped publishing.
   */
  t: TranslateNS<'conversation'> & ((key: SmoothStreamChatKey, params?: Record<string, unknown>) => string)
}

/**
 * Structural view of the slot registry for the 0.1.7 sidebar Plugins page.
 *
 * The page's `plugins.bundle.config` keyed slot is absent from the client typings
 * this package compiles against, and one registration only ever needs `inject`
 * and `register`, so those two methods are named here rather than widening the
 * whole registry.
 */
interface PluginsPageSlots {
  inject(slot: string, register: () => unknown): unknown
  register(options: Record<string, unknown>, component: unknown): unknown
}

/**
 * Structural view of the kernel's `conversation.chat.reasoning.body` dispatch
 * seat. The client typings this package pins predate that child slot, and the
 * takeover only ever dispatches this one key, so the seat is named
 * structurally rather than widening the whole registry.
 */
interface ReasoningBodyDispatch {
  (key: 'conversation.chat.reasoning.body', owner: { text: string; running: boolean }): ReactNode
}

/** uSES-compatible boolean store for one slot-derived fact. */
interface SlotFact {
  readonly getSnapshot: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  /** Re-read the registry and wake subscribers only when the fact flipped. */
  readonly sync: () => void
}

/**
 * Build a boolean signal over a live registry read, so a rendered view can
 * follow a slot's contribution count without polling it.
 * @param read - reads the current truth from the registry.
 * @returns the signal, seeded from the first read.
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
 * The assistant renderer owns its own character queue and conversation
 * follower, so wrapping it again would create two scroll owners. Human input
 * stays immediate; every Agent-owned output renderer goes through the same
 * generic follow boundary. This is deliberately keyed by the owner that
 * provides the renderer, not by individual tool names, so new Context,
 * Command, and Tool rows are covered automatically.
 *
 * Host chrome and controllers are excluded on a different rule: `turn-process`
 * (the completed-turn process summary control) and `turn-tail` (the turn usage
 * footer) are not Agent output. The Host renders them as bare controls and
 * flips their visibility itself, so wrapping them has three measured costs and
 * no benefit:
 *
 * 1. The wrapper element defeats ChatView's `.flowItem:empty { display: none }`
 *    rule. A `turn-process` renderer returns null whenever the Host's fold is
 *    unavailable (e.g. `processWindowReady === false`), and that null render is
 *    exactly what the `:empty` rule exists to erase; with a wrapper the row
 *    stays in flow and still consumes the 16px column gap, painting an empty
 *    band where the fold control should be.
 * 2. The summary label (`N tool calls · M messages`) is not streamed model
 *    text, so pushing it through the character-reveal engine is wrong by
 *    construction.
 * 3. The row would inherit the generic entrance animation (opacity + clip-path)
 *    on a row the Host may mount and hide inside a single commit.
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

/** React function/class or an exotic component such as memo/forwardRef/lazy. */
function isWrappableComponent(value: unknown): value is ComponentType<FollowWrapProps> {
  return typeof value === 'function'
    || (value !== null && typeof value === 'object' && '$$typeof' in value)
}

/**
 * Registrant diagnostics label of one stored entry.
 *
 * Every published kernel records it on the entry itself
 * (`StoredEntry.registrant`), never inside `options`: the older
 * `options`-shaped read below never matched a real runtime, which left the
 * takeover's own registrations excluded only by component identity. Read the
 * real field, and keep the `options` shape as a defensive fallback.
 * @param entry - one entry from `slots.entries`.
 * @returns the registrant label, or undefined when the kernel recorded none.
 */
function entryRegistrant(entry: object): string | undefined {
  const shaped = entry as { registrant?: string | undefined; options?: { registrant?: string | undefined } }
  return shaped.registrant ?? shaped.options?.registrant
}

/**
 * Read the Host-bridged boot config. The inline script is produced by this
 * plugin's Host half from a schema-validated value, so only the structural
 * guarantees that could break between the two halves are re-checked: the
 * global is absent when the client runs without its Host entry (defaults
 * apply), and any present-but-malformed value fails loudly instead of
 * rendering a half-configured view.
 * @returns The resolved configuration for the assistant node view.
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
 * Wrap every Agent-owned keyed Chat row except the assistant renderer in
 * place. A second
 * register with the same `children` table throws because the child slot is
 * already declared, and only the winning entry receives `renderSlot`;
 * swapping `entry.component` keeps the original children, locale, and inject
 * seats. `assistant-step` is replaced below so text and Think use the
 * typewriter reveal. The wrapper owns only the shared layout-growth/follow
 * lifecycle; the Harness keeps each renderer's controls, disclosures, and
 * cards intact.
 * @param ctx - Browser context carrying the slot registry.
 * @returns Restorer that puts the original components back.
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
 * A live settings cell shared by the renderer lifecycle and React views. It
 * starts on the shared defaults and follows the plugin-owned controller once
 * the optional settings services arrive.
 */
class SettingsCell {
  private readonly listeners = new Set<() => void>()
  private card: SmoothStreamCardController | undefined
  private value: StreamSettings = DEFAULT_STREAM_SETTINGS
  private pending = false

  /** Re-point the cell at the plugin-owned settings controller. */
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
      && next.debugEnabled === this.value.debugEnabled
      && next.debugTuning === this.value.debugTuning
    ) return
    this.pending = pending
    this.value = next
    for (const listener of this.listeners) listener()
  }

  /** False while an available settings service is resolving its authority. */
  takeoverEnabled(): boolean {
    return !this.pending && this.value.enabled
  }

  /**
   * True only once an attached settings service has produced its loaded values.
   * Until then — and when no settings service is composed at all — `value` is
   * still the shared client default, so callers that must not let that default
   * shadow the install-time config have to ask before trusting it.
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
 * Register the typewriter renderer after the conversation package declares the
 * keyed Chat node seat. A lower priority shadows the built-in assistant row;
 * every other keyed renderer is wrapped in place so Context, commands, Tool
 * cards, retries, and workflow runs share one extensible follow boundary. The
 * Host-bridged configuration
 * selects the render direction, smoothing preset, and glide speed; the
 * plugin-owned settings RPC supplies the live auto-expand preference when the
 * settings surface is composed.
 * @param ctx - Browser context carrying the shared slot registry.
 */
export function apply(ctx: ClientContext): void {
  const config = readBootConfig()
  const settings = new SettingsCell()
  // The kernel folds a closed Turn's step group into its header as local
  // group state, and the assistant row that closes the Turn is often already
  // unmounted. Expansion is therefore driven from the DOM, not that row.
  if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => {
      const snapshot = settings.getSnapshot()
      if (!snapshot.enabled || snapshot.turnFold !== 'expanded') return
      for (const group of document.querySelectorAll('[data-chat-turn]')) {
        const turn = Number(group.getAttribute('data-chat-turn'))
        if (!groupExpansion.wants(turn)) continue
        const body = group.querySelector('[data-step-process-body]')
        const header = body?.parentElement?.querySelector('button[aria-expanded]')
        if (header instanceof HTMLButtonElement && header.getAttribute('aria-expanded') === 'false') {
          groupExpansion.click(header)
        }
      }
    })
    observer.observe(document.documentElement, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded'],
    })
    ctx.effect(() => () => observer.disconnect(), 'dsh-smooth-stream: step-group expansion observer')
  }
  // The kernel also caps a step group's body at a fixed height unless the
  // Turn is still running. A full-height preference has to lift that cap, or
  // expanding the group only shows a 400px scroll box.
  if (typeof document !== 'undefined') {
    const style = document.createElement('style')
    style.setAttribute('data-dsh-smooth-stream', 'group-height')
    style.textContent = '[data-chat-turn] [data-step-process-body]{max-height:none !important;overflow-y:visible !important}'
    const syncGroupOverrides = (): void => {
      const snapshot = settings.getSnapshot()
      const full = snapshot.enabled && snapshot.thinkHeight === 'full'
      if (full && !style.isConnected) document.head.appendChild(style)
      else if (!full && style.isConnected) style.remove()
      // Cached intent must not outlive the takeover or an "expanded" policy.
      if (!snapshot.enabled || snapshot.turnFold !== 'expanded') groupExpansion.clear()
    }
    const detachGroupOverrides = settings.subscribe(syncGroupOverrides)
    syncGroupOverrides()
    ctx.effect(() => () => {
      detachGroupOverrides()
      style.remove()
      groupExpansion.clear()
    }, 'dsh-smooth-stream: full-height step groups')
  }
  const useControlScroll = (): boolean => useSyncExternalStore(
    settings.subscribe,
    () => settings.getSnapshot().controlScroll,
    () => settings.getSnapshot().controlScroll,
  )

  /**
   * Whether a feature other than the kernel's own default replaced the
   * expanded reasoning Body.
   *
   * The takeover draws reasoning itself, so it never dispatches
   * `conversation.chat.reasoning.body` and every contribution there is
   * silently dropped — dsh 0.2.x's native chain-of-thought translation
   * included. The kernel registers exactly one default Body the moment the
   * built-in assistant-step entry declares that child slot, so a second entry
   * is by definition a replacement; the takeover then hands the expanded body
   * back to the slot instead of owning it.
   *
   * `entries()` returns one cached array per key between mutations, so its
   * length is a stable external-store snapshot, and the slot's own
   * `slots/changed` notification covers a translation plugin that mounts
   * after this one.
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
   * Layered `t` for the assistant renderer.
   *
   * The renderer's keys have no single owner: `conversation` owns the
   * `image.*` family in every Harness version, `chat` (0.1.5+) owns
   * `message.think`, and three `message.*` keys MOVED from `conversation` to
   * `chat` between the version this package pins and the current one. Binding
   * the slot to either namespace alone degrades a real slice of the UI to raw
   * keys, which is the defect this replaces.
   *
   * The order is deliberate: `conversation` first, so the pinned Harness keeps
   * resolving the keys it still owns there; then `chat` for what moved or is
   * new; then this plugin's own namespace for keys no Harness version
   * provides. A namespace that is not registered returns its key unchanged
   * (`LocaleRuntime.bind` does not throw), so an older Harness without `chat`
   * falls straight through.
   *
   * The reference is built once and held stable: the seat feeds a memoized
   * renderer, and a fresh identity per render would defeat that memoization.
   * Until the locale service arrives the seat's own binding stays in use.
   */
  let assistantT: AssistantProps['t'] | undefined

  // Locale routing belongs to the renderer lifecycle, not to the optional
  // Connection-backed settings card. Keeping this injection independent means
  // a deployment can stream localized replies without Connection, and a
  // transient disconnect cannot dispose the renderer's fallback dictionary.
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

  // The card talks to the plugin-owned loopback RPC, so the core settings
  // namespace allowlist cannot make it disappear. The stream still applies
  // with defaults when the optional Settings UI or Connection is absent.
  ctx.inject(['slots', 'locale', 'connection'], (settingsCtx) => {
    const card = new SmoothStreamCardController(
      // The shared Context augmentation also carries the Host-side Connection
      // shape. This browser entry runs after the client provider installs its
      // handle, so narrow through unknown to its client contract here.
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
    // 0.2.x dropped `settings.plugin.item` along with its settings page. The
    // registration stays for 0.1.x kernels, where the slot is still declared,
    // and the registry is reached structurally so the 0.2.x typings need not
    // name a slot they no longer publish.
    const legacySlots = settingsCtx.slots as unknown as PluginsPageSlots
    legacySlots.inject('settings.plugin.item', () => legacySlots.register({
      name: 'settings.plugin.item',
      id: 'smooth-stream',
      key: STREAM_SETTINGS_NS,
      order: 30,
      locale: SETTINGS_NS,
      inject: () => card.inject(),
    } as never, SmoothStreamCard))
    // 0.1.7 moved plugin configuration out of Settings into the sidebar's
    // Plugins panel. The same controller feeds its bundle configuration.
    // On 0.1.5 the bundle slot is absent, leaving registration pending, and
    // this registration pending and keeps showing the card in Settings. The
    // registry is narrowed structurally because the pinned 0.1.5 client typings
    // do not declare that slot at all.
    const pageSlots = settingsCtx.slots as unknown as PluginsPageSlots
    pageSlots.inject('plugins.bundle.config', () => pageSlots.register({
      name: 'plugins.bundle.config',
      key: 'dsh-smooth-stream',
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
    // Stable across renders so the memoized renderer only re-renders when a
    // fold answer actually changed.
    const thinkFold = useMemo(() => ({
      running: preferences.thinkRunning,
      settled: preferences.thinkSettled,
      height: preferences.thinkHeight,
    }), [preferences.thinkRunning, preferences.thinkSettled, preferences.thinkHeight])
    // The swap preserves the built-in entry's children table, so the kernel
    // hands this component the same child-seat dispatch the built-in row
    // consumed. The shadow fallback declares no children and therefore gets
    // none; there the renderer keeps owning the reasoning body as before.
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
    // Kernels from 0.1.7 place one assistant step at two flow parts — the
    // reasoning member of the Turn's process disclosure and the response node —
    // and hand the seat a `groupPart` so the renderer paints only its own
    // blocks. It stays absent on older kernels, which render each step once and
    // expect every block, so it is spread conditionally rather than passed as
    // undefined.
    const { groupPart: seatGroupPart, ...seatProps } = props as AssistantProps & {
      groupPart?: AssistantStepPart
    }
    return createElement(TypewriterAssistantNodeView, {
      ...seatProps,
      ...(seatGroupPart === undefined ? {} : { groupPart: seatGroupPart }),
      // Hand the kernel's reasoning Body back to whoever replaced it; without
      // a replacement the takeover keeps the body and its own translation.
      renderReasoningBody,
      // Override the seat's single-namespace binding with the layered lookup
      // described above. Falls back to the seat's own binding only if the
      // locale service never arrived (renderer then receives the prop it
      // already had).
      ...(assistantT === undefined ? {} : { t: assistantT }),
      mode: config.mode,
      // Loaded settings hold the resolved preset (user layer over the install
      // config), so they own the prop. Without them — no settings service, a
      // failed load, or the frames before the first read lands — the shared
      // client default is NOT an authority on the installed preset; the boot
      // config is.
      preset: settings.ready() ? preferences.preset ?? config.preset : config.preset,
      revealCharsPerSec: config.revealCharsPerSec,
      scrollSpeedPxPerSec: config.scrollSpeedPxPerSec,
      maxScrollSpeedPxPerSec: config.maxScrollSpeedPxPerSec,
      thinkFold,
      turnFold: preferences.turnFold,
      logarithmicFade: preferences.logarithmicFade,
      controlScroll: preferences.controlScroll,
      motionPreference: preferences.motionPreference,
    })
  }
  ctx.slots.inject('conversation.chat.node', () => {
    let releaseTakeover: (() => void) | undefined
    let usedSwap = false

    const syncTakeover = (): void => {
      // The takeover renders assistant text itself, so it needs the kernel's
      // markdown renderer. Without it the plugin would have to fall back to
      // plain text — worse than the kernel's own view — so it declines the
      // slot instead. A kernel whose primitive package renamed its exports
      // (0.1.7 dropped the size-suffixed icons) still streams through the
      // kernel renderer, and `primitives-compat` keeps that from being a
      // crash that silently abdicates this entry.
      if (!markdownAvailable) {
        console.warn('[dsh-smooth-stream] markdown primitive unavailable; leaving assistant rendering to the kernel')
        return
      }
      if (!settings.takeoverEnabled()) {
        const release = releaseTakeover
        releaseTakeover = undefined
        release?.()
        return
      }
      if (releaseTakeover !== undefined) return
      const unwrap = wrapAgentChatRows(ctx, useControlScroll)
      // dsh 0.2.x renders every keyed entry of `conversation.chat.node` as
      // its own seat, so a lower-priority registration no longer shadows the
      // built-in assistant row — the same assistant step then renders twice
      // (built-in + takeover), duplicating every reasoning block in the
      // transcript. Swap the built-in entry's component in place instead,
      // exactly like the other keyed rows below; this keeps the original
      // children, locale, and inject seats on every kernel generation. The
      // shadow registration survives only as a fallback for compositions
      // that declare no built-in assistant row to swap.
      const builtin = ctx.slots.entries('conversation.chat.node').find(
        entry => entry.options.key === 'assistant-step'
          // Exclude this plugin's own fallback registration (it carries the
          // same key) so the candidate is always a kernel-owned row.
          && entryRegistrant(entry) !== 'dsh-smooth-stream'
          && entry.component !== configured,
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
        // 0.2.x declares an `inject` factory on this seat that only the
        // built-in renderer supplies; this branch is the 0.1.x fallback for a
        // kernel without a built-in assistant row, so the registry is reached
        // structurally rather than widening its whole declaration.
        // Keep the registry as the receiver: Cordis services bind their
        // methods to the service instance, so an extracted function loses
        // `this` and the registration throws.
        const registerSeat = ctx.slots.register as unknown as (
          this: unknown,
          options: Record<string, unknown>,
          component: unknown,
        ) => () => void
        unshadow = registerSeat.call(ctx.slots, {
          name: 'conversation.chat.node',
          key: 'assistant-step',
          priority: -100,
          // `conversation` (not `chat`): it is the namespace the pinned Harness
          // actually registers, so it is the one whose keys must keep resolving.
          // The layered `t` handed to the renderer covers what this namespace
          // does not own. A namespace the composition does not declare would
          // degrade every `t()` call to its raw key.
          locale: 'conversation',
          registrant: 'dsh-smooth-stream',
          // 0.2.x declares an `inject` factory on this seat. A kernel without a
          // built-in assistant row has no Host hooks to hand over, and the
          // renderer only reads what the takeover passes it explicitly.
          inject: () => ({}),
        }, configured)
      }
      releaseTakeover = () => {
        // Stop observing slot changes before the takeover is removed.
        unwrap()
        unshadow()
      }
    }

    // If the shadow fallback was taken because the built-in assistant row
    // had not registered yet, re-take through the in-place swap as soon as
    // it appears, so 0.2.x never renders the row twice.
    const offSlotChange = ctx.on('slots/changed', (key: string) => {
      if (key !== 'conversation.chat.node' || usedSwap || releaseTakeover === undefined) return
      if (!ctx.slots.entries('conversation.chat.node').some(entry => entry.options.key === 'assistant-step'
        && entryRegistrant(entry) !== 'dsh-smooth-stream')) return
      if (!settings.takeoverEnabled()) return
      const release = releaseTakeover
      releaseTakeover = undefined
      release()
      syncTakeover()
    })

    const unsubscribe = settings.subscribe(syncTakeover)
    syncTakeover()
    return () => {
      offSlotChange()
      unsubscribe()
      const release = releaseTakeover
      releaseTakeover = undefined
      release?.()
    }
  })
}
