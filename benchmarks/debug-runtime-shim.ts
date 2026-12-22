import { DEFAULT_STREAM_DEBUG_TUNING } from '../components/smooth-stream/src/settings.ts'

/** Browser diagnostics are intentionally absent from the pure benchmark. */
export const debugRuntime = {
  /** No diagnostics panel exists here, so hot-path instrumentation stays off. */
  isEnabled: () => false,
  activeTuning: () => DEFAULT_STREAM_DEBUG_TUNING,
  reportFollow: () => {},
}

/** No stream is active in the pure benchmark harness. */
export function readNewestStreamMetric(): null {
  return null
}
