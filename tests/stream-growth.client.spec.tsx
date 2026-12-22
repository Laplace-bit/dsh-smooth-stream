import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useStreamGrowth } from '../components/smooth-stream/src/client/useStreamGrowth.ts'

afterEach(() => {
  cleanup()
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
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
