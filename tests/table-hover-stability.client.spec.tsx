import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TABLE_HOVER_STABILITY_SELECTOR,
  TABLE_HOVER_STABILITY_CSS,
  TABLE_HOVER_STABILITY_STYLE_ID,
  installTableHoverStability,
} from '../components/smooth-stream/src/client/tableHoverStability.ts'

afterEach(() => {
  document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID)?.remove()
  vi.restoreAllMocks()
})

describe('wide Markdown table hover stability', () => {
  it('keeps resting, hovered, and keyboard-focused table padding identical', () => {
    const dispose = installTableHoverStability()
    const style = document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID)

    expect(style?.textContent).toBe(TABLE_HOVER_STABILITY_CSS)
    expect(style?.getAttribute('data-plugin')).toBe('dsh-smooth-output')
    expect(style?.getAttribute('data-plugin-css')).toBe(TABLE_HOVER_STABILITY_STYLE_ID)
    expect(style?.textContent).toContain(`${TABLE_HOVER_STABILITY_SELECTOR}:hover`)
    expect(style?.textContent).toContain(`${TABLE_HOVER_STABILITY_SELECTOR}:focus-visible`)
    expect(style?.textContent).toContain('padding-bottom:0!important')
    expect(style?.textContent).not.toContain('table{')

    dispose()
    expect(document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID)).toBeNull()
  })
})
