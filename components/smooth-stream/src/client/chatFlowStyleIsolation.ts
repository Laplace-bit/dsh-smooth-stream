import { installHistoryPrelude } from './historyPrelude.ts'

const HOST_PLUGIN = '@deepseek-ai/dsh-client-ui-chat'
const SHEET_ID = `${HOST_PLUGIN}/ChatView.module.css`
const FLOW_SLOT = '[data-slot="conversation.chat.flow"]'
const NODE_SLOT = '[data-slot="conversation.chat.node"]'
export const FLOW_VISIBLE_ATTRIBUTE = 'data-dsh-smooth-flow-visible'
export const FLOW_OLDER_ATTRIBUTE = 'data-dsh-smooth-flow-older'
const VISIBLE_PATTERN = /:not\(\[hidden\]\):not\(\.([\w-]+):is\(:empty,\s*:has\(>\s*\[data-slot="conversation\.chat\.node"\]:empty\)\)\)/g
const VISIBLE_SELECTOR = `[${FLOW_VISIBLE_ATTRIBUTE}]`.repeat(4)

/**
 * 让浏览器跳过已滚出视口的行。
 *
 * 长会话会把每一行都留在文档中，而回答在每次揭示提交时都会增长 —— 于是每一帧
 * 都要重排整份转录。在真实应用中实测，这一帧约有 17ms 的工作量，其中插件自身
 * 的时钟只占 0.01ms：开销来自浏览器遍历约 19k 个节点，而它们几乎全都远在视口
 * 之上。
 *
 * `content-visibility: auto` 会跳过屏幕外行的 layout、paint 和样式计算。它必须
 * 带有**准确**的外部尺寸：会话行从 24px 的工具行到上万 px 的 process 组都有，
 * 任何固定占位（曾经是 `240px`）都会在行首次渲染时把 `scrollHeight` 拉走数千
 * 像素。切回一个会话时所有行都是重新挂载的，浏览器记不住上一轮尺寸，于是滚轮
 * 轻微上滚触发的正是这批占位被纠正，内核的贴底跟随随即把视口拉回底部 —— 用户
 * 看到的就是「回弹」。
 *
 * 因此改为：行依然先按普通文档流排布，接管时先量出真实高度，再以内联的
 * `contain-intrinsic-size: auto <实测>` 打开回避；未量到（或高度为 0）的行保持
 * 普通排布。高度只会在行可见时变化，用 `ResizeObserver` 同步更新。
 */
const FLOW_CONTAINERS = `[data-chat-flow], ${FLOW_SLOT}`
const ROW_KEY_ATTRIBUTES = ['data-chat-flow-key', 'data-chat-node-key', 'data-chat-anchor-key'] as const
/** 已接管的行，保存覆盖前的内联值以便卸载时还原。 */
const adoptedRows = new Map<HTMLElement, { contentVisibility: string, containIntrinsicSize: string }>()

/** 行的稳定身份；没有可用 key 的行不参与回避。 */
function rowKeyOf(row: Element): string | null {
  for (const attribute of ROW_KEY_ATTRIBUTES) {
    const value = row.getAttribute(attribute)
    if (value !== null && value !== '') return `${attribute}:${value}`
  }
  return null
}

/** 当前文档里所有候选行（flow 列与 flow 槽的直接子元素）。 */
function flowRows(): HTMLElement[] {
  const rows = new Set<HTMLElement>()
  for (const container of document.querySelectorAll(FLOW_CONTAINERS)) {
    for (const child of container.children) {
      if (child instanceof HTMLElement) rows.add(child)
    }
  }
  return [...rows]
}

function installFlowRowContainment(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  const prelude = installHistoryPrelude()
  const dirty = new Set<HTMLElement>()
  const detached = new WeakMap<HTMLElement, { contentVisibility: string, containIntrinsicSize: string }>()
  const waiting = new WeakSet<HTMLElement>()
  // Reuse only measured sizes from this session at the same viewport width.
  // No DOM, message text or estimates are retained between visits.
  const heights = new Map<string, number>()
  const cacheKey = (row: HTMLElement, key: string): string | undefined => {
    const session = row.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')
    return session ? JSON.stringify([session, window.innerWidth, row.getAttribute('data-chat-turn'), key]) : undefined
  }
  const adopt = (row: HTMLElement, height: number) => {
    adoptedRows.set(row, detached.get(row) ?? {
      contentVisibility: row.style.contentVisibility,
      containIntrinsicSize: row.style.containIntrinsicSize,
    })
    detached.delete(row)
    row.style.containIntrinsicSize = `auto ${height}px`
    row.style.contentVisibility = 'auto'
  }
  let observer: MutationObserver | undefined
  const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver((entries) => {
    for (const entry of entries) {
      const row = entry.target
      if (!(row instanceof HTMLElement) || !row.isConnected || (!waiting.has(row) && !adoptedRows.has(row))) continue
      const height = entry.borderBoxSize?.[0]?.blockSize ?? row.getBoundingClientRect().height
      if (height <= 0) continue
      const key = rowKeyOf(row)
      if (key === null) continue
      const rounded = Math.round(height)
      prelude.remember(row, rounded)
      const id = cacheKey(row, key)
      if (id !== undefined && rounded > 0) {
        heights.set(id, rounded)
        if (heights.size > 2048) heights.delete(heights.keys().next().value!)
      }
      if (waiting.delete(row)) {
        adopt(row, rounded)
        continue
      }
      if (row.style.containIntrinsicSize === `auto ${rounded}px`) continue
      row.style.containIntrinsicSize = `auto ${rounded}px`
    }
  })

  const forget = (row: HTMLElement): void => {
    if (waiting.delete(row)) resize?.unobserve(row)
    const original = adoptedRows.get(row)
    if (original === undefined) return
    adoptedRows.delete(row)
    resize?.unobserve(row)
    // 整段卸载时不逐行改写已离开文档的样式；若复用同一节点则沿用原值。
    if (!row.isConnected) {
      detached.set(row, original)
      return
    }
    if (row.style.contentVisibility === 'auto') row.style.contentVisibility = original.contentVisibility
    if (row.style.containIntrinsicSize !== '') row.style.containIntrinsicSize = original.containIntrinsicSize
  }

  /**
   * 先测量后接管：读取与写入分成两趟，整批只付一次 layout。
   * 已经接管过的行跳过（高度由 ResizeObserver 维护）。
   */
  const scan = (rows: Iterable<HTMLElement>): void => {
    const pending: Array<{ row: HTMLElement, height: number }> = []
    for (const row of rows) {
      if (!row.isConnected || !row.parentElement?.matches(FLOW_CONTAINERS)) {
        forget(row)
        continue
      }
      if (adoptedRows.has(row) || waiting.has(row)) continue
      const key = rowKeyOf(row)
      if (key === null) continue
      // 大批历史行保留自然布局，复用浏览器首轮布局通知，避免同步强制布局。
      if (resize) {
        const id = cacheKey(row, key)
        const height = id === undefined ? undefined : heights.get(id)
        if (height === undefined) waiting.add(row)
        else adopt(row, height)
        resize.observe(row)
        continue
      }
      pending.push({ row, height: Math.round(row.getBoundingClientRect().height) })
    }
    for (const { row, height } of pending) {
      if (height <= 0) continue
      adopt(row, height)
    }
  }

  const collect = (container: Element): void => {
    for (let child = container.firstElementChild; child; child = child.nextElementSibling) {
      if (!(child instanceof HTMLElement)) continue
      if (child.getAttribute('data-slot') === 'conversation.chat.flow') collect(child)
      else dirty.add(child)
    }
  }

  observer = new MutationObserver((records) => {
    // 只在安装时全量扫描。后续跟踪受影响的行及整体换入、换出的会话。
    for (const { target, addedNodes, removedNodes } of records) {
      if (!(target instanceof Element)) continue
      const direct = target.matches(FLOW_CONTAINERS)
      if (!direct) {
        const row = target.closest<HTMLElement>('[data-chat-flow-key], [data-chat-node-key], [data-chat-anchor-key]')
        if (row && !adoptedRows.has(row)) dirty.add(row)
      }
      for (const nodes of [addedNodes, removedNodes]) {
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue
          if (direct || adoptedRows.has(node)) dirty.add(node)
          if (!node.childElementCount) continue
          if (node.matches(FLOW_CONTAINERS)) {
            collect(node)
            continue
          }
          node.querySelectorAll(FLOW_CONTAINERS).forEach(collect)
        }
      }
    }
    if (dirty.size) {
      scan(dirty)
      dirty.clear()
    }
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })
  scan(flowRows())
  return () => {
    observer?.disconnect()
    observer = undefined
    resize?.disconnect()
    heights.clear()
    prelude.dispose()
    for (const row of [...adoptedRows.keys()]) forget(row)
  }
}

interface FlowClasses {
  column: string
  row: string
  older?: string
}

interface FlowRule {
  original: string
  replacement: string
}

export function installChatFlowStyleIsolation(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  const removeContainment = installFlowRowContainment()
  const patches = new Map<CSSStyleRule, FlowRule>()
  const classes = new Map<string, FlowClasses>()
  const owned = new Map<Element, Map<string, string | null>>()

  const setFlag = (element: Element, name: string, enabled: boolean): void => {
    let attributes = owned.get(element)
    if (attributes === undefined) {
      attributes = new Map()
      owned.set(element, attributes)
    }
    if (!attributes.has(name)) attributes.set(name, element.getAttribute(name))
    if (element.hasAttribute(name) !== enabled) element.toggleAttribute(name, enabled)
  }

  const restoreElement = (element: Element, attributes: Map<string, string | null>): void => {
    for (const [name, value] of attributes) {
      if (value === null) element.removeAttribute(name)
      else element.setAttribute(name, value)
    }
    owned.delete(element)
  }

  const groupFor = (container: Element | null): FlowClasses | undefined => {
    if (container === null) return undefined
    for (const group of classes.values()) {
      if (container.classList.contains(group.column)
        || container.matches(FLOW_SLOT) && container.parentElement?.classList.contains(group.column)) return group
    }
    return undefined
  }

  const updateRow = (row: Element, group: FlowClasses): void => {
    const empty = row.classList.contains(group.row)
      && (row.matches(':empty') || [...row.children].some(child => child.matches(`${NODE_SLOT}:empty`)))
    setFlag(row, FLOW_VISIBLE_ATTRIBUTE, !row.hasAttribute('hidden') && !empty)
  }

  const updateContainer = (container: Element, group: FlowClasses): void => {
    for (const row of container.children) {
      updateRow(row, group)
      if (row.matches(FLOW_SLOT)) {
        for (const child of row.children) updateRow(child, group)
      }
    }
    if (container.classList.contains(group.column) && group.older !== undefined) {
      setFlag(container, FLOW_OLDER_ATTRIBUTE, [...container.children].some(child => child.classList.contains(group.older!)))
    }
  }

  const discover = (): void => {
    const pending = new Map<CSSStyleRule, FlowRule>()
    for (const style of document.querySelectorAll<HTMLStyleElement>(`style[data-plugin="${HOST_PLUGIN}"][data-plugin-css="${SHEET_ID}"]`)) {
      for (const rule of [...(style.sheet?.cssRules ?? [])]) {
        if (!('selectorText' in rule)) continue
        const candidate = rule as CSSStyleRule
        const original = candidate.selectorText
        if (patches.get(candidate)?.replacement === original || !original.includes(FLOW_SLOT)) continue
        const column = /\.([\w-]+_column)\b/.exec(original)?.[1]
        const row = [...original.matchAll(VISIBLE_PATTERN)][0]?.[1]
        if (column === undefined || row === undefined) continue
        const olderPattern = new RegExp(`\\.${column}:has\\(>\\s*\\.([\\w-]+)\\)`, 'g')
        const older = [...original.matchAll(olderPattern)][0]?.[1] ?? classes.get(column)?.older
        classes.set(column, { column, row, ...(older === undefined ? {} : { older }) })
        const replacement = original.replace(VISIBLE_PATTERN, VISIBLE_SELECTOR)
          .replace(olderPattern, `.${column}[${FLOW_OLDER_ATTRIBUTE}]`)
        pending.set(candidate, { original, replacement })
      }
    }
    for (const group of classes.values()) {
      for (const column of document.querySelectorAll(`.${group.column}`)) updateContainer(column, group)
    }
    for (const [rule, patch] of pending) {
      rule.selectorText = patch.replacement
      patches.set(rule, patch)
    }
    for (const [element, attributes] of owned) {
      if (!element.isConnected) restoreElement(element, attributes)
    }
  }

  const observer = new MutationObserver(records => {
    const containers = new Map<Element, FlowClasses>()
    const rows = new Map<Element, FlowClasses>()
    let discoverNeeded = false
    let removedRows = false
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement
      if (target === null) continue
      const containerGroup = groupFor(target)
      if (containerGroup !== undefined) {
        containers.set(target, containerGroup)
        removedRows ||= record.removedNodes.length > 0
      } else {
        const row = target.matches(NODE_SLOT) ? target.parentElement : target
        const group = groupFor(row?.parentElement ?? null)
        if (row !== null && group !== undefined) rows.set(row, group)
      }
      if (record.type !== 'childList') continue
      if (target.matches(`style[data-plugin="${HOST_PLUGIN}"]`)) discoverNeeded = true
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (!(node instanceof Element)) continue
        if (node.matches(`style[data-plugin="${HOST_PLUGIN}"], [data-chat-flow]`)
          || node.querySelector('[data-chat-flow]') !== null) discoverNeeded = true
      }
    }
    if (discoverNeeded) discover()
    else {
      for (const [container, group] of containers) updateContainer(container, group)
      for (const [row, group] of rows) updateRow(row, group)
    }
    if (removedRows) {
      for (const [element, attributes] of owned) {
        if (!element.isConnected) restoreElement(element, attributes)
      }
    }
  })

  discover()
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['hidden', 'class', 'data-slot'],
  })
  return () => {
    observer.disconnect()
    removeContainment()
    for (const [rule, patch] of patches) {
      if (rule.selectorText === patch.replacement) rule.selectorText = patch.original
    }
    for (const [element, attributes] of owned) restoreElement(element, attributes)
  }
}
