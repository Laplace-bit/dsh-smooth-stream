import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement, type ComponentProps, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TypewriterAssistantNodeView } from '../components/smooth-stream/src/client/TypewriterAssistantNodeView.tsx'

const engine = vi.hoisted(() => ({
  shown: undefined as string | undefined,
  options: undefined as { enabled: boolean, onRevealCommit?: () => void } | undefined,
  notify: vi.fn(),
}))
vi.mock('../components/smooth-stream/src/client/useSmoothStreamContent.ts', () => ({
  useSmoothStreamContent: (text: string, options: typeof engine.options) => {
    engine.options = options
    return options?.enabled ? engine.shown ?? text : text
  },
}))
vi.mock('../components/smooth-stream/src/client/harnessIcons.ts', () => ({ IconThink: () => null, IconChevronDown: () => null }))
vi.mock('../components/smooth-stream/src/client/teleprompterGlide.ts', () => ({ notifyFollowCommit: engine.notify }))
vi.mock('../components/smooth-stream/src/client/FollowHost.tsx', () => ({ FollowHost: ({ children }: { children: ReactNode }) => children }))
vi.mock('../components/smooth-stream/src/client/useFpsGuard.ts', () => ({ useFpsGuard: () => ({ ref: { current: null }, shouldHoldBack: () => false }) }))
vi.mock('../components/smooth-stream/src/client/useLogarithmicFade.ts', () => ({ useLogarithmicFade: () => {} }))
vi.mock('../components/smooth-stream/src/client/primitives-compat.tsx', () => ({ MarkdownText: () => null, JsonBlock: () => null, ImageGallery: () => null }))

type Props = ComponentProps<typeof TypewriterAssistantNodeView>
/**
 * Fold answers used by this suite. `autoExpand: false` used to switch the
 * retired `thinkAutoExpand` boolean off; it now selects the per-phase policy
 * that never opens the block on its own (running and settled both collapsed).
 */
const AUTO_FOLD = { running: 'expanded', settled: 'collapsed', height: 'limited' } as const
const MANUAL_FOLD = { running: 'collapsed', settled: 'collapsed', height: 'limited' } as const
function props(text: string, options: { running?: boolean, autoExpand?: boolean } = {}): Props {
  return {
    node: {
      kind: 'assistant-step', location: { kind: 'unresolved' },
      data: { status: options.running === false ? 'ok' : 'running', blocks: [{ kind: 'reasoning', text }], turn: 1, step: 1, time: 0 },
    },
    useTurnData: () => undefined,
    openFile: () => {}, fileMentions: () => undefined,
    t: (key: string) => key,
    thinkFold: options.autoExpand === false ? MANUAL_FOLD : AUTO_FOLD,
    logarithmicFade: false,
    motionPreference: 'force-smooth',
  } as unknown as Props
}
function body(container: HTMLElement): HTMLElement {
  const element = container.querySelector('[data-disclosure-content] > div')
  if (!(element instanceof HTMLElement)) throw new Error('missing reasoning body')
  return element
}
function preview(container: HTMLElement): string {
  return container.querySelector('[data-follow-end]')?.textContent ?? ''
}
function expectUnmounted(container: HTMLElement) {
  expect(container.querySelector('[data-disclosure-content][data-collapsed]')?.childNodes.length).toBe(0)
}

beforeEach(() => {
  engine.shown = undefined
  engine.options = undefined
  engine.notify.mockClear()
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
})
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals()
  delete (Range.prototype as Partial<Range>).getBoundingClientRect
})

function mockThinkingGeometry() {
  let columns = 73
  const geometry = vi.fn(function (this: Range) {
    const source = this.startContainer.textContent ?? ''
    let line = 0
    let column = 0
    // Deterministic soft wraps + real newlines; UTF-16 offsets still address
    // whole emoji, as browser Range does.
    for (const char of source.slice(0, this.startOffset)) {
      if (char === '\n') { line += 1; column = 0 }
      else {
        if (column === columns) { line += 1; column = 0 }
        column += char.length
      }
    }
    if (column === columns) line += 1
    return { top: line * 24, height: 16, width: 8 } as DOMRect
  })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, writable: true, value: geometry })
  const observers: { callback: ResizeObserverCallback, target?: Element }[] = []
  vi.stubGlobal('ResizeObserver', class {
    item: typeof observers[number]
    constructor(callback: ResizeObserverCallback) { this.item = { callback }; observers.push(this.item) }
    observe(target: Element) { this.item.target = target }
    disconnect() {}
  })
  return {
    geometry,
    resize(target: Element, width: number, height: number, nextColumns = columns) {
      columns = nextColumns
      act(() => {
        for (const item of observers) {
          if (item.target === target) item.callback([{ target, contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      })
    },
    cleanup() { delete (Range.prototype as Partial<Range>).getBoundingClientRect },
  }
}

describe('long reasoning bounded DOM work', () => {
  it('isolates only actual rendered line starts and amortizes reads across live appends', () => {
    const mock = mockThinkingGeometry()
    let text = 'a'.repeat(10_000)
    const view = render(createElement(TypewriterAssistantNodeView, props(text)))
    const content = body(view.container)
    const chunks = content.querySelectorAll('[data-thinking-chunk="block"]')
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]?.textContent?.length).toBe(219) // 256-character target rounds down to 3 actual 73-character lines
    let end = 0
    for (const chunk of chunks) {
      end += chunk.textContent?.length ?? 0
      expect(end % 73).toBe(0)
    }
    expect(content.textContent).toBe(text)
    const first = content.firstChild
    const reads = mock.geometry.mock.calls.length
    for (let index = 0; index < 20; index += 1) {
      text += 'a'
      view.rerender(createElement(TypewriterAssistantNodeView, props(text)))
    }
    expect(mock.geometry.mock.calls.length).toBe(reads)
    expect(content.firstChild).toBe(first)
    expect(content.textContent).toBe(text)
  })

  it('remeasures on width changes only, and preserves emoji, newlines and equal-length corrections', () => {
    const mock = mockThinkingGeometry()
    const original = 'a'.repeat(2043) + '😀\n' + '🧠 source line\n'.repeat(700)
    const view = render(createElement(TypewriterAssistantNodeView, props(original)))
    const content = body(view.container)
    mock.resize(content, 730, 100)
    const reads = mock.geometry.mock.calls.length
    const first = content.firstChild
    mock.resize(content, 730, 200)
    expect(mock.geometry.mock.calls.length).toBe(reads)
    expect(content.firstChild).toBe(first)
    mock.resize(content, 610, 200, 61)
    expect(mock.geometry.mock.calls.length).toBeGreaterThan(reads)
    expect(content.textContent).toBe(original)
    const corrected = 'Z' + original.slice(1)
    view.rerender(createElement(TypewriterAssistantNodeView, props(corrected)))
    expect(content.textContent).toBe(corrected)
    for (const chunk of content.children) expect(chunk.textContent).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
  })

  it('falls back to inline layout when later source introduces bidi paragraph context', () => {
    mockThinkingGeometry()
    const text = 'a'.repeat(10_000)
    const view = render(createElement(TypewriterAssistantNodeView, props(text)))
    expect(body(view.container).querySelector('[data-thinking-chunk="block"]')).not.toBeNull()
    view.rerender(createElement(TypewriterAssistantNodeView, props(text + ' שלום')))
    expect(body(view.container).querySelector('[data-thinking-chunk="block"]')).toBeNull()
    expect(body(view.container).textContent).toBe(text + ' שלום')
  })

  it('copies selected original source without CSS block-inserted clipboard newlines', () => {
    mockThinkingGeometry()
    const text = 'hello 😀\n' + 'a'.repeat(10_000)
    const view = render(createElement(TypewriterAssistantNodeView, props(text)))
    const content = body(view.container)
    const selection = window.getSelection()!
    const range = document.createRange()
    range.selectNodeContents(content)
    selection.removeAllRanges()
    selection.addRange(range)
    const setData = vi.fn()
    const event = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { setData } })
    content.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(setData).toHaveBeenCalledWith('text/plain', text)
    selection.removeAllRanges()
  })

  it('retains a 250k newline-free body with bounded text nodes and stable immutable history', () => {
    let text = 'long reasoning '.repeat(18_000)
    const view = render(createElement(TypewriterAssistantNodeView, props(text)))
    const content = body(view.container)
    expect(content.textContent).toBe(text)
    const first = content.firstElementChild
    const firstText = first?.firstChild
    expect(first?.textContent?.length).toBeLessThanOrEqual(256)
    const changed: MutationRecord[] = []
    const observer = new MutationObserver(records => changed.push(...records))
    if (first !== null) observer.observe(first, { characterData: true, childList: true, subtree: true })
    for (let index = 0; index < 80; index += 1) {
      text += ` token${index}`
      view.rerender(createElement(TypewriterAssistantNodeView, props(text)))
      expect(content.textContent).toBe(text)
      expect(content.firstElementChild).toBe(first)
      expect(first?.firstChild).toBe(firstText)
      for (const span of content.children) expect(span.textContent?.length).toBeLessThanOrEqual(512)
    }
    expect(observer.takeRecords()).toHaveLength(0)
    expect(changed).toHaveLength(0)
    observer.disconnect()
  })

  it('keeps surrogate pairs intact at chunk and preview seams without losing selectable text', () => {
    const text = 'a'.repeat(2047) + '😀' + '🧠思考'.repeat(5000)
    const view = render(createElement(TypewriterAssistantNodeView, props(text, { autoExpand: false })))
    expectUnmounted(view.container)
    expect(preview(view.container).length).toBeGreaterThan(0)
    expect(preview(view.container).length).toBeLessThanOrEqual(320)
    expect(preview(view.container)).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
    fireEvent.click(view.getByRole('button'))
    const content = body(view.container)
    expect(content.textContent).toBe(text)
    expect(content.children.length).toBeGreaterThan(1)
    for (const span of content.children) {
      const value = span.textContent ?? ''
      expect(value).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
    }
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(content)
    selection?.removeAllRanges()
    selection?.addRange(range)
    expect(selection?.toString()).toBe(text)
    selection?.removeAllRanges()
  })

  it('invalidates frozen history on equal-length edits, tail replacements and truncation', () => {
    const original = 'x'.repeat(90_000)
    const view = render(createElement(TypewriterAssistantNodeView, props(original)))
    for (const text of ['Y' + original.slice(1), 'Y' + original.slice(1, -5) + 'other', 'short 😀', 'new'.repeat(40_000)]) {
      view.rerender(createElement(TypewriterAssistantNodeView, props(text)))
      expect(body(view.container).textContent).toBe(text)
    }
  })

  it('does not animate or notify hidden reveals, but retains the full collapsed source and manual toggles', () => {
    let text = 'reasoning without newlines '.repeat(9000)
    engine.shown = 'lagging reveal'
    const view = render(createElement(TypewriterAssistantNodeView, props(text, { autoExpand: false })))
    expect(view.getByRole('button').getAttribute('aria-expanded')).toBe('false')
    expect(engine.options?.enabled).toBe(false)
    expectUnmounted(view.container)
    expect(preview(view.container).length).toBeLessThanOrEqual(320)
    engine.notify.mockClear()
    engine.options?.onRevealCommit?.()
    expect(engine.notify).not.toHaveBeenCalled()
    text += ' newest source'
    view.rerender(createElement(TypewriterAssistantNodeView, props(text, { autoExpand: false })))
    expectUnmounted(view.container)
    expect(preview(view.container)).toMatch(/ newest source$/)
    engine.shown = undefined
    fireEvent.click(view.getByRole('button'))
    expect(body(view.container).textContent).toBe(text)
    expect(engine.options?.enabled).toBe(true)
    expect(view.getByRole('button').getAttribute('aria-expanded')).toBe('true')
    engine.options?.onRevealCommit?.()
    expect(engine.notify).toHaveBeenCalledTimes(1)
    const queuedCommit = engine.options?.onRevealCommit
    fireEvent.click(view.getByRole('button'))
    queuedCommit?.()
    expect(engine.notify).toHaveBeenCalledTimes(1)
    expect(engine.options?.enabled).toBe(false)
    expectUnmounted(view.container)
    fireEvent.click(view.getByRole('button'))
    expect(body(view.container).textContent).toBe(text)
  })

  it('does not steal the reading position after a manual upward scroll or a collapse', () => {
    const frames: FrameRequestCallback[] = []
    vi.mocked(requestAnimationFrame).mockImplementation(callback => { frames.push(callback); return frames.length })
    const text = 'manual scrolling reasoning '.repeat(10_000)
    const view = render(createElement(TypewriterAssistantNodeView, props(text)))
    const content = body(view.container)
    Object.defineProperties(content, {
      scrollHeight: { configurable: true, value: 10_000 },
      clientHeight: { configurable: true, value: 400 },
    })
    content.scrollTop = 120
    fireEvent.wheel(content, { deltaY: -10 })
    for (const callback of frames.splice(0)) callback(16)
    expect(content.scrollTop).toBe(120)
    view.rerender(createElement(TypewriterAssistantNodeView, props(text + ' append')))
    for (const callback of frames.splice(0)) callback(32)
    expect(content.scrollTop).toBe(120)
    fireEvent.click(view.getByRole('button'))
    for (const callback of frames.splice(0)) callback(48)
    expect(content.scrollTop).toBe(120)
    expectUnmounted(view.container)
    expect(content.isConnected).toBe(false)
    fireEvent.click(view.getByRole('button'))
    expect(body(view.container).textContent).toBe(text + ' append')
  })

  it('bounds preview scans for long whitespace bursts and the settled first line', () => {
    const text = '😀'.repeat(150_000)
    const view = render(createElement(TypewriterAssistantNodeView, props(text, { autoExpand: false })))
    expect(preview(view.container).length).toBeLessThanOrEqual(320)
    view.rerender(createElement(TypewriterAssistantNodeView, props(text + ' '.repeat(90_000), { autoExpand: false })))
    expect(preview(view.container)).toBe('')
    expectUnmounted(view.container)
    fireEvent.click(view.getByRole('button'))
    expect(body(view.container).textContent).toBe(text + ' '.repeat(90_000))
    fireEvent.click(view.getByRole('button'))
    view.rerender(createElement(TypewriterAssistantNodeView, props(text, { running: false, autoExpand: false })))
    const header = view.getByRole('button').textContent ?? ''
    expect(header.length).toBeLessThan(400)
    expect(header).toContain(text.slice(0, 320))
    expectUnmounted(view.container)
    fireEvent.click(view.getByRole('button'))
    expect(body(view.container).textContent).toBe(text)
  })

  it('syncs the entire source immediately on stop and permits settled manual expansion', () => {
    const text = 'first line\n' + 'finished reasoning 😀 '.repeat(12_000)
    engine.shown = 'first line\npartial'
    const view = render(createElement(TypewriterAssistantNodeView, props(text)))
    expect(body(view.container).textContent).toBe(engine.shown)
    view.rerender(createElement(TypewriterAssistantNodeView, props(text, { running: false })))
    expectUnmounted(view.container)
    expect(engine.options?.enabled).toBe(false)
    expect(view.getByRole('button').textContent).toContain('first line')
    expect(view.getByRole('button').getAttribute('aria-expanded')).toBe('false')
    vi.mocked(requestAnimationFrame).mockClear()
    fireEvent.click(view.getByRole('button'))
    expect(view.getByRole('button').getAttribute('aria-expanded')).toBe('true')
    expect(body(view.container).textContent).toBe(text)
    expect(requestAnimationFrame).not.toHaveBeenCalled()
  })
})
