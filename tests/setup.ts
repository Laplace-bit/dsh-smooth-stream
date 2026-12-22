import { afterEach, beforeEach, vi } from 'vitest'
import { FrameCoordinator } from '../components/smooth-stream/src/client/FrameCoordinator.ts'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
})
afterEach(() => {
  FrameCoordinator.forDocument(document).shutdown()
})
