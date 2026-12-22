import { expect, it } from 'vitest'
import { REVEAL_TAIL_WINDOW_CHARS, revealTailBoundary, splitRevealTail } from '../components/smooth-stream/src/client/revealTail.ts'

const paragraph = (count: number, size = 40): string => Array.from(
  { length: count },
  (_, index) => `${String(index).padStart(4, '0')}${'x'.repeat(size)}`,
).join('\n\n')

it('leaves text inside the first window unsplit', () => {
  const text = paragraph(4)
  expect(text.length).toBeLessThan(REVEAL_TAIL_WINDOW_CHARS)
  expect(revealTailBoundary(text)).toBe(0)
  expect(splitRevealTail(text)).toEqual({ prefix: '', tail: text })
})

it('splits on a paragraph break and keeps prefix + tail equal to the input', () => {
  const text = paragraph(200)
  const { prefix, tail } = splitRevealTail(text)
  expect(prefix.length).toBeGreaterThan(0)
  expect(prefix + tail).toBe(text)
  // The seam must be inclusive of its newline so the tail starts a paragraph.
  expect(prefix.endsWith('\n')).toBe(true)
  expect(tail.startsWith('0')).toBe(false)
})

it('keeps the live tail at least one window long', () => {
  const text = paragraph(200)
  const boundary = revealTailBoundary(text)
  expect(text.length - boundary).toBeGreaterThanOrEqual(REVEAL_TAIL_WINDOW_CHARS)
})

it('falls back to a line break when there is no blank line', () => {
  const text = Array.from({ length: 400 }, (_, index) => `line-${index}`).join('\n')
  const boundary = revealTailBoundary(text)
  expect(boundary).toBeGreaterThan(0)
  expect(text.slice(0, boundary).endsWith('\n')).toBe(true)
  expect(text.length - boundary).toBeGreaterThanOrEqual(REVEAL_TAIL_WINDOW_CHARS)
})

it('stays unsplit when no seam exists inside the window', () => {
  const text = 'y'.repeat(REVEAL_TAIL_WINDOW_CHARS * 2)
  expect(revealTailBoundary(text)).toBe(0)
})

it('moves the seam forward as text is revealed, never backward', () => {
  const text = paragraph(400)
  let previous = 0
  for (let revealed = 1000; revealed < text.length; revealed += 1000) {
    const boundary = revealTailBoundary(text.slice(0, revealed))
    expect(boundary).toBeGreaterThanOrEqual(previous)
    previous = boundary
  }
})

it('probes in bounded time regardless of total length', () => {
  // The probe must not scan the whole body: a single-line body far past the
  // window has no seam and must return immediately.
  const huge = 'z'.repeat(2_000_000)
  const started = performance.now()
  expect(revealTailBoundary(huge)).toBe(0)
  // Generous for CI noise; the point is that it is not O(total).
  expect(performance.now() - started).toBeLessThan(50)
})
