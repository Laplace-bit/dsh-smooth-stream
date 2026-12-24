import { afterEach, describe, expect, it } from 'vitest'
import {
  installAnchorOverlayPlacement,
  installStatsDialogPlacement,
  placeStatsDialog,
} from '../components/smooth-stream/src/client/anchorOverlayPlacement.ts'

const TAG_ID = 'dsh-smooth-stream/anchor-overlay-placement.css'

// jsdom reports a 1024x768 viewport; pin it so the placement clamps are
// deterministic and the fixture pills sit inside it.
Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true })

function sheet(): HTMLStyleElement | null {
  return document.head.querySelector<HTMLStyleElement>(`style[data-plugin-css="${TAG_ID}"]`)
}

interface Box { left: number, top: number, width: number, height: number }

function box(el: Element, value: Box): void {
  el.getBoundingClientRect = () => ({
    ...value,
    right: value.left + value.width,
    bottom: value.top + value.height,
    x: value.left,
    y: value.top,
    toJSON: () => value,
  }) as DOMRect
}

function scenario(): { panel: HTMLElement, pill: HTMLElement } {
  const pill = document.createElement('span')
  pill.setAttribute('data-composer-stat', 'usage')
  document.body.appendChild(pill)
  box(pill, { left: 300, top: 800, width: 160, height: 22 })

  const panel = document.createElement('div')
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('style', 'position-anchor: --dsh-stat-r2s;')
  panel.innerHTML = '<div>title</div><dl data-session-stats-usage></dl>'
  document.body.appendChild(panel)
  // Natural box measured after the neutral insets are written.
  box(panel, { left: 0, top: 0, width: 300, height: 160 })
  return { panel, pill }
}

afterEach(() => {
  sheet()?.remove()
  document.body.innerHTML = ''
})

describe('statistics dialog placement', () => {
  it('releases the top clamp only for the two statistics dialogs', () => {
    const dispose = installAnchorOverlayPlacement()
    const tag = sheet()
    expect(tag).not.toBeNull()
    expect(tag?.dataset.plugin).toBe('dsh-smooth-output')
    expect(tag?.dataset.pluginCss).toBe('dsh-smooth-stream/anchor-overlay-placement.css')
    expect(tag?.textContent).toContain('[role="dialog"][style*="position-anchor"]:has([data-session-stats-usage])')
    expect(tag?.textContent).toContain('[role="dialog"][style*="position-anchor"]:has([data-session-stats-details])')
    expect(tag?.textContent).toContain('top: auto !important;')
    dispose()
    expect(sheet()).toBeNull()
  })

  it('keeps a sheet it did not create on dispose', () => {
    const foreign = document.createElement('style')
    foreign.dataset.pluginCss = TAG_ID
    document.head.appendChild(foreign)
    const dispose = installAnchorOverlayPlacement()
    expect(sheet()?.textContent).toContain('top: auto !important;')
    dispose()
    expect(sheet()).not.toBeNull()
    foreign.remove()
  })

  it('places the dialog eight pixels above its pill', () => {
    const { panel } = scenario()
    expect(placeStatsDialog(panel)).toBe(8)
    // top = pill.top - 8 - height = 800 - 8 - 160 = 632; the neutral box sits at 0.
    expect(panel.style.getPropertyValue('top')).toBe('632px')
    expect(panel.style.getPropertyPriority('top')).toBe('important')
    expect(panel.style.getPropertyValue('bottom')).toBe('auto')
    expect(panel.style.getPropertyValue('left')).toBe('300px')
  })

  it('places a context-meter dialog anchored outside the input card', () => {
    // The composer stack: a seat holding the card and the dock under it.
    const seat = document.createElement('div')
    seat.setAttribute('data-conversation-content', '')
    const card = document.createElement('div')
    card.setAttribute('data-composer-card', '')
    const dock = document.createElement('div')
    const trigger = document.createElement('button')
    trigger.setAttribute('aria-expanded', 'true')
    dock.appendChild(trigger)
    seat.append(card, dock)
    document.body.appendChild(seat)
    box(trigger, { left: 420, top: 800, width: 60, height: 22 })

    const panel = document.createElement('div')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('style', 'position-anchor: --dsh-context-r2u;')
    panel.innerHTML = '<div>上下文已用 59%</div>'
    document.body.appendChild(panel)
    box(panel, { left: 0, top: 0, width: 264, height: 120 })

    expect(placeStatsDialog(panel)).toBe(8)
    expect(panel.style.getPropertyValue('top')).toBe('672px')
    expect(panel.style.getPropertyPriority('top')).toBe('important')
  })

  it('leaves menus and other dialogs untouched', () => {
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    menu.innerHTML = '<dl data-session-stats-usage></dl>'
    document.body.appendChild(menu)
    box(menu, { left: 0, top: 0, width: 200, height: 100 })
    expect(placeStatsDialog(menu)).toBeNull()
    expect(menu.getAttribute('style')).toBeNull()
  })

  it('flips below the pill when there is no room above it', () => {
    const { panel, pill } = scenario()
    box(pill, { left: 300, top: 40, width: 160, height: 22 })
    box(panel, { left: 0, top: 0, width: 300, height: 400 })
    const gap = placeStatsDialog(panel)
    expect(gap).toBeLessThan(0)
    expect(panel.style.getPropertyValue('top')).toBe('70px')
  })

  it('installs the sheet and places a dialog mounted later', async () => {
    const dispose = installStatsDialogPlacement()
    expect(sheet()).not.toBeNull()
    const { panel } = scenario()
    document.body.removeChild(panel)
    await Promise.resolve()
    document.body.appendChild(panel)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(panel.style.getPropertyValue('top')).toBe('632px')
    dispose()
    expect(sheet()).toBeNull()
  })
})
