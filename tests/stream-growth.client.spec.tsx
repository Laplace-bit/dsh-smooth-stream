import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AnimatedDisclosure } from '../components/smooth-stream/src/client/AnimatedDisclosure.tsx'
import { useStreamGrowth } from '../components/smooth-stream/src/client/useStreamGrowth.ts'

afterEach(() => {
  cleanup()
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('glides delayed layout growth after completion and releases the height cap', () => {
  vi.useFakeTimers()
  let resize: ResizeObserverCallback
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe() {}
    disconnect() {}
  })
  function Row({ active }: { active: boolean }) {
    const ref = useStreamGrowth(active, true)
    return <div><div ref={ref} /></div>
  }
  const view = render(<Row active />)
  const host = view.container.firstElementChild as HTMLElement
  const body = host.firstElementChild as HTMLElement
  view.rerender(<Row active={false} />)
  vi.advanceTimersByTime(100)
  resize!([{ target: body, contentRect: new DOMRectReadOnly(0, 0, 0, 100),
    borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], {} as ResizeObserver)
  vi.advanceTimersByTime(64)
  expect(parseFloat(host.style.maxHeight)).toBeGreaterThan(0)
  expect(parseFloat(host.style.maxHeight)).toBeLessThan(100)
  vi.advanceTimersByTime(600)
  expect(host.style.maxHeight).toBe('')
  expect(host.style.overflow).toBe('')
})

it('holds a 13px contraction across assistant rows and releases on user scroll', () => {
  vi.useFakeTimers()
  const callbacks = new Map<Element, ResizeObserverCallback>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(node: Element) { callbacks.set(node, this.callback) }
    disconnect() {}
  })
  function Row() {
    const ref = useStreamGrowth(true, true)
    return <div><div ref={ref} /></div>
  }
  function Chat({ step }: { step: number }) {
    return <div data-conversation-scroll=""><div data-chat-transcript="" style={{ minHeight: '100px' }}><Row key={step} /></div></div>
  }
  const view = render(<Chat step={1} />)
  const port = view.container.firstElementChild as HTMLElement
  const flow = port.firstElementChild as HTMLElement
  Object.defineProperties(port, { clientHeight: { value: 1276 }, scrollHeight: { value: 4885 } })
  port.scrollTop = 3609
  const measure = (height: number) => callbacks.get(flow)!([
    { target: flow, contentRect: new DOMRectReadOnly(0, 0, 800, height),
      borderBoxSize: [{ blockSize: height, inlineSize: 800 }], contentBoxSize: [], devicePixelContentBoxSize: [] },
  ], {} as ResizeObserver)
  measure(4800) // Initial viewport sizing resets the guard.
  measure(4885)
  view.rerender(<Chat step={2} />)
  measure(4872)
  vi.advanceTimersByTime(500)
  expect(flow.style.minHeight).toBe('4885px')
  port.dispatchEvent(new WheelEvent('wheel'))
  expect(flow.style.minHeight).toBe('100px')
  expect(port.scrollTop).toBe(3609)
})

it('takes the held floor down with a collapsing disclosure and re-arms on later growth', async () => {
  vi.useFakeTimers()
  const callbacks = new Map<Element, ResizeObserverCallback>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(node: Element) { callbacks.set(node, this.callback) }
    disconnect() {}
  })
  let naturalHeight = 4885
  let finishTransition!: () => void
  const finished = new Promise<void>(resolve => { finishTransition = resolve })
  function Row() {
    const ref = useStreamGrowth(true, true)
    const [open, setOpen] = useState(true)
    return (
      <div>
        <div ref={ref}>
          <AnimatedDisclosure icon={<span>i</span>} title="Think" open={open} onToggle={() => setOpen(value => !value)}>
            <div>body</div>
          </AnimatedDisclosure>
        </div>
      </div>
    )
  }
  function Chat() {
    return (
      <div data-conversation-scroll="">
        <div data-chat-transcript="" style={{ minHeight: '100px' }}><Row /></div>
      </div>
    )
  }
  const view = render(<Chat />)
  const port = view.container.firstElementChild as HTMLElement
  const flow = port.firstElementChild as HTMLElement
  Object.defineProperties(port, {
    clientHeight: { configurable: true, value: 500 },
    scrollHeight: {
      configurable: true,
      get: () => Math.max(naturalHeight, Number.parseFloat(flow.style.minHeight) || 0),
    },
  })
  port.scrollTop = 4385
  const measure = (height: number) => callbacks.get(flow)!([
    { target: flow, contentRect: new DOMRectReadOnly(0, 0, 800, height),
      borderBoxSize: [{ blockSize: height, inlineSize: 800 }], contentBoxSize: [], devicePixelContentBoxSize: [] },
  ], {} as ResizeObserver)
  measure(4800) // Initial viewport sizing resets the guard.
  measure(4885)
  expect(flow.style.minHeight).toBe('4885px')

  const track = view.container.querySelector('[data-disclosure-content]') as HTMLElement
  Object.defineProperty(track, 'getAnimations', {
    configurable: true,
    value: () => [{ transitionProperty: 'grid-template-rows', finished }],
  })
  act(() => { fireEvent.click(view.container.querySelector('[data-disclosure-row]') as HTMLElement) })
  expect(view.container.querySelector('[data-disclosure-row]')?.getAttribute('aria-expanded')).toBe('false')
  // Collapse starts: release the held height and do not re-lock it while the row shrinks.
  expect(flow.style.minHeight).toBe('100px')
  naturalHeight = 4577
  act(() => measure(4577))
  expect(flow.style.minHeight).toBe('100px')

  // The transition finishes; a later growth is allowed to hold a new floor.
  await act(async () => { finishTransition(); await finished })
  expect(track.childElementCount).toBe(0)
  naturalHeight = 4700
  act(() => measure(4700))
  expect(flow.style.minHeight).toBe('4700px')
})
