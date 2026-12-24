import { expect, it } from 'vitest'
import { THINK_TAIL_SETTLE_PX, thinkTailFrame } from '../components/smooth-stream/src/client/thinkTailGlide.ts'

/** One wrapped line of the reasoning body. */
const LINE_PX = 20
/** The capped reasoning box's visible height. */
const VIEWPORT_PX = 300
const PREVIOUS = { lastMs: 0, velocity: 0, scrollHeight: 0 }

function view(scrollTop: number, scrollHeight: number, reduced = false) {
  return { scrollTop, scrollHeight, clientHeight: VIEWPORT_PX, reduced }
}

it('does not write when the tail is already pinned', () => {
  const out = thinkTailFrame(PREVIOUS, view(100, VIEWPORT_PX + 100), 1000)
  expect(out).toMatchObject({ write: null, lastMs: 1000, again: false })
})

it('advances through intermediate positions after a burst', () => {
  const out = thinkTailFrame(PREVIOUS, view(0, 4000), 1000)
  expect(out.write).toBeGreaterThan(0)
  expect(out.write).toBeLessThan(4000 - VIEWPORT_PX)
  expect(out.again).toBe(true)
})

it('keeps a sub-pixel remainder pinned', () => {
  const out = thinkTailFrame(PREVIOUS, view(100, VIEWPORT_PX + 100 + THINK_TAIL_SETTLE_PX / 2), 1000)
  expect(out.write).toBeNull()
})

it('follows successive wraps without reversing and settles after the last wrap', () => {
  let scrollHeight = VIEWPORT_PX
  let scrollTop = 0
  let previous = PREVIOUS
  for (let frame = 0; frame < 120; frame += 1) {
    if (frame > 0 && frame < 90 && frame % 5 === 0) scrollHeight += LINE_PX
    const out = thinkTailFrame(previous, view(scrollTop, scrollHeight), 1000 + frame * 16)
    if (out.write !== null) {
      expect(out.write).toBeGreaterThan(scrollTop)
      expect(out.write).toBeLessThanOrEqual(scrollHeight - VIEWPORT_PX)
      scrollTop = Math.round(out.write)
    }
    previous = out
  }
  expect(scrollTop).toBe(scrollHeight - VIEWPORT_PX)
})

it('lands under reduced motion as well', () => {
  const out = thinkTailFrame(PREVIOUS, view(0, 4000, true), 1000)
  expect(out.write).toBe(4000 - VIEWPORT_PX)
})

it('has a sub-pixel settle threshold', () => {
  expect(THINK_TAIL_SETTLE_PX).toBeLessThan(1)
})
