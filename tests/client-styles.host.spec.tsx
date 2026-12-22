import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { transform } from 'lightningcss'
import { expect, it } from 'vitest'
import { compileClientStyles } from '../build/client-styles.ts'

const filename = 'TypewriterAssistantNodeView.module.css'
const source = Buffer.from('.disclosureContent { display: grid } .disclosureContent[data-collapsed] { content-visibility: hidden }')

it('keeps already mounted monolithic message classes styled after a component hot reload', () => {
  const result = compileClientStyles('dsh-smooth-output', resolve('components/smooth-stream/src/client', filename), source)
  const legacy = transform({ filename: resolve('src/client', filename), code: source, cssModules: { pattern: '[hash]_[local]' } })
  const oldClass = legacy.exports!.disclosureContent!.name
  expect(result.classMap.disclosureContent).not.toBe(oldClass)
  expect(result.css).toContain(`.${oldClass}[data-collapsed]`)
  expect(result.css).toContain(`.${result.classMap.disclosureContent}[data-collapsed]`)
  expect(result.css.match(/content-visibility:hidden/g)).toHaveLength(2)
})

it('does not give the independent cursor component legacy output styles', () => {
  const result = compileClientStyles('dsh-smooth-cursor', resolve('components/smooth-cursor/src/client', filename), source)
  expect(result.css.match(/content-visibility:hidden/g)).toHaveLength(1)
})

/** The reasoning component's real stylesheet, compiled the way the build does. */
function reasoningCss(): string {
  const path = resolve('components/smooth-stream/src/client', filename)
  const { code } = transform({ filename: path, code: readFileSync(path), cssModules: { pattern: '[hash]_[local]' } })
  return Buffer.from(code).toString()
}

it('keeps the limited reasoning height capped so the full-height attribute still means something', () => {
  const css = reasoningCss()
  // A `none` fallback here makes the `limited` fold height render exactly like
  // `full`: nothing writes `--dsh-thinking-max-height`, so the fallback is the
  // only cap that can ever apply.
  expect(css).toMatch(/\.[\w-]*thinkBody\s*\{[^}]*max-height:\s*var\(--dsh-thinking-max-height,\s*300px\)/)
  expect(css).toMatch(/\[data-unbounded\]\s*\{[^}]*max-height:\s*none/)
})

it('fades the capped reasoning body top edge only while it is scrolled', () => {
  const css = reasoningCss()
  const rule = css.match(/\.[\w-]*thinkBody:not\(\[data-unbounded\]\)\[data-scrolled\]\s*\{([^}]*)\}/)?.[1]
  expect(rule).toBeDefined()
  // Both gates matter: leaking into full height would fade a surface that has no
  // boundary, and fading at rest would wash out the first line the reader sees.
  expect(rule).toContain('var(--dsh-thinking-fade-top, 64px)')
  // A short two-stop linear ramp reads as a hard edge; the eased span is what
  // makes it a dissolve, so guard the intermediate stops as well as the length.
  // Three eased stops per declaration (the last one takes the span variable raw).
  expect(rule!.match(/calc\(/g)?.length).toBeGreaterThanOrEqual(6)
  // The base rule must stay unmasked, or the fade would apply to every state.
  expect(css).not.toMatch(/\.[\w-]*thinkBody\s*\{[^}]*mask-image/)
})
