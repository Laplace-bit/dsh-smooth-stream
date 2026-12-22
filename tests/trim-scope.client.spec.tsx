/**
 * `text-box-trim` must never collapse a block that carries replaced content.
 *
 * `text-box-edge: text` measures the FONT, not the picture, so trimming an
 * image-only paragraph shrinks it to a single ~20px line while the Host's
 * `vertical-align: middle` inline-block picture (up to 360px tall) still
 * paints half above and half below that line: the picture covers the heading
 * and list BEFORE it, and the paragraph AFTER it paints across the picture —
 * the "conversation and image embedded together" report.
 *
 * Browser probe of the shipped selector (Chromium 154, MarkdownText image CSS
 * verbatim): image paragraph height 20px, the 342px picture overlapped the
 * heading, the list AND the following paragraph. With the exclusion below the
 * paragraph keeps its 342px and all three overlap probes clear.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  join(process.cwd(), 'components/smooth-stream/src/client/TypewriterAssistantNodeView.module.css'),
  'utf8',
)

describe('text-box-trim scope', () => {
  it('trims text blocks but never a block that holds replaced content', () => {
    const selectors = [...css.matchAll(/([^{}]*)\{[^{}]*text-box-trim:\s*trim-both[^{}]*\}/g)]
      .map(match => (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim())
    expect(selectors.length, 'the trim rule must exist').toBeGreaterThan(0)
    for (const selector of selectors) {
      expect(selector, 'a trimmed block must exclude replaced content').toContain(':not(:has(')
      for (const tag of ['img', 'picture', 'video', 'canvas', 'svg', 'iframe', 'embed', 'object', 'katex']) {
        expect(selector).toContain(tag)
      }
      // The historical `li` hazard stays excluded from the trim list.
      expect(selector).not.toMatch(/:is\([^)]*\bli\b/)
    }
  })
})
