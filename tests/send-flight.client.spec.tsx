import { describe, expect, it } from 'vitest'
import { createSendFlight, type FlightBox } from '../components/smooth-bubble/src/client/sendFlightGeometry.ts'

/**
 * A real 1280x900 DSH window, measured while sending a 770-character message:
 * the composer card spans the column plus its 16px gutters, the user bubble is
 * 70% of the column wide and right-aligned, and the bubble lands far above the
 * composer - on the first message of a conversation it lands at the top of the
 * scrollport. That last part is what the demo's short hop never exercises.
 */
const COMPOSER: FlightBox = { left: 420.5, top: 772, right: 1132.5, width: 712, height: 98 }
const LONG_BUBBLE: FlightBox = { left: 639.14, top: 92, right: 1116.5, width: 477.36, height: 570 }
const SHORT_BUBBLE: FlightBox = { left: 1056.5, top: 750, right: 1116.5, width: 60, height: 36 }

function samples(from: FlightBox, target: FlightBox, count = 100) {
  const sampleAt = createSendFlight(from, target, from.width)
  return Array.from({ length: count + 1 }, (_, index) => sampleAt(index / count))
}

function monotoneNonIncreasing(values: number[]): boolean {
  return values.every((value, index) => index === 0 || value <= values[index - 1]! + 1e-9)
}

describe('send flight width', () => {
  it('does not grow back near landing when the right edge travels outward', () => {
    const from = { left: 430, right: 1100, top: 770, width: 670, height: 36 }
    for (const top of [650, 340, 90]) {
      const target = { left: 650, right: 1120, top, width: 470, height: 48 }
      const widths = samples(from, target, 120).map(frame => frame.width)
      expect(monotoneNonIncreasing(widths)).toBe(true)
      expect(Math.min(...widths)).toBe(target.width)
      expect(widths[0]).toBe(from.width)
    }
  })

  it('finishes height and position together instead of leaving a stretch-only tail', () => {
    for (const target of [SHORT_BUBBLE, LONG_BUBBLE]) {
      const flight = createSendFlight(COMPOSER, target, COMPOSER.width)
      for (const at of [0.5, 0.7, 0.9, 0.98]) {
        const sample = flight(at)
        expect(sample.height).not.toBe(target.height)
        expect((sample.height - COMPOSER.height) / (target.height - COMPOSER.height)).toBeCloseTo(sample.progress, 8)
        expect(sample.width).toBeGreaterThan(0)
        expect(sample.height).toBeGreaterThan(0)
        expect(sample.width).toBeLessThanOrEqual(Math.max(COMPOSER.width, target.width) + 1e-6)
        expect(sample.height).toBeLessThanOrEqual(Math.max(COMPOSER.height, target.height) + 1e-6)
      }
      expect(flight(1)).toMatchObject({ x: target.left, y: target.top, width: target.width, height: target.height })
      const near = flight(1 - 1e-5), end = flight(1)
      expect(Math.hypot(end.x - near.x, end.y - near.y)).toBeLessThan(1e-5)
    }
  })

  it('moves the visible top-left corner along the arc instead of the straight chord', () => {
    const from: FlightBox = { left: 440.5, top: 692, right: 1112.5, width: 672, height: 98 }
    const target: FlightBox = { left: 857.94, top: 600, right: 1096.5, width: 238.56, height: 42 }
    const flight = createSendFlight(from, target, from.width)
    const middle = flight(0.5)
    const chordY = target.top + (from.top - target.top) * (1 - middle.progress)
    expect(flight(0).y).toBeCloseTo(from.top, 6)
    expect(flight(1).y).toBeCloseTo(target.top, 6)
    expect(middle.y).toBeGreaterThan(chordY + 8)
    expect(middle.ty).toBeCloseTo(middle.y - target.top, 6)
  })

  it('never squeezes a long message below the bubble it is landing in', () => {
    const landing = LONG_BUBBLE.right - LONG_BUBBLE.left
    const frames = samples(COMPOSER, LONG_BUBBLE)
    const widths = frames.map(frame => frame.width)
    // The capsule starts as the composer's box and has to reach the bubble's
    // width. What it must never do is pass it: the bubble is already painted at
    // that width, so a narrower capsule reads as the user's own message being
    // squeezed into a column it never has.
    expect(widths[0]).toBeCloseTo(COMPOSER.width, 6)
    expect(widths.at(-1)).toBeCloseTo(landing, 6)
    expect(Math.min(...widths)).toBeCloseTo(landing, 6)
    expect(monotoneNonIncreasing(widths)).toBe(true)
    // The horizontal edge is what the width is measured against, so it has to
    // stay short of the edge it lands on. Passing it is exactly what used to
    // collapse the capsule to 281px - 196px below the bubble - halfway in.
    const lefts = frames.map(frame => frame.x)
    expect(Math.max(...lefts)).toBeLessThanOrEqual(LONG_BUBBLE.left + 1e-6)
    expect(lefts.at(-1)).toBeCloseTo(LONG_BUBBLE.left, 6)
  })

  it('lands the right edge on the bubble at every sampled frame', () => {
    const frames = samples(COMPOSER, LONG_BUBBLE)
    const dx = COMPOSER.right - LONG_BUBBLE.right
    for (const frame of frames) {
      expect(frame.x + frame.width)
        .toBeCloseTo(LONG_BUBBLE.right + dx * (1 - frame.progress), 6)
    }
  })

  it('still funnels a short message into its own bubble', () => {
    const frames = samples(COMPOSER, SHORT_BUBBLE)
    const widths = frames.map(frame => frame.width)
    const landing = SHORT_BUBBLE.right - SHORT_BUBBLE.left
    expect(widths[0]).toBeCloseTo(COMPOSER.width, 6)
    expect(widths.at(-1)).toBeCloseTo(landing, 6)
    expect(monotoneNonIncreasing(widths)).toBe(true)
    // The mouth has to actually funnel: for a short bubble that narrowing is the
    // point of the animation, and it is the shape the long-text fix must leave
    // alone.
    expect(widths[30]).toBeLessThan(COMPOSER.width * 0.7)
    expect(widths[50]).toBeGreaterThan(landing)
    expect(widths[50]).toBeLessThan(COMPOSER.width * 0.5)
  })

  it('lets a retarget grow into a durable bubble wider than the capsule', () => {
    // The echo row and the durable row need not be the same width. When the
    // durable bubble is wider than the capsule in the air, the resumed flight
    // must still reach it instead of staying capped at the width the capsule
    // happened to carry when the swap happened.
    const inFlight: FlightBox = { left: 700, top: 300, right: 1020, width: 320, height: 400 }
    const landing = LONG_BUBBLE.right - LONG_BUBBLE.left
    const sampleAt = createSendFlight(inFlight, LONG_BUBBLE, inFlight.width)
    const widths = Array.from({ length: 101 }, (_, index) => sampleAt(index / 100).width)
    expect(widths[0]).toBeCloseTo(inFlight.width, 6)
    expect(Math.max(...widths)).toBeCloseTo(landing, 6)
    expect(widths.at(-1)).toBeCloseTo(landing, 6)
    // Growing towards the bubble is monotone: no overshoot past it, no wobble.
    expect(widths.every((value, index) => index === 0 || value >= widths[index - 1]! - 1e-9))
      .toBe(true)
  })

  it('never paints outside the two boxes it travels between', () => {
    const narrowStart: FlightBox = { left: 700, top: 400, right: 1020, width: 320, height: 200 }
    const landing = LONG_BUBBLE.right - LONG_BUBBLE.left
    const widths = samples(narrowStart, LONG_BUBBLE, 40).map(frame => frame.width)
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(320 - 1e-9)
    expect(Math.max(...widths)).toBeLessThanOrEqual(landing + 1e-9)
    expect(widths.at(-1)).toBeCloseTo(landing, 6)
  })

  it('keeps the demo curve for the demo scene', () => {
    // The scene the demo draws: a short hop, composer directly above the bubble.
    const from: FlightBox = { left: 70, top: 300, right: 806, width: 736, height: 60 }
    const target: FlightBox = { left: 710, top: 120, right: 770, width: 60, height: 36 }
    const widths = Array.from({ length: 65 }, (_, index) =>
      createSendFlight(from, target, from.width)(index / 64).width)
    expect(widths[0]).toBeCloseTo(736, 6)
    expect(widths.at(-1)).toBeCloseTo(60, 6)
    expect(monotoneNonIncreasing(widths)).toBe(true)
    // Waypoint braking is gone: the midpoint is past the linear average.
    expect(widths[32]).toBeLessThan((736 + 60) / 2)
  })
})
