// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { countUserRows, measureReadingAnchor } from '../components/smooth-stream/src/client/teleprompterGlide.ts'

function row(kind?: string, top = 100): HTMLElement {
  const element = document.createElement('div')
  if (kind !== undefined) element.setAttribute('data-chat-flow-kind', kind)
  element.getBoundingClientRect = () => ({ top, width: 500, height: 40 }) as DOMRect
  return element
}

function fixture(size = 1200): { port: HTMLElement; flow: HTMLElement } {
  const port = document.createElement('div')
  const flow = document.createElement('div')
  flow.setAttribute('data-chat-flow', '')
  for (let index = 0; index < size; index++) {
    flow.appendChild(row(index % 2 === 0 ? 'user' : 'assistant'))
  }
  port.appendChild(flow)
  document.body.appendChild(port)
  return { port, flow }
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('follow hotpath bounded history work', () => {
  it('measures a tail anchor without enumerating history on repeated frames', () => {
    const { port, flow } = fixture()
    const status = row('status')
    flow.appendChild(status)
    const iterator = vi.spyOn(flow.children, Symbol.iterator)
    const historicalRead = vi.spyOn(flow.firstElementChild!, 'getAttribute')
    expect(measureReadingAnchor(port)).toBeNull()
    for (let frame = 0; frame < 60; frame++) {
      expect(measureReadingAnchor(port)).toMatchObject({
        anchor: flow.children[1199], index: 1199, delta: 0,
      })
    }
    expect(iterator).not.toHaveBeenCalled()
    expect(historicalRead).not.toHaveBeenCalled()
  })

  it('bridges only a detached same-slot replacement, not a new turn', () => {
    const { port, flow } = fixture(4)
    expect(measureReadingAnchor(port)).toBeNull()
    const replacement = row('assistant', 125)
    flow.lastElementChild!.replaceWith(replacement)
    expect(measureReadingAnchor(port)).toMatchObject({ anchor: replacement, index: 3, delta: 25 })
    flow.append(row('user'), row('assistant', 180))
    expect(measureReadingAnchor(port)).toBeNull()
    expect(measureReadingAnchor(port)).toMatchObject({ index: 5, delta: 0 })
  })

  it('preserves think-bearing and unlabelled fallback anchors', () => {
    const { port, flow } = fixture(2)
    const think = row(undefined, 120)
    think.innerHTML = '<span data-variant="think"></span>'
    flow.appendChild(think)
    expect(measureReadingAnchor(port)).toBeNull()
    expect(measureReadingAnchor(port)).toMatchObject({ anchor: think, index: 2 })
    flow.replaceChildren(row())
    expect(measureReadingAnchor(port)).toBeNull()
    expect(measureReadingAnchor(port)).toMatchObject({ anchor: flow.firstElementChild, index: 0 })
  })

  it('counts once across frames and deep streaming commits, including observer delivery', async () => {
    const { port, flow } = fixture()
    const read = vi.spyOn(HTMLElement.prototype, 'getAttribute')
    expect(countUserRows(port)).toBe(600)
    const reads = () => read.mock.calls.filter(([name]) => name === 'data-chat-flow-kind').length
    expect(reads()).toBe(1200)
    for (let frame = 0; frame < 60; frame++) expect(countUserRows(port)).toBe(600)
    const content = document.createElement('span')
    flow.lastElementChild!.appendChild(content)
    content.textContent = 'streaming'
    expect(countUserRows(port)).toBe(600)
    content.setAttribute('data-chat-flow-kind', 'user')
    await Promise.resolve()
    expect(countUserRows(port)).toBe(600)
    expect(reads()).toBe(1200)
  })

  it('invalidates synchronous appends, middle replacements, kind edits and removals', async () => {
    const { port, flow } = fixture(6)
    expect(countUserRows(port)).toBe(3)
    flow.appendChild(row('user'))
    expect(countUserRows(port)).toBe(4)
    flow.children[2]!.replaceWith(row('assistant'))
    expect(countUserRows(port)).toBe(3)
    flow.children[1]!.setAttribute('data-chat-flow-kind', 'user')
    expect(countUserRows(port)).toBe(4)
    flow.children[1]!.removeAttribute('data-chat-flow-kind')
    await Promise.resolve()
    expect(countUserRows(port)).toBe(3)
    flow.lastElementChild!.remove()
    expect(countUserRows(port)).toBe(2)
    const nextFlow = document.createElement('div')
    nextFlow.setAttribute('data-chat-flow', '')
    flow.replaceWith(nextFlow)
    expect(countUserRows(port)).toBe(-1)
    nextFlow.appendChild(row('assistant'))
    expect(countUserRows(port)).toBe(0)
    nextFlow.firstElementChild!.removeAttribute('data-chat-flow-kind')
    expect(countUserRows(port)).toBe(-1)
  })
})
