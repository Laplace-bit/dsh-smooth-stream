/** Animate the capped reasoning pane independently of the conversation scrollport. */
export const THINK_TAIL_SETTLE_PX = 0.5

export interface ThinkTailFrame {
  readonly write: number | null
  readonly lastMs: number
  readonly velocity: number
  readonly scrollHeight: number
  readonly again: boolean
}

export function thinkTailFrame(
  previous: Pick<ThinkTailFrame, 'lastMs' | 'velocity' | 'scrollHeight'>,
  view: {
    readonly scrollTop: number
    readonly scrollHeight: number
    readonly clientHeight: number
    readonly reduced: boolean
  },
  now: number,
): ThinkTailFrame {
  const { scrollHeight, scrollTop, clientHeight } = view
  const max = Math.max(0, scrollHeight - clientHeight)
  const gap = max - scrollTop
  const settled = { lastMs: now, velocity: 0, scrollHeight, again: false }
  if (clientHeight <= 0 || gap <= THINK_TAIL_SETTLE_PX) return { ...settled, write: null }
  if (view.reduced) return { ...settled, write: max }

  // Carry velocity through successive wraps, but start fresh after idle or collapse.
  const elapsed = now - previous.lastMs
  const continuing = previous.lastMs > 0 && elapsed > 0 && elapsed < 80 && scrollHeight >= previous.scrollHeight
  const dt = continuing ? Math.min(32, elapsed) : 1000 / 60
  const speed = continuing ? previous.velocity : 0
  const rate = 0.038
  const slope = rate * gap - speed
  const decay = Math.exp(-rate * dt)
  // Integer scroll offsets must still advance when the residual becomes small.
  const step = Math.max(1, gap - (gap + slope * dt) * decay)
  if (gap - step <= THINK_TAIL_SETTLE_PX) return { ...settled, write: max }
  return { write: scrollTop + step, lastMs: now, velocity: (speed + rate * slope * dt) * decay, scrollHeight, again: true }
}
