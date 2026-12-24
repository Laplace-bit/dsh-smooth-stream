import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(resolve('components/smooth-stream/src/client/TypewriterAssistantNodeView.module.css'), 'utf8')

describe('collapsed disclosure layout isolation', () => {
  it('retains a grid animation fallback for browsers without discrete transitions', () => {
    const fallback = source.slice(0, source.indexOf('@supports (transition-behavior: allow-discrete)'))
    expect(fallback).toMatch(/\.disclosureContent\[data-collapsed\]\s*\{[^}]*grid-template-rows: 0fr/s)
    expect(fallback).not.toContain('content-visibility: hidden')
  })

  it('skips the closed subtree only after its existing collapse animation', () => {
    const isolated = source.slice(source.indexOf('@supports (transition-behavior: allow-discrete)'))
    expect(isolated).toMatch(/\.disclosureContent\s*\{[^}]*content-visibility: visible/s)
    expect(isolated).toMatch(/\.disclosureContent\[data-collapsed\]\s*\{[^}]*content-visibility: hidden/s)
    expect(isolated).toMatch(/content-visibility var\(--ds-transition-duration, 0\.2s\) allow-discrete/)
    expect(isolated).toContain('grid-template-rows var(--ds-transition-duration, 0.2s)')
  })

  it('preserves immediate auto-close and reduced-motion overrides', () => {
    const isolated = source.slice(source.indexOf('@supports (transition-behavior: allow-discrete)'))
    expect(isolated).toMatch(/\.disclosureContent\[data-no-transition\]\s*\{\s*transition: none/s)
    expect(isolated).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.disclosureContent\[data-collapsed\]\s*\{\s*transition: none/s)
  })
})
