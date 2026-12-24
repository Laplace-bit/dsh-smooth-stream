import { afterEach, beforeEach, vi } from 'vitest'
import { FrameCoordinator } from '../components/smooth-stream/src/client/FrameCoordinator.ts'

beforeEach(() => {
  if (!window.matchMedia) vi.stubGlobal('matchMedia', (media: string) => {
    const events = new EventTarget()
    return Object.assign(events, {
      matches: false, media, onchange: null,
      addListener: (listener: EventListener) => events.addEventListener('change', listener),
      removeListener: (listener: EventListener) => events.removeEventListener('change', listener),
    })
  })
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
})
afterEach(() => {
  FrameCoordinator.forDocument(document).shutdown()
})
