import { useLayoutEffect, useRef, type RefObject } from 'react'
import { FrameCoordinator } from './FrameCoordinator.ts'
import css from './LogarithmicFade.module.css'

export const FADE_DURATION_MS = 240
export const FADE_TAIL_SIZE = 24
export const FADE_MAX_TAIL_SIZE = 160
export const FADE_MIN_OPACITY = 0
const FADE_STEPS = 32
const PREFIX = 'dsh-smooth-stream-log-fade-'
const COLOR_PROPERTY = '--dsh-smooth-stream-fade-color'
// Lightning CSS 会限定 highlight 标识符以及类名的作用域。
const highlightName = (index: number): string => css[`${PREFIX}${index}`] ?? `${PREFIX}${index}`
const EXCLUDED = 'pre,code,math,.katex,.katex-display,mjx-container,svg,script,style,textarea,input,button,select,[role="button"],[contenteditable],[hidden],[aria-hidden="true"],[aria-live]'
// 可能在中途启动或终止 EXCLUDED 匹配的属性。`hidden`、
// `aria-hidden` 和 `aria-live` 影响子树；`class`、`role` 和
// `contenteditable` 匹配其自身的选择器。`style` 被有意排除：
// 否则下面每次颜色写入都会重新进入 fade 自己的 observer。
const EXCLUDED_ATTRIBUTES = ['hidden', 'aria-hidden', 'aria-live', 'role', 'contenteditable', 'class']
// <html>/<body> 上可能改变解析后 `currentColor` 的属性，即
// 并非通过媒体查询下发的应用主题切换。
const APPEARANCE_ATTRIBUTES = ['class', 'style', 'data-theme', 'data-color-scheme', 'data-appearance']

export function logarithmicOpacity(progress: number): number {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 1
  // 反转对数缓动：前期保留半透明，随后收敛为墨色。
  return FADE_MIN_OPACITY + (1 - FADE_MIN_OPACITY) * (1 - Math.log1p(5 * (1 - p)) / Math.log(6))
}

export function fadeTailSize(speedCps: number): number {
  const speed = Number.isFinite(speedCps) ? Math.max(0, speedCps) : 0
  return Math.min(FADE_MAX_TAIL_SIZE, Math.max(FADE_TAIL_SIZE, Math.ceil(speed * FADE_DURATION_MS / 1000)))
}

interface FadeCharacter {
  start: number
  end: number
  born: number
  range: Range
  bucket: number
}

/** fade 根节点下的一个文本节点，以及它在拼接后源文本中的区间。 */
interface TextNodeEntry {
  node: Text
  start: number
  end: number
  eligible: boolean
}

interface PreservedColor {
  value: string
  priority: string
  /** 最近一次需要该元素的 reconcile 轮次，用于清理过期条目。 */
  generation: number
}

interface Scheduler {
  highlights: Highlight[]
  clients: Set<LogarithmicFadeController>
  pending: Set<LogarithmicFadeController>
  /** 共享帧时钟上的任务句柄；有待处理工作时非空。 */
  taskId: string | null
  painting: boolean
  registry: HighlightRegistry
  window: Window
  coordinator: FrameCoordinator
  /** 最后一个 client 离开时解除文档级外观监听。 */
  unwatchAppearance: () => void
}

const schedulers = new WeakMap<Document, Scheduler>()
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * 解析后的根节点颜色，按元素缓存，并由文档的
 * 外观签名失效。
 *
 * `getComputedStyle(root).color` 并不是廉价读取：它会强制对文档做
 * 样式重算，而 controller 在每次 commit 时都会重新触发它
 * （失活路径会还原内联变量，因此下一次 commit 又会重新解析）。
 * 在 300 轮的对话中，这就是每秒多次的全文档重算 - 占
 * 1200 行 CPU profile 中流式帧的 12.8%，
 * 再加上它迫使下游进行的 style/layout 工作。文档的外观
 * 属性是唯一能改变结果的东西，所以它们就是缓存的键。
 */
const rootColorCache = new WeakMap<HTMLElement, { signature: string; color: string }>()

function appearanceSignature(root: HTMLElement): string {
  const html = root.ownerDocument.documentElement
  return `${html.className}|${html.getAttribute('data-theme') ?? ''}|${html.getAttribute('data-color-scheme') ?? ''}|${html.getAttribute('data-appearance') ?? ''}`
}

function rootColorOf(win: Window, root: HTMLElement): string {
  const signature = appearanceSignature(root)
  const cached = rootColorCache.get(root)
  if (cached !== undefined && cached.signature === signature) return cached.color
  const color = win.getComputedStyle(root).color || 'currentColor'
  rootColorCache.set(root, { signature, color })
  return color
}

/**
 * 流式基准测试的热路径计数器。只做自增——它是每帧 pass 次数大幅
 * 下降的证据，而非控制输入。
 */
export const fadeHotPathStats = {
  /** 到达 reconcile() 的 observer 批次。 */
  reconcileCalls: 0,
  /** 真正做了工作的 reconcile（其余为脏检查空操作）。 */
  reconcilePasses: 0,
  /** 文本节点表的完整重建（结构性 DOM 变更）。 */
  nodeScans: 0,
  /** 为新增的淡出元素强制进行的样式解析。 */
  styleReads: 0,
}

export function resetFadeHotPathStats(): void {
  fadeHotPathStats.reconcileCalls = 0
  fadeHotPathStats.reconcilePasses = 0
  fadeHotPathStats.nodeScans = 0
  fadeHotPathStats.styleReads = 0
}

function stopIfIdle(scheduler: Scheduler): void {
  // 保持当前席位直到其回调返回：在 coordinator 遍历实时 Map 的过程中
  // 替换它，会让替换者在同一帧内也被执行。
  if (scheduler.painting || scheduler.pending.size !== 0 || scheduler.taskId === null) return
  const taskId = scheduler.taskId
  scheduler.taskId = null
  scheduler.coordinator.unregisterTask(taskId)
}

function schedule(scheduler: Scheduler): void {
  if (scheduler.taskId !== null || scheduler.pending.size === 0) return
  // 每个文档在共享时钟上只有一个 fade 任务，使 fade 的分桶
  // 记账与 reveal/follow 共用同一帧，而不是与之竞争。
  scheduler.taskId = scheduler.coordinator.registerTask({
    onSimulate: (_dtMs, now) => {
      scheduler.painting = true
      try {
        // 重入的 paint 可能增删 client。新的 client 会等到
        // 下一帧，而本次 pass 中先前被移除的 client 不得再 paint。
        for (const client of [...scheduler.pending]) {
          if (scheduler.pending.has(client) && !client.paint(now)) scheduler.pending.delete(client)
        }
      } finally {
        scheduler.painting = false
        // 返回 false 只会撤销时钟，并不会注销任务。
        stopIfIdle(scheduler)
      }
      return scheduler.pending.size !== 0
    },
  })
}

/**
 * 属性记录是否真的改变了属性值。即使序列化后的值没有变化，
 * jsdom（以及某些引擎）也会报告一次写入，而本 controller 会在每次
 * enable/disable 切换时写入 scope class——把空操作记录当作 DOM 变更
 * 会让 observer 永久重入。
 * 这要求在观察调用中启用 `attributeOldValue`。
 * @param record - 来自任一 observer 的属性变更记录。
 * @returns 仅当值与记录的旧值不同时才返回 true。
 */
function attributeChanged(record: MutationRecord): boolean {
  const attribute = record.attributeName
  if (attribute === null) return true
  return record.oldValue !== (record.target as Element).getAttribute(attribute)
}

/**
 * 每个文档一个外观监听器。主题切换可能以操作系统
 * 媒体查询翻转（应用默认的 `preference: system`）的形式到来，也可能来自
 * <html>/<body> 上的属性写入，因此两者都被观察；fade 只会在自己的
 * 根节点上写自定义属性，从不在这些元素上写，所以该监听器
 * 不会观察到 controller 自身的输出。
 * @param scheduler - 外观变化时收到通知的文档级注册表。
 * @returns 供最后一个 client 的 dispose 使用的清理函数。
 */
function watchAppearance(scheduler: Scheduler): () => void {
  // scheduler 已解析出根节点所在的 realm；这里再声明一次，让 DOM
  // 构造函数基于该 window 解析，而非环境全局对象。
  const win = scheduler.window as Window & typeof globalThis
  const doc = win.document
  const invalidate = (): void => {
    for (const client of scheduler.clients) client.invalidateColors()
  }
  const observer = new win.MutationObserver((records) => {
    if (records.some(attributeChanged)) invalidate()
  })
  const watched = doc.body === null ? [doc.documentElement] : [doc.documentElement, doc.body]
  for (const element of watched) {
    observer.observe(element, {
      attributes: true,
      attributeFilter: APPEARANCE_ATTRIBUTES,
      attributeOldValue: true,
    })
  }
  const query = typeof win.matchMedia === 'function'
    ? win.matchMedia('(prefers-color-scheme: dark)')
    : null
  if (query !== null) query.addEventListener('change', invalidate)
  return () => {
    observer.disconnect()
    query?.removeEventListener('change', invalidate)
  }
}

function schedulerFor(root: HTMLElement): Scheduler | null {
  const doc = root.ownerDocument
  const win = doc.defaultView
  if (win === null) return null
  // 使用根节点所在的 realm，包括 renderer 位于另一个文档中的情况。
  const realm = win as Window & typeof globalThis
  if (typeof realm.Highlight !== 'function' || !realm.CSS?.highlights
    || !realm.CSS.supports('color', 'color-mix(in srgb, currentColor 15%, transparent)')) return null
  let scheduler = schedulers.get(doc)
  if (scheduler === undefined) {
    const highlights = Array.from({ length: FADE_STEPS }, () => new realm.Highlight())
    for (const [index, highlight] of highlights.entries()) realm.CSS.highlights.set(highlightName(index), highlight)
    scheduler = {
      highlights,
      clients: new Set(),
      pending: new Set(),
      taskId: null,
      painting: false,
      registry: realm.CSS.highlights,
      window: win,
      coordinator: FrameCoordinator.forDocument(doc),
      unwatchAppearance: () => {},
    }
    scheduler.unwatchAppearance = watchAppearance(scheduler)
    schedulers.set(doc, scheduler)
  }
  return scheduler
}

/**
 * 只拥有 range：每个元素和 Text 节点的所有权仍归 React。
 *
 * controller 过去会在 *每次* commit 时重新推导它对子树的完整视图
 * （textContent、前缀遍历、完整 TreeWalker、O(tail x #nodes) 过滤），
 * 而且对同一次 commit 的每个 observer 批次也会这样做。现在它维护一张
 * 增量文本节点表，对每次观察到的 DOM 变更最多 reconcile 一次，
 * 并跨 pass 保留按元素的颜色缓存。
 */
export class LogarithmicFadeController {
  private previous = ''
  private characters: FadeCharacter[] = []
  private colors = new Map<HTMLElement, PreservedColor>()
  private enabled = false
  private active = false
  private speedCps = 100
  private pausedAt: number | null = null
  private disposed = false
  private readonly observer: MutationObserver
  /** 根节点下的文本节点及其源偏移；纯数据编辑后仍然有效。 */
  private nodes: TextNodeEntry[] = []
  /** nodes[0..index) 中不合格的节点：区间边界均匹配时才可 fade。 */
  private ineligiblePrefix: number[] = [0]
  /** 继承的排除状态在结构变更时重算，包括子树被移动的情况。 */
  private excludedElements = new WeakMap<Element, { parent: Element | null, excluded: boolean }>()
  /** 各元素自身标签/属性匹配的结果；排除属性变动时丢弃。 */
  private ownExcluded = new WeakMap<Element, boolean>()
  /** 每次观察到的变更都会自增；未变化时 reconcile() 为空操作。 */
  private domRevision = 0
  /** 仅由结构性（childList）变更自增；此时会重建节点表。 */
  private structureRevision = 0
  private scannedStructureRevision = -1
  private reconciledRevision = -1
  private reconciledEnabled = false
  private reconciledActive = false
  private reconciledPaused = false
  private reconciledTailSize = 0
  private colorGeneration = 0

  private constructor(private readonly root: HTMLElement, private readonly scheduler: Scheduler) {
    scheduler.clients.add(this)
    const win = root.ownerDocument.defaultView as Window & typeof globalThis
    // observer 是唯一的失效来源。它监听结构、文本以及仅与排除相关的
    // 属性；下面每次颜色写入都是 `style` 属性，不在监听范围内，
    // 因此不会重入。
    this.observer = new win.MutationObserver((records) => { this.onDomMutation(records) })
    this.observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: EXCLUDED_ATTRIBUTES,
      attributeOldValue: true,
    })
  }

  static create(root: HTMLElement): LogarithmicFadeController | null {
    const scheduler = schedulerFor(root)
    return scheduler === null ? null : new LogarithmicFadeController(root, scheduler)
  }

  update(enabled: boolean, active: boolean, speedCps = 100, paused = false): void {
    const now = this.scheduler.window.performance.now()
    if (paused && this.pausedAt === null) this.pausedAt = now
    if (!paused && this.pausedAt !== null) {
      const pauseDuration = now - this.pausedAt
      for (const character of this.characters) character.born += pauseDuration
      this.pausedAt = null
    }
    this.enabled = enabled
    this.active = active
    this.speedCps = speedCps
    this.reconcile()
  }

  /** 由单个 observer 批次触发失效与 reconcile（每次 commit 一个批次）。 */
  private onDomMutation(records: MutationRecord[]): void {
    let changed = false
    let exclusionAttributesMoved = false
    for (const record of records) {
      if (record.type === 'childList') {
        this.structureRevision += 1
        changed = true
        continue
      }
      if (record.type === 'characterData') {
        changed = true
        continue
      }
      // 只有 EXCLUDED_ATTRIBUTES 会进入此分支，且仅值变化才算数：
      // 本 controller 会在下面写入自己的 scope class，它不能被
      // 误认为 DOM 变更（它重新渲染的是同一份 token 列表）。
      if (!attributeChanged(record)) continue
      exclusionAttributesMoved = true
      changed = true
    }
    // 仅由本 controller 自身空操作写入构成的批次不算 DOM 变更。
    // 对它执行 reconcile 会重新添加 scope class，而该写入的记录又是
    // 另一个这样的批次，observer 就会永久自我重入。
    if (!changed) return
    if (exclusionAttributesMoved) {
      // 祖先上的 `hidden`/`aria-hidden`/`class` 决定了每个后代 Text 节点的
      // 合格性，因此整个缓存都已过期——不只是变更目标——下一轮 pass
      // 必须重新推导这张表。
      this.excludedElements = new WeakMap()
      this.ownExcluded = new WeakMap()
      this.structureRevision += 1
    }
    this.domRevision += 1
    this.reconcile()
  }

  /**
   * 该元素本身是否匹配 SKIP 规则，或从祖先继承了一条——
   * 即 `element.closest(EXCLUDED) !== null` 的缓存形式。
   * 按元素缓存并通过父链校验，因此一个移入 `code` 的节点
   * ——或其祖先移入——会被重新判定，而无需在每个 pass 为每个
   * Text 节点支付一次选择器遍历。
   * @param element - 拥有待分类 Text 节点的元素。
   * @returns 当该元素下的文本必须排除在 fade 之外时返回 true。
   */
  private elementExcluded(element: Element): boolean {
    const cached = this.excludedElements.get(element)
    if (cached !== undefined && cached.parent === element.parentElement) return cached.excluded
    const parent = element.parentElement
    const inherited = parent === null ? false : this.elementExcluded(parent)
    let own = this.ownExcluded.get(element)
    if (own === undefined) {
      own = element.matches(EXCLUDED)
      this.ownExcluded.set(element, own)
    }
    const excluded = inherited || own
    this.excludedElements.set(element, { parent, excluded })
    return excluded
  }

  /** 结构变更后重建文本节点表。 */
  private scanNodes(): void {
    // 被移动的子树会保留其后代的父节点，所以它们的缓存条目仍能通过
    // 校验，尽管继承的排除状态已经改变——
    // 被拖入 `code` 的文本会继续淡出。子树移动只可能由结构变更引起，
    // 因此在这里丢弃缓存。
    this.excludedElements = new WeakMap()
    const nodes: TextNodeEntry[] = []
    const walker = this.root.ownerDocument.createTreeWalker(this.root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node as Text
      const parent = text.parentElement
      // 通过父元素推导，绝不按 Text 身份缓存：被移动的节点
      // 会保留其身份，若以 Text 为键缓存，就会继续为它原先所在的树
      // 给出答案。
      const eligible = parent !== null && !this.elementExcluded(parent)
      nodes.push({ node: text, start: 0, end: 0, eligible })
    }
    this.nodes = nodes
    this.scannedStructureRevision = this.structureRevision
    fadeHotPathStats.nodeScans += 1
  }

  /**
   * 从缓存表重新推导源文本、各节点的区间以及合格性
   * 前缀和。无 DOM 读取、无选择器匹配，除字符串本身外
   * 无其他内存分配。
   */
  private readText(): string {
    if (this.scannedStructureRevision !== this.structureRevision) this.scanNodes()
    // commit 驱动的 pass 会先于同一次 commit 的 observer 微任务运行，
    // 因此被替换的子树可能仍在表中。其文本节点可能保留着
    // 已分离的父节点，所以要检查它们是否仍在根节点内。
    for (const entry of this.nodes) {
      if (this.root.contains(entry.node)) continue
      this.scanNodes()
      break
    }
    const nodes = this.nodes
    const prefix = this.ineligiblePrefix
    if (prefix.length < nodes.length + 1) prefix.length = nodes.length + 1
    prefix[0] = 0
    let text = ''
    let offset = 0
    for (let index = 0; index < nodes.length; index += 1) {
      const entry = nodes[index]!
      const data = entry.node.data
      entry.start = offset
      offset += data.length
      entry.end = offset
      text += data
      prefix[index + 1] = prefix[index]! + (entry.eligible ? 0 : 1)
    }
    prefix.length = nodes.length + 1
    this.ineligiblePrefix = prefix
    return text
  }

  /** 区间结束位置在 `offset` 之后的第一个缓存节点（二分查找）。 */
  private firstNodeEndingAfter(offset: number): number {
    const nodes = this.nodes
    let low = 0
    let high = nodes.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (nodes[mid]!.end > offset) high = mid
      else low = mid + 1
    }
    return low
  }

  /** 区间开始位置在 `offset` 之前的最后一个缓存节点（二分查找）。 */
  private lastNodeStartingBefore(offset: number): number {
    const nodes = this.nodes
    let low = -1
    let high = nodes.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (nodes[mid]!.start < offset) low = mid
      else high = mid - 1
    }
    return low
  }

  private clearRanges(): void {
    for (const character of this.characters) {
      this.scheduler.highlights[character.bucket]?.delete(character.range)
    }
    this.characters = []
  }

  private restoreColor(element: HTMLElement, preserved: PreservedColor): void {
    if (preserved.value === '') element.style.removeProperty(COLOR_PROPERTY)
    else element.style.setProperty(COLOR_PROPERTY, preserved.value, preserved.priority)
  }

  private rootColorSet = false
  private originalRootColor: PreservedColor | undefined

  private ensureRootColor(): void {
    if (this.rootColorSet) return
    const win = this.scheduler.window
    const color = rootColorOf(win, this.root)
    this.originalRootColor = {
      value: this.root.style.getPropertyValue(COLOR_PROPERTY),
      priority: this.root.style.getPropertyPriority(COLOR_PROPERTY),
      generation: this.colorGeneration,
    }
    this.root.style.setProperty(COLOR_PROPERTY, color)
    this.rootColorSet = true
  }

  private restoreColors(): void {
    if (this.rootColorSet) {
      if (this.originalRootColor) this.restoreColor(this.root, this.originalRootColor)
      this.originalRootColor = undefined
      this.rootColorSet = false
    }
    for (const [element, preserved] of this.colors) this.restoreColor(element, preserved)
    this.colors.clear()
  }

  /**
   * 文档外观发生变化（主题切换、重新设置样式）：已捕获的墨色
   * 已经过期，因此丢弃它，让下一轮 pass 读取新的颜色。在没有捕获颜色的
   * 情况下不产生任何开销，而这正是常见情况——只有在文本确实在淡出时
   * 才会执行读取。
   */
  invalidateColors(): void {
    if (this.disposed || (!this.rootColorSet && this.colors.size === 0)) return
    this.restoreColors()
    // 强制下一次 reconcile 越过脏检查；它会重新读取颜色并
    // 重新切分仍在活动的尾部，使已经在淡出的字符就地换色，
    // 而不是以旧主题的墨色结束。
    this.domRevision += 1
    this.reconcile()
  }


  /**
   * 刷新 fade 区间。过去有两个触发点在没有脏检查的情况下
   * 每帧运行 2-3 次：commit 驱动的 `update()` 和同一次 DOM 写入对应的
   * observer 批次。两者都在这里汇合，且除非 DOM revision、开关、
   * fade 窗口或暂停状态真的发生变化，否则跳过该轮 pass。
   */
  private reconcile(): void {
    if (this.disposed) return
    fadeHotPathStats.reconcileCalls += 1
    const tailSize = fadeTailSize(this.speedCps)
    const paused = this.pausedAt !== null
    const domChanged = this.domRevision !== this.reconciledRevision
    // 窗口只在字符仍在淡出时才有意义：空闲的 controller
    // 没有需要重新切分的内容，而下一次追加本来就会 reconcile。
    const paramsChanged = this.enabled !== this.reconciledEnabled
      || this.active !== this.reconciledActive
      || paused !== this.reconciledPaused
      || (tailSize !== this.reconciledTailSize && this.characters.length > 0)
    if (!domChanged && !paramsChanged) return
    fadeHotPathStats.reconcilePasses += 1
    this.reconciledRevision = this.domRevision
    this.reconciledEnabled = this.enabled
    this.reconciledActive = this.active
    this.reconciledPaused = paused
    this.reconciledTailSize = tailSize

    const text = this.readText()
    const previous = this.previous
    this.previous = text
    const old = this.characters
    if (!this.enabled) {
      this.clearRanges()
      this.root.classList.remove(css.scope!)
      this.restoreColors()
      this.scheduler.pending.delete(this)
      this.stopIfIdle()
      return
    }
    // 由下面保留的区间重建；仍在淡入的 range 会被移动并复用，
    // 而不是每个 pass 都释放再重新分配。
    this.characters = []
    this.root.classList.add(css.scope!)
    this.ensureRootColor()
    const now = this.pausedAt ?? this.scheduler.window.performance.now()
    const appended = text.startsWith(previous)
    let prefix = appended ? previous.length : 0
    if (!appended) {
      while (prefix < previous.length && prefix < text.length && previous[prefix] === text[prefix]) prefix += 1
    }
    const nodes = this.nodes
    const ineligible = this.ineligiblePrefix
    // 引擎在完成阶段重置速度时，保持已有字符继续存活。
    // 收缩的窗口不得让旧尾部突然变暗。
    const oldestLiveStart = old.reduce((start, character) => (
      now - character.born < FADE_DURATION_MS && character.end <= prefix
        ? Math.min(start, character.start)
        : start
    ), Infinity)
    const retainedBySpan = new Map<string, FadeCharacter>()
    const retainedByEnd = new Map<number, FadeCharacter[]>()
    for (const character of old) {
      retainedBySpan.set(`${String(character.start)}:${String(character.end)}`, character)
      const sameEnd = retainedByEnd.get(character.end)
      if (sameEnd === undefined) retainedByEnd.set(character.end, [character])
      else sameEnd.push(character)
    }
    this.colorGeneration += 1

    // 窗口化分段：fade 只影响活动尾部。把窗口限制在
    // 安全边界内，使 Intl.Segmenter 即使在数万字符的
    // 长文本上也能保持 O(1) 常数时间（<0.1ms）。
    const windowStart = Math.max(
      0,
      Math.min(
        text.length - FADE_MAX_TAIL_SIZE * 2,
        oldestLiveStart < Infinity ? oldestLiveStart : text.length,
      ),
    )
    const tailText = windowStart > 0 ? text.slice(windowStart) : text
    const segments = segmenter.segment(tailText)

    let end = text.length
    for (let count = 0; count < FADE_MAX_TAIL_SIZE && end > 0 && (count < tailSize || end > oldestLiveStart); count += 1) {
      const localEnd = end - windowStart
      if (localEnd <= 0) break
      const segment = segments.containing(localEnd - 1)
      if (segment === undefined) break
      const start = segment.index + windowStart
      const span = `${String(start)}:${String(end)}`
      const retained = end <= prefix
        ? retainedBySpan.get(span)
        : undefined
      // 重新渲染可能在不改变字符本身的情况下移动它：其周围的文本变了，
      // 因此尽管是同一个字符，它的区间已不再匹配。
      // 复用它最初的生成时间可避免尾部在每一次这样的 pass 中闪烁——
      // 先是变为实色，随后又从透明重新生成；只有真正不同的字符
      // 才算作新字符。这个 donor 还会借出它的活动 Range，
      // 因此发生位移的尾部仍能避免每次 pass 的内存分配。
      const donor = retained ?? (end <= previous.length
        ? (retainedByEnd.get(end) ?? []).find(candidate => (
            previous.slice(candidate.start, candidate.end) === text.slice(start, end)
          ))
        : undefined)
      const born = donor?.born ?? (this.active && appended && start >= previous.length ? now : null)
      if (born !== null && now - born < FADE_DURATION_MS && segment.segment.trim() !== '') {
        // 一次二分查找的节点区间取代了原先的 O(tail x #nodes) 过滤；
        // 前缀和以 O(1) 回答“每个部分是否都合格”。
        const first = this.firstNodeEndingAfter(start)
        const last = this.lastNodeStartingBefore(end)
        if (last >= first && first < nodes.length && nodes[last]!.end > start
          && ineligible[last + 1] === ineligible[first]) {
          const firstPart = nodes[first]!
          const lastPart = nodes[last]!
          const startOffset = start - firstPart.start
          const endOffset = end - lastPart.start
          const range = donor?.range ?? this.root.ownerDocument.createRange()
          // 即使文本未变，DOM 编辑也可能移动活动 range 的边界。
          if (range.startContainer !== firstPart.node || range.startOffset !== startOffset) {
            range.setStart(firstPart.node, startOffset)
          }
          if (range.endContainer !== lastPart.node || range.endOffset !== endOffset) {
            range.setEnd(lastPart.node, endOffset)
          }
          if (donor !== undefined && donor.start === start && donor.end === end) {
            // 相同区间：保留仍活动的字符（及其 paint 分桶），
            // 而不是替换它，因此本次 pass 完全不触碰注册表。
            retainedBySpan.delete(span)
            this.characters.push(donor)
          } else {
            this.characters.push({ start, end, born, range, bucket: -1 })
            if (donor !== undefined) {
              // 在新区间下重新采用 donor 的 range：注销旧区间，
              // 使下面的清扫不会把这个 range 从注册表中移除，并
              // 删除它旧的分桶条目——paint 会在新分桶下重新添加它。
              retainedBySpan.delete(`${String(donor.start)}:${String(donor.end)}`)
              this.scheduler.highlights[donor.bucket]?.delete(donor.range)
            }
          }
        }
      }
      end = start
    }
    // 重建时未被重新采用的区间确实已经结束：释放它们。
    for (const character of retainedBySpan.values()) {
      this.scheduler.highlights[character.bucket]?.delete(character.range)
    }
    if (this.paint(now)) {
      if (this.pausedAt === null) {
        this.scheduler.pending.add(this)
        schedule(this.scheduler)
      } else {
        this.scheduler.pending.delete(this)
        this.stopIfIdle()
      }
    } else {
      this.scheduler.pending.delete(this)
      this.stopIfIdle()
    }
  }

  paint(now: number): boolean {
    this.characters = this.characters.filter((character) => {
      const progress = (now - character.born) / FADE_DURATION_MS
      if (progress >= 1 || !this.root.isConnected || !this.root.contains(character.range.startContainer)) {
        this.scheduler.highlights[character.bucket]?.delete(character.range)
        return false
      }
      const bucket = Math.min(FADE_STEPS - 1, Math.round((logarithmicOpacity(progress) - FADE_MIN_OPACITY) / (1 - FADE_MIN_OPACITY) * (FADE_STEPS - 1)))
      if (bucket !== character.bucket) {
        this.scheduler.highlights[character.bucket]?.delete(character.range)
        this.scheduler.highlights[bucket]!.add(character.range)
        character.bucket = bucket
      }
      return true
    })
    if (this.characters.length === 0) this.restoreColors()
    return this.characters.length > 0
  }

  private stopIfIdle(): void {
    stopIfIdle(this.scheduler)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.observer.disconnect()
    this.clearRanges()
    this.restoreColors()
    this.nodes = []
    this.scannedStructureRevision = -1
    this.root.classList.remove(css.scope!)
    this.scheduler.pending.delete(this)
    this.scheduler.clients.delete(this)
    this.stopIfIdle()
    if (this.scheduler.clients.size === 0) {
      for (const [index, highlight] of this.scheduler.highlights.entries()) {
        const name = highlightName(index)
        if (this.scheduler.registry.get(name) === highlight) this.scheduler.registry.delete(name)
      }
      // “关闭 fade”必须零开销：不留下 observer、不占用帧席位、不留媒体
      // 监听器给一个不再 fade 的文档。
      this.scheduler.unwatchAppearance()
      schedulers.delete(this.root.ownerDocument)
    }
  }
}

/** active 允许接纳新字符；enabled=false 还会取消完成阶段的滞留。 */
export function useLogarithmicFade(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  active: boolean,
  speedCpsRef?: { current: number },
  paused = false,
): void {
  const controller = useRef<LogarithmicFadeController | null>(null)
  const committed = useRef(false)
  useLayoutEffect(() => {
    return () => {
      controller.current?.dispose()
      controller.current = null
    }
  }, [rootRef])
  // 有意由 commit 驱动，也包括源文本未变的 Markdown 更新：React 可能
  // 为相同文本替换文本节点，而 controller 的 observer 无法在该 commit
  // 的 layout effect 之前报告这一点。现在 controller 自己会丢弃
  // 这些 pass 中多余的那一半。
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!enabled) {
      // “关闭 fade”必须零开销：没有 observer、没有 reconcile、不占 rAF 席位、
      // 不残留 scope class 或颜色属性。
      if (controller.current !== null) {
        controller.current.dispose()
        controller.current = null
      }
      committed.current = true
      return
    }
    // 已稳定下来的历史内容既不分配 observer，也不分配 highlight 分桶。
    if (controller.current === null && root !== null && active) {
      controller.current = LogarithmicFadeController.create(root)
      // 在消息播放到一半时启用，不得重放已经可读的文本。
      if (committed.current) controller.current?.update(false, false)
    }
    controller.current?.update(enabled, active, speedCpsRef?.current, paused)
    committed.current = true
  })
}
