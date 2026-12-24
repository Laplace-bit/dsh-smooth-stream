import { afterEach, describe, expect, it, vi } from 'vitest'
import { FLOW_OLDER_ATTRIBUTE, FLOW_VISIBLE_ATTRIBUTE, installChatFlowStyleIsolation } from '../components/smooth-stream/src/client/chatFlowStyleIsolation.ts'

const visible = ':not([hidden]):not(.host_flowItem:is(:empty, :has(> [data-slot="conversation.chat.node"]:empty)))'
const selector = `:is(.host_column, [data-slot="conversation.chat.flow"]) > ${visible} ~ ${visible}, .host_column:has(> .host_older) > [data-slot="conversation.chat.flow"] > ${visible}`
const originalCss = `${selector} { margin-top: var(--dsh-chat-flow-gap, 6px) }`
let dispose: (() => void) | undefined
const styles: HTMLStyleElement[] = []

function sheet(owner = '@deepseek-ai/dsh-client-ui-chat'): HTMLStyleElement {
  const style = document.createElement('style')
  style.dataset.plugin = owner
  style.dataset.pluginCss = '@deepseek-ai/dsh-client-ui-chat/ChatView.module.css'
  style.textContent = originalCss
  document.head.appendChild(style)
  styles.push(style)
  return style
}

function flow(): { column: HTMLElement, slot: HTMLElement, row: HTMLElement, node: HTMLElement } {
  const column = document.createElement('div')
  column.className = 'host_column'
  column.setAttribute('data-chat-flow', '')
  column.innerHTML = '<div class="host_older"></div><div data-slot="conversation.chat.flow"><div class="host_flowItem"><div data-slot="conversation.chat.node"></div></div></div>'
  document.body.appendChild(column)
  const slot = column.lastElementChild as HTMLElement
  const row = slot.firstElementChild as HTMLElement
  return { column, slot, row, node: row.firstElementChild as HTMLElement }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  for (const style of styles.splice(0)) style.remove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

/** jsdom has no layout: give a row the height its real DOM would report. */
function withHeight(row: HTMLElement, height: number): void {
  vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({ height } as DOMRect)
}

/** Flush the MutationObserver delivery and the queued containment scan. */
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

describe('flow row containment uses measured heights', () => {
  it('uses the first resize delivery for large histories without forcing layout on mount', async () => {
    let deliver!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { deliver = callback }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    try {
      dispose = installChatFlowStyleIsolation()
      const { slot } = flow()
      const rows = Array.from({ length: 50 }, (_, i) => {
        const row = document.createElement('div')
        row.dataset.chatFlowKey = String(i)
        withHeight(row, 24)
        slot.append(row)
        return row
      })
      await settle()
      const first = rows[0]!
      first.remove()
      await settle()
      deliver(rows.map(target => ({ target, borderBoxSize: [{ blockSize: 24 }] })) as unknown as ResizeObserverEntry[], {} as ResizeObserver)
      expect(first.style.containIntrinsicSize).toBe('')
      for (const row of rows.slice(1)) {
        expect(row.getBoundingClientRect).not.toHaveBeenCalled()
        expect(row.style.containIntrinsicSize).toBe('auto 24px')
      }
    } finally { vi.unstubAllGlobals() }
  })
  it('does not rescan history for sidebar updates and releases replaced rows', async () => {
    const { column, row } = flow()
    row.dataset.chatFlowKey = 'old'
    withHeight(row, 24)
    dispose = installChatFlowStyleIsolation()
    const queries = vi.spyOn(document, 'querySelectorAll')
    const sidebar = document.createElement('aside')
    document.body.append(sidebar)
    for (let n = 0; n < 5; n++) {
      sidebar.innerHTML = `<span>${n}</span>`
      await settle()
    }
    expect(queries.mock.calls.filter(([selector]) => selector.includes('data-chat-flow'))).toHaveLength(0)
    expect(row.getBoundingClientRect).toHaveBeenCalledOnce()
    column.remove()
    const next = flow().row
    next.dataset.chatFlowKey = 'next'
    withHeight(next, 48)
    await settle()
    expect(next.style.containIntrinsicSize).toBe('auto 48px')
    document.body.append(column)
    await settle()
    dispose?.()
    dispose = undefined
    expect(row.style.containIntrinsicSize).toBe('')
  })
  it('opens containment with the row real height instead of a fixed placeholder', async () => {
    const { row } = flow()
    row.setAttribute('data-chat-flow-key', 'measured-row')
    row.style.contentVisibility = 'visible'
    withHeight(row, 24)
    dispose = installChatFlowStyleIsolation()
    expect(row.style.contentVisibility).toBe('auto')
    expect(row.style.containIntrinsicSize).toBe('auto 24px')
  })

  it('leaves unmeasured rows and rows without a stable key in normal flow', async () => {
    const { row } = flow()
    withHeight(row, 0)
    row.setAttribute('data-chat-flow-key', 'zero-height-row')
    const anonymous = document.createElement('div')
    row.parentElement!.appendChild(anonymous)
    dispose = installChatFlowStyleIsolation()
    await Promise.resolve()
    expect(row.style.contentVisibility).toBe('')
    expect(row.style.containIntrinsicSize).toBe('')
    expect(anonymous.style.contentVisibility).toBe('')
  })

  it('re-measures rows appended later and restores inline styles on dispose', async () => {
    dispose = installChatFlowStyleIsolation()
    const { row } = flow()
    row.setAttribute('data-chat-flow-key', 'appended-row')
    withHeight(row, 240)
    await settle()
    expect(row.style.contentVisibility).toBe('auto')
    expect(row.style.containIntrinsicSize).toBe('auto 240px')
    dispose?.()
    dispose = undefined
    expect(row.style.contentVisibility).toBe('')
    expect(row.style.containIntrinsicSize).toBe('')
  })

  it('reuses measured history heights only for the same conversation', async () => {
    let deliver!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { deliver = callback }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    const mount = (id: string) => {
      const { column, row } = flow()
      column.dataset.conversationSession = id
      row.dataset.chatFlowKey = 'same-key'
      withHeight(row, 144)
      return { column, row }
    }
    try {
      const first = mount('a')
      dispose = installChatFlowStyleIsolation()
      deliver([{ target: first.row, borderBoxSize: [{ blockSize: 144 }] }] as unknown as ResizeObserverEntry[], {} as ResizeObserver)
      first.column.remove()
      const other = mount('b')
      const again = mount('a')
      await settle()
      expect(other.row.style.containIntrinsicSize).toBe('')
      expect(again.row.style.containIntrinsicSize).toBe('auto 144px')
      expect(again.row.getBoundingClientRect).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps the intrinsic size in sync with later height changes', async () => {
    const callbacks: ResizeObserverCallback[] = []
    vi.stubGlobal('ResizeObserver', class {
      private readonly callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) { this.callback = callback }
      observe(): void { callbacks.push(this.callback) }
      unobserve(): void {}
      disconnect(): void {}
    })
    const { row } = flow()
    row.setAttribute('data-chat-flow-key', 'growing-row')
    withHeight(row, 120)
    dispose = installChatFlowStyleIsolation()
    expect(row.getBoundingClientRect).not.toHaveBeenCalled()
    callbacks[0]?.([{ target: row, borderBoxSize: [{ blockSize: 120 }] }] as unknown as ResizeObserverEntry[], {} as ResizeObserver)
    expect(row.style.containIntrinsicSize).toBe('auto 120px')
    withHeight(row, 320)
    callbacks[0]?.([{ target: row } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    expect(row.style.containIntrinsicSize).toBe('auto 320px')
  })
})

describe('Host chat flow selector isolation', () => {
  it('replaces only the known Host selectors, preserving declarations and specificity', () => {
    const host = sheet()
    const other = sheet('another-plugin')
    const { column, row, node } = flow()
    node.textContent = 'reply'
    dispose = installChatFlowStyleIsolation()
    const rule = host.sheet!.cssRules[0] as CSSStyleRule
    expect(rule.selectorText).not.toContain(':has(')
    expect(rule.selectorText).toContain(`[${FLOW_VISIBLE_ATTRIBUTE}]`.repeat(4))
    expect(rule.style.getPropertyValue('margin-top')).toBe('var(--dsh-chat-flow-gap, 6px)')
    expect((other.sheet!.cssRules[0] as CSSStyleRule).selectorText).toBe(selector)
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    expect(column.hasAttribute(FLOW_OLDER_ATTRIBUTE)).toBe(true)
    dispose()
    dispose = undefined
    expect(rule.selectorText).toBe(selector)
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    expect(column.hasAttribute(FLOW_OLDER_ATTRIBUTE)).toBe(false)
  })

  it('tracks empty, hidden, and revealed rows without changing their DOM content', async () => {
    sheet()
    const { row, node, column } = flow()
    dispose = installChatFlowStyleIsolation()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    node.textContent = 'reply'
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    row.setAttribute('hidden', 'until-found')
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    row.removeAttribute('hidden')
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    node.textContent = ''
    column.firstElementChild!.remove()
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    expect(column.hasAttribute(FLOW_OLDER_ATTRIBUTE)).toBe(false)
    expect(row.firstElementChild).toBe(node)
  })

  it('does not rescan row visibility for streamed text inside a nonempty node', async () => {
    sheet()
    const { row, node } = flow()
    node.innerHTML = '<p>reply</p>'
    dispose = installChatFlowStyleIsolation()
    const match = vi.spyOn(row, 'matches')
    node.firstChild!.firstChild!.nodeValue = 'reply grows'
    await Promise.resolve()
    expect(match).not.toHaveBeenCalled()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
  })

  it('preserves preexisting attributes and cleans detached rows', async () => {
    sheet()
    const { row, node } = flow()
    row.setAttribute(FLOW_VISIBLE_ATTRIBUTE, 'previous')
    node.textContent = 'reply'
    dispose = installChatFlowStyleIsolation()
    row.remove()
    await Promise.resolve()
    expect(row.getAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe('previous')
    dispose()
    dispose = undefined
    expect(row.getAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe('previous')
  })

  it('handles a late Host stylesheet, new viewport, and stylesheet replacement', async () => {
    dispose = installChatFlowStyleIsolation()
    const host = sheet()
    const first = flow()
    first.node.textContent = 'first'
    await Promise.resolve()
    expect(first.row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    const second = flow()
    second.node.textContent = 'second'
    host.textContent = originalCss
    await Promise.resolve()
    expect((host.sheet!.cssRules[0] as CSSStyleRule).selectorText).not.toContain(':has(')
    expect(second.row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    dispose()
    dispose = undefined
    expect((host.sheet!.cssRules[0] as CSSStyleRule).selectorText).toBe(selector)
  })
})
