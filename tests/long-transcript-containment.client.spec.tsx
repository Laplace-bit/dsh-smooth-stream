import { afterEach, expect, it, vi } from 'vitest'
import { installLongTranscriptContainment } from '../components/smooth-stream/src/client/longTranscriptContainment.ts'

let dispose: (() => void) | undefined

function makeFlow(count: number, rowsPerTurn = 1): HTMLElement {
  const flow = document.createElement('div')
  flow.setAttribute('data-chat-flow', '')
  for (let index = 0; index < count; index += 1) {
    const row = document.createElement('div')
    row.setAttribute('data-chat-turn', String(Math.floor(index / rowsPerTurn)))
    row.getBoundingClientRect = () => ({ height: index + 40 }) as DOMRect
    flow.appendChild(row)
  }
  return flow
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

it('keeps distant rich turns at their measured height and expands them before reading', () => {
  let deliver: IntersectionObserverCallback | undefined
  class NearbyObserver {
    constructor(callback: IntersectionObserverCallback) { deliver = callback }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', NearbyObserver)
  const port = document.createElement('div')
  port.setAttribute('data-conversation-scroll', '')
  port.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect
  const flow = makeFlow(16)
  for (const [index, row] of [...flow.children].entries()) {
    row.getBoundingClientRect = () => ({ top: 2000 + index * 100,
      bottom: 2040 + index * 100, height: 40 }) as DOMRect
    const content = document.createElement('span')
    content.style.display = 'inline-block'
    row.appendChild(content)
  }
  port.appendChild(flow)
  document.body.appendChild(port)
  dispose = installLongTranscriptContainment()
  const old = flow.children[0] as HTMLElement
  const content = old.firstElementChild as HTMLElement
  expect(old.style.height).toBe('40px')
  expect(content.style.display).toBe('none')
  deliver?.([{ target: old, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
  expect(old.style.height).toBe('')
  expect(old.style.contentVisibility).toBe('auto')
  expect(content.style.display).toBe('inline-block')
  deliver?.([{ target: old, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
  expect(content.style.display).toBe('none')
  dispose()
  dispose = undefined
  expect(old.style.height).toBe('')
  expect(content.style.display).toBe('inline-block')
})

it('contains only old turns in long chats and restores them after a session switch', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const port = document.createElement('div')
  port.setAttribute('data-conversation-scroll', '')
  const oldFlow = makeFlow(32, 2)
  port.appendChild(oldFlow)
  document.body.appendChild(port)

  dispose = installLongTranscriptContainment()
  const rows = [...oldFlow.children] as HTMLElement[]
  expect(rows[0]?.style.contentVisibility).toBe('auto')
  expect(rows[0]?.style.containIntrinsicSize).toBe('auto 40px')
  expect(rows[27]?.style.contentVisibility).toBe('auto')
  expect(rows[28]?.style.contentVisibility).toBe('')
  expect(rows[29]?.style.contentVisibility).toBe('')
  expect(rows[30]?.style.contentVisibility).toBe('')

  const nextFlow = makeFlow(3)
  oldFlow.replaceWith(nextFlow)
  vi.advanceTimersByTime(2000)
  expect(rows[0]?.style.contentVisibility).toBe('')
  expect(rows[0]?.style.containIntrinsicSize).toBe('')
  expect((nextFlow.children[0] as HTMLElement).style.contentVisibility).toBe('')

  const fresh = makeFlow(30)
  nextFlow.replaceWith(fresh)
  vi.advanceTimersByTime(2000)
  expect((fresh.children[0] as HTMLElement).style.contentVisibility).toBe('auto')
  dispose()
  dispose = undefined
  expect((fresh.children[0] as HTMLElement).style.contentVisibility).toBe('')
})

it('waits until the send flight has finished before measuring the previous turn', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const port = document.createElement('div')
  port.setAttribute('data-conversation-scroll', '')
  const flow = makeFlow(12)
  port.appendChild(flow)
  document.body.appendChild(port)
  dispose = installLongTranscriptContainment()

  const previous = flow.children[10] as HTMLElement
  const measure = vi.spyOn(previous, 'getBoundingClientRect')
  const next = document.createElement('div')
  next.setAttribute('data-chat-turn', '12')
  flow.appendChild(next)
  await Promise.resolve()
  expect(previous.style.contentVisibility).toBe('')
  expect(measure).not.toHaveBeenCalled()
  vi.advanceTimersByTime(749)
  expect(measure).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(measure).toHaveBeenCalledOnce()
  expect(previous.style.contentVisibility).toBe('auto')
})

function makeSlottedFlow(count: number): { flow: HTMLElement, slot: HTMLElement } {
  const flow = document.createElement('div')
  flow.setAttribute('data-chat-flow', '')
  const older = document.createElement('button')
  flow.appendChild(older)
  const slot = makeFlow(count)
  slot.removeAttribute('data-chat-flow')
  slot.setAttribute('data-slot', 'conversation.chat.flow')
  slot.style.display = 'contents'
  flow.appendChild(slot)
  const port = document.createElement('div')
  port.setAttribute('data-conversation-scroll', '')
  port.appendChild(flow)
  document.body.appendChild(port)
  return { flow, slot }
}

it('contains Host slot rows without hiding their children or fixing their height', () => {
  const { flow, slot } = makeSlottedFlow(16)
  const row = slot.children[0] as HTMLElement
  row.getBoundingClientRect = () => ({ height: 40.25 }) as DOMRect
  const child = document.createElement('span')
  child.textContent = 'searchable history'
  row.appendChild(child)
  const constructed = vi.fn()
  const watched: Element[] = []
  vi.stubGlobal('IntersectionObserver', class {
    constructor() { constructed() }
    observe(target: Element) { watched.push(target) }
    unobserve() {}
    disconnect() {}
  })

  dispose = installLongTranscriptContainment()
  expect(row.style.contentVisibility).toBe('auto')
  expect(row.style.containIntrinsicSize).toBe('auto 40.25px')
  expect(row.style.height).toBe('')
  expect(child.style.display).toBe('')
  // Rows inside the display:contents slot still own real boxes, so the offscreen
  // expansion policy watches them like any other row instead of skipping the slot.
  expect(constructed).toHaveBeenCalledOnce()
  expect(watched).toContain(row)
  expect((slot.children[14] as HTMLElement).style.contentVisibility).toBe('')
  expect((flow.children[0] as HTMLElement).style.contentVisibility).toBe('')
  expect(slot.style.contentVisibility).toBe('')

  dispose()
  dispose = undefined
  expect(row.style.contentVisibility).toBe('')
  expect(row.style.containIntrinsicSize).toBe('')
  expect(child.textContent).toBe('searchable history')
})

it('observes rows inserted inside the Host slot after the settle delay', async () => {
  vi.useFakeTimers()
  const { slot } = makeSlottedFlow(12)
  dispose = installLongTranscriptContainment()
  const previous = slot.children[10] as HTMLElement
  const measure = vi.spyOn(previous, 'getBoundingClientRect')
  const next = document.createElement('div')
  next.setAttribute('data-chat-turn', '12')
  slot.appendChild(next)
  await Promise.resolve()
  vi.advanceTimersByTime(749)
  expect(measure).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(measure).toHaveBeenCalledOnce()
  expect(previous.style.contentVisibility).toBe('auto')
})

it('restores a replaced slot and discovers its replacement without a flow remount', async () => {
  vi.useFakeTimers()
  const { slot } = makeSlottedFlow(16)
  dispose = installLongTranscriptContainment()
  const old = slot.children[0] as HTMLElement
  const next = makeFlow(20)
  next.removeAttribute('data-chat-flow')
  next.setAttribute('data-slot', 'conversation.chat.flow')
  slot.replaceWith(next)
  await Promise.resolve()
  vi.advanceTimersByTime(750)
  expect(old.style.contentVisibility).toBe('')
  expect((next.children[0] as HTMLElement).style.contentVisibility).toBe('auto')
  expect((next.children[18] as HTMLElement).style.contentVisibility).toBe('')
})
