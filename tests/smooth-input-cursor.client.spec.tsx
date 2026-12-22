import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSmoothInputCursor } from '../components/smooth-cursor/src/client/smoothInputCursor.ts'
import * as geometry from '../components/smooth-cursor/src/client/smoothCursorGeometry.ts'

let dispose: (() => void) | undefined
let frames: { id: number; callback: FrameRequestCallback }[] = []
let nextFrameId = 0

/** Run the queued rAF callbacks once, the way a browser would for one frame. */
function tick(time = 0): void {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(time)
}

function caret(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.dsh-gcursor')
  expect(element).not.toBeNull()
  return element!
}

/** The carried offset, read back out of the composited transform. */
function carriedY(element: HTMLElement): number {
  const match = /translate3d\(\s*[-\d.]+px,\s*([-\d.]+)px/.exec(element.style.transform)
  return match === null ? 0 : Number.parseFloat(match[1]!)
}

function composer(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
}

/** Place the textarea at a fixed box; jsdom has no layout of its own. */
function place(top: number, left = 100): void {
  composer().getBoundingClientRect = () => ({
    top, left, right: left + 400, bottom: top + 28,
    width: 400, height: 28, x: left, y: top, toJSON: () => ({}),
  }) as DOMRect
  document.body.getBoundingClientRect = () => ({
    top: 0, left: 0, right: 800, bottom: 600,
    width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}),
  }) as DOMRect
}

beforeEach(() => {
  // jsdom ships no canvas backend and logs a "Not implemented" error on every
  // getContext call. The metrics module falls back to font-size ratios, so stub
  // the call out rather than let the noise bury a real failure.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++nextFrameId
    frames.push({ id, callback })
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
    frames = frames.filter(frame => frame.id !== handle)
  })
  document.body.innerHTML = '<div data-composer-card><textarea data-composer-input></textarea></div>'
  // jsdom resolves no font metrics of its own, and the caret's height comes from
  // them; without real numbers every measured position is NaN and stays hidden.
  const input = document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
  input.style.cssText = 'font-size:14px;line-height:20px;font-family:sans-serif;padding:0'
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  frames = []
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function rect(left: number, top = 300, width = 400): DOMRect {
  return { left, top, x: left, y: top, width, height: 28, right: left + width, bottom: top + 28, toJSON: () => ({}) } as DOMRect
}

/** Drive the measured caret through the same pipeline, one animation frame at a time. */
function followCaret() {
  place(300)
  let x = 100
  const measure = vi.spyOn(geometry, 'measurePosition').mockImplementation((_field, box) => ({
    x, y: box?.top ?? 300, width: 2, height: 20,
  }))
  dispose = installSmoothInputCursor()
  composer().focus()
  tick(0)
  tick(16)
  return {
    measure,
    move(next: number, kind: 'input' | 'selectionchange' | 'click' = 'selectionchange') {
      x = next
      composer().dispatchEvent(new Event(kind, { bubbles: true }))
    },
  }
}

function left(): number {
  return Number.parseFloat(caret().style.translate)
}

function top(): number {
  return Number.parseFloat(caret().style.translate.split(' ')[1]!)
}

describe('independent cursor options', () => {
  it('owns and disposes only the cursor stylesheet', () => {
    const unrelated = document.createElement('style')
    unrelated.dataset.plugin = 'dsh-smooth-output'
    document.head.appendChild(unrelated)
    const existing = document.createElement('style')
    existing.id = 'dsh-input-smooth'
    existing.dataset.plugin = 'dsh-smooth-stream'
    document.head.appendChild(existing)
    dispose = installSmoothInputCursor({ durationMs: 120 })
    expect(existing.dataset.plugin).toBe('dsh-smooth-cursor')
    expect(existing.dataset.pluginCss).toBe('dsh-input-smooth')
    expect(existing.textContent).toContain('translate 120ms')
    dispose()
    dispose = undefined
    expect(document.getElementById('dsh-input-smooth')).toBeNull()
    expect(unrelated.isConnected).toBe(true)
    unrelated.remove()
  })

  it('can disable blinking without disabling the caret', () => {
    vi.useFakeTimers()
    place(300)
    vi.spyOn(geometry, 'measurePosition').mockReturnValue({ x: 100, y: 300, width: 2, height: 20 })
    dispose = installSmoothInputCursor({ durationMs: 0, blink: false })
    composer().focus()
    tick(0)
    tick(16)
    vi.advanceTimersByTime(3000)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    expect(caret().classList.contains('dsh-smooth-blink')).toBe(false)
    expect(document.getElementById('dsh-input-smooth')?.textContent).toContain('translate 0ms')
  })
})

describe('CSS caret target transitions', () => {
  // jsdom does not render CSS transitions: these assertions cover target writes
  // and the browser animation contract, not the visual interpolation itself.
  it.each([8, 16, 33, 120])('writes navigation targets immediately at a %ims rAF interval with an 80ms CSS contract', interval => {
    const { move } = followCaret()
    move(120)
    tick(16 + interval)
    expect(left()).toBe(120)
    expect(caret().style.transitionProperty).toBe('')
    const css = document.getElementById('dsh-input-smooth')!.textContent!
    const rule = css.match(/\.dsh-gcursor\s*\{([^}]+)\}/)![1]!
    expect(rule).toMatch(/transition:\s*translate 80ms(?:;|$)/)
  })

  it('redirects continuous same-line input to each latest target without JS interpolation', () => {
    const { move } = followCaret()
    for (const [time, x] of [[24, 120], [32, 150], [40, 135]] as const) {
      move(x, 'input')
      tick(time)
      expect(left()).toBe(x)
      expect(caret().style.transitionProperty).toBe('')
    }
  })

  it('does not rewrite a repeated target or reset its active transition', () => {
    const { move } = followCaret()
    move(120, 'input')
    tick(24)
    const leftWrite = vi.spyOn(caret().style, 'left', 'set')
    const topWrite = vi.spyOn(caret().style, 'top', 'set')
    const translateWrite = vi.spyOn(caret().style, 'translate', 'set')
    const transitionWrite = vi.spyOn(caret().style, 'transitionProperty', 'set')
    move(120, 'input')
    tick(32)
    move(120)
    tick(40)
    expect(leftWrite).not.toHaveBeenCalled()
    expect(topWrite).not.toHaveBeenCalled()
    expect(translateWrite).not.toHaveBeenCalled()
    expect(transitionWrite).not.toHaveBeenCalled()
    expect(caret().style.transitionProperty).toBe('')
  })

  it('writes geometry targets and restores upstream all-properties transitions', () => {
    const { measure, move } = followCaret()
    measure.mockReturnValue({ x: 120, y: 300, width: 3, height: 24 })
    move(120, 'input')
    tick(24)
    expect(left()).toBe(120)
    expect(caret().style.width).toBe('3px')
    expect(caret().style.height).toBe('24px')
    expect(caret().style.transitionProperty).toBe('')
  })

  it('stops scheduling frames once the field is quiet', () => {
    const { move } = followCaret()
    move(120)
    tick(24)
    tick(600)
    expect(left()).toBe(120)
    expect(frames).toHaveLength(0)
  })

  it('places the caret instantly on first appearance and after a field switch', () => {
    place(300)
    let x = 100
    const measure = vi.spyOn(geometry, 'measurePosition').mockImplementation(() => ({ x, y: 300, width: 2, height: 20 }))
    dispose = installSmoothInputCursor()
    composer().focus()
    tick(0)
    expect(left()).toBe(100)
    expect(caret().style.transitionProperty).toBe('none')

    const second = document.createElement('textarea')
    second.getBoundingClientRect = () => rect(500)
    document.body.appendChild(second)
    x = 500
    second.focus()
    tick(16)
    // Switching fields is a jump, not a flight across the page.
    expect(left()).toBe(500)
    expect(caret().style.transitionProperty).toBe('none')
    expect(measure).toHaveBeenCalled()
  })

  it('snaps instead of interpolating under prefers-reduced-motion', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    const { move } = followCaret()
    move(120)
    tick(16)
    expect(left()).toBe(120)
    expect(caret().style.transitionProperty).toBe('none')
  })

  it('responds dynamically to reduced-motion changes and resumes transitions when disabled', () => {
    const query = new EventTarget()
    Object.assign(query, { matches: false })
    vi.stubGlobal('matchMedia', vi.fn(() => query))
    const { move } = followCaret()
    move(120, 'input')
    tick(24)
    expect(caret().style.transitionProperty).toBe('')
    Object.assign(query, { matches: true })
    query.dispatchEvent(Object.assign(new Event('change'), { matches: true }))
    tick(32)
    expect(left()).toBe(120)
    expect(caret().style.transitionProperty).toBe('none')
    move(140, 'input')
    tick(40)
    expect(left()).toBe(140)
    expect(caret().style.transitionProperty).toBe('none')
    Object.assign(query, { matches: false })
    query.dispatchEvent(Object.assign(new Event('change'), { matches: false }))
    tick(48)
    move(160, 'input')
    tick(56)
    expect(left()).toBe(160)
    expect(caret().style.transitionProperty).toBe('')
  })

  it.each([10, 20, 80])('retains upstream smooth animation across an input line change of %ipx', delta => {
    const { measure, move } = followCaret()
    measure.mockReturnValue({ x: 100, y: 300 + delta, width: 2, height: 24 })
    move(100, 'input')
    tick(24)
    expect(top()).toBe(300 + delta)
    // VS Code's `on` mode has no line-height threshold or typing-speed policy.
    expect(caret().style.transitionProperty).toBe('')
  })

  it('keeps small vertical input movement animated without a distance policy', () => {
    const { measure, move } = followCaret()
    measure.mockReturnValue({ x: 120, y: 309, width: 2, height: 24 })
    move(120, 'input')
    tick(24)
    expect(left()).toBe(120)
    expect(top()).toBe(309)
    expect(caret().style.transitionProperty).toBe('')
  })

  it('snaps an internal editor scroll event even when native scroll snapshots are unchanged', () => {
    const { measure } = followCaret()
    measure.mockReturnValue({ x: 120, y: 280, width: 2, height: 20 })
    composer().dispatchEvent(new Event('scroll'))
    tick(24)
    expect(left()).toBe(120)
    expect(top()).toBe(280)
    expect(caret().style.transitionProperty).toBe('none')
  })

  it.each(['scrollTop', 'scrollLeft'] as const)('snaps when the native %s snapshot changes without a scroll event', axis => {
    const { measure } = followCaret()
    composer()[axis] = 20
    measure.mockReturnValue({ x: 110, y: 280, width: 2, height: 20 })
    tick(24)
    expect(left()).toBe(110)
    expect(top()).toBe(280)
    expect(caret().style.transitionProperty).toBe('none')
  })

  it.each(['scroll', 'resize'])('snaps measured geometry after an ancestor %s signal', kind => {
    const { measure } = followCaret()
    measure.mockReturnValue({ x: 130, y: 320, width: 2, height: 20 })
    if (kind === 'scroll') composer().parentElement!.dispatchEvent(new Event('scroll'))
    else window.dispatchEvent(new Event('resize'))
    tick(24)
    expect(left()).toBe(130)
    expect(top()).toBe(320)
    expect(caret().style.transitionProperty).toBe('none')
  })

  it('does not turn initial or delayed ResizeObserver notifications into spurious input jumps', () => {
    let notify = (): void => { throw new Error('ResizeObserver was not installed') }
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { notify = () => callback() }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
    const { move } = followCaret()
    // observe() can report the initial box after rAF has already measured it.
    notify()
    move(120, 'input')
    tick(24)
    expect(left()).toBe(120)
    expect(caret().style.transitionProperty).toBe('')

    // An actual size change must snap, even without a window resize event.
    composer().getBoundingClientRect = () => rect(100, 300, 420)
    notify()
    move(140, 'input')
    tick(32)
    expect(left()).toBe(140)
    expect(caret().style.transitionProperty).toBe('none')

    // A late notification for that already-measured size must not suppress the
    // next ordinary keystroke's transition.
    notify()
    move(160, 'input')
    tick(40)
    expect(left()).toBe(160)
    expect(caret().style.transitionProperty).toBe('')
  })

  it('shares one frame and one field rect between event measurement and following', () => {
    const { measure } = followCaret()
    const read = vi.spyOn(composer(), 'getBoundingClientRect')
    composer().dispatchEvent(new Event('input', { bubbles: true }))
    composer().dispatchEvent(new Event('keyup', { bubbles: true }))
    document.dispatchEvent(new Event('selectionchange'))
    expect(frames).toHaveLength(1)
    read.mockClear()
    measure.mockClear()
    tick(16)
    expect(read).toHaveBeenCalledOnce()
    expect(measure).toHaveBeenCalledOnce()
    expect(measure.mock.calls[0]?.[1]).toBe(read.mock.results[0]?.value)
  })

  it('detects same-length native programmatic values while following', () => {
    const { measure } = followCaret()
    composer().value = 'aa'
    tick(16)
    measure.mockClear()
    composer().value = 'bb'
    tick(24)
    expect(measure).toHaveBeenCalledOnce()
  })

  it('detects CE node identity, equal-offset replacement and text mutations without per-frame text traversal', () => {
    document.body.innerHTML = '<div data-composer-input contenteditable="true" tabindex="0"><span>aa</span><span>bb</span></div>'
    const field = document.querySelector<HTMLElement>('[data-composer-input]')!
    field.getBoundingClientRect = () => rect(100)
    const measure = vi.spyOn(geometry, 'measurePosition').mockReturnValue({ x: 100, y: 300, width: 2, height: 20 })
    const textRead = vi.spyOn(field, 'textContent', 'get')
    const selection = window.getSelection()!
    selection.collapse(field.firstChild!.firstChild, 1)
    dispose = installSmoothInputCursor()
    field.focus()
    tick(0)
    measure.mockClear()
    for (const time of [8, 16, 24]) tick(time)
    expect(textRead).not.toHaveBeenCalled()
    expect(measure).not.toHaveBeenCalled()
    selection.collapse(field.lastChild!.firstChild, 1)
    tick(32)
    expect(measure).toHaveBeenCalledOnce()
    measure.mockClear()
    field.lastChild!.replaceChild(document.createTextNode('cc'), field.lastChild!.firstChild!)
    selection.collapse(field.lastChild!.firstChild, 1)
    tick(40)
    expect(measure).toHaveBeenCalledOnce()
    measure.mockClear()
    ;(field.lastChild!.firstChild as Text).data = 'dd'
    tick(48)
    expect(measure).toHaveBeenCalledOnce()
    expect(textRead).not.toHaveBeenCalled()
  })
})

describe('progressive anchor positioning', () => {
  function enableAnchors(): void {
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) })
  }

  it('avoids layout reads while an unchanged anchored caret follows, and still handles native scrolling', () => {
    enableAnchors()
    const { measure } = followCaret()
    const field = composer()
    const readTop = vi.spyOn(field, 'scrollTop', 'get')
    const readLeft = vi.spyOn(field, 'scrollLeft', 'get')
    const readBox = vi.spyOn(field, 'getBoundingClientRect')
    measure.mockClear()
    for (let frame = 1; frame <= 30; frame++) tick(frame * 8)
    expect(readTop).not.toHaveBeenCalled()
    expect(readLeft).not.toHaveBeenCalled()
    expect(readBox).not.toHaveBeenCalled()
    expect(measure).not.toHaveBeenCalled()
    field.scrollTop = 10
    field.dispatchEvent(new Event('scroll'))
    tick(248)
    expect(measure).toHaveBeenCalledOnce()
    expect(caret().style.transitionProperty).toBe('none')
  })

  it('preserves anchor names and priority through composition, restores on blur and disposal', () => {
    enableAnchors()
    composer().style.setProperty('anchor-name', '--existing, --other', 'important')
    followCaret()
    const field = composer()
    const applied = field.style.getPropertyValue('anchor-name')
    expect(applied).toMatch(/^--existing, --other, --dsh-caret-/)
    expect(field.style.getPropertyPriority('anchor-name')).toBe('important')
    expect(caret().parentElement?.className).toBe('dsh-gcursor-carrier')
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(field.style.getPropertyValue('anchor-name')).toBe(applied)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    tick(24)
    expect(field.style.getPropertyValue('anchor-name')).toBe(applied)
    field.blur()
    expect(field.style.getPropertyValue('anchor-name')).toBe('--existing, --other')
    field.focus()
    tick(32)
    dispose!()
    dispose = undefined
    expect(field.style.getPropertyValue('anchor-name')).toBe('--existing, --other')
    expect(document.querySelector('.dsh-gcursor-carrier')).toBeNull()
  })

  it('releases anchors on field changes and idle native opt-out, then rebinds', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    enableAnchors()
    followCaret()
    const first = composer()
    const second = document.createElement('textarea')
    second.getBoundingClientRect = () => rect(100)
    document.body.appendChild(second)
    second.focus()
    tick(16)
    expect(first.style.getPropertyValue('anchor-name')).toBe('')
    expect(second.style.getPropertyValue('anchor-name')).toMatch(/^--dsh-caret-/)
    tick(517)
    second.setAttribute('data-native-caret', '')
    vi.advanceTimersByTime(300)
    expect(second.style.getPropertyValue('anchor-name')).toBe('')
    second.removeAttribute('data-native-caret')
    vi.advanceTimersByTime(300)
    tick(600)
    expect(second.style.getPropertyValue('anchor-name')).toMatch(/^--dsh-caret-/)
  })

  it('does not overwrite later external anchor edits', () => {
    enableAnchors()
    followCaret()
    composer().style.setProperty('anchor-name', '--external', 'important')
    composer().blur()
    expect(composer().style.getPropertyValue('anchor-name')).toBe('--external')
    expect(composer().style.getPropertyPriority('anchor-name')).toBe('important')
  })

  it('writes relative targets without double carrying browser-tracked motion', () => {
    enableAnchors()
    const { move, measure } = followCaret()
    expect(left()).toBe(0)
    expect(top()).toBe(0)
    place(345, 230)
    const fieldRead = vi.spyOn(composer(), 'getBoundingClientRect')
    tick(16)
    expect(fieldRead).not.toHaveBeenCalled()
    expect(caret().style.transform).toBe('')
    measure.mockReturnValue({ x: 250, y: 345, width: 2, height: 20 })
    move(250)
    tick(16)
    expect(left()).toBe(20)
    expect(caret().style.transitionProperty).toBe('')
    expect(top()).toBe(0)

    // Browser anchors carry the whole field. A same-local-target measurement
    // must not rewrite the target or interrupt an in-progress CSS transition.
    const leftWrite = vi.spyOn(caret().style, 'left', 'set')
    const topWrite = vi.spyOn(caret().style, 'top', 'set')
    const transitionWrite = vi.spyOn(caret().style, 'transitionProperty', 'set')
    place(365, 260)
    measure.mockReturnValue({ x: 280, y: 365, width: 2, height: 20 })
    move(280, 'input')
    tick(24)
    expect(leftWrite).not.toHaveBeenCalled()
    expect(topWrite).not.toHaveBeenCalled()
    expect(transitionWrite).not.toHaveBeenCalled()
    expect(left()).toBe(20)
    expect(top()).toBe(0)
    expect(caret().style.transitionProperty).toBe('')
    expect(caret().style.transform).toBe('')
  })
})

describe('smooth input cursor', () => {
  it('activates an already-focused field and handles idle native opt-out and reenable', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    place(300)
    composer().focus()
    dispose = installSmoothInputCursor()
    tick(0)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    tick(501)
    composer().setAttribute('data-native-caret', '')
    vi.advanceTimersByTime(300)
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    expect(frames).toHaveLength(0)
    composer().removeAttribute('data-native-caret')
    vi.advanceTimersByTime(300)
    tick(600)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
  })

  it('restores hidden same-target geometry after selection and scroll recovery', () => {
    const { measure } = followCaret()
    measure.mockReturnValueOnce(null)
    document.dispatchEvent(new Event('selectionchange'))
    tick(16)
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    document.dispatchEvent(new Event('scroll'))
    tick(24)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
  })

  it('skips unrelated scrolling but remeasures ancestor and nested editor scrolling', () => {
    const { measure } = followCaret()
    tick(501)
    measure.mockClear()
    const unrelated = document.createElement('div')
    document.body.appendChild(unrelated)
    unrelated.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(0)
    expect(measure).not.toHaveBeenCalled()
    composer().parentElement!.dispatchEvent(new Event('scroll'))
    tick(510)
    expect(measure).toHaveBeenCalledOnce()
  })
  it.each(['textarea', 'contenteditable'] as const)('smoothly follows %s IME n → ni → 你 and commit without changing native text or selection', kind => {
    place(300)
    if (kind === 'contenteditable') {
      document.body.innerHTML = '<div data-composer-input contenteditable="true" tabindex="0">x</div>'
    }
    const field = document.querySelector<HTMLElement>('[data-composer-input]')!
    field.getBoundingClientRect = () => rect(100)
    let x = 100
    const measure = vi.spyOn(geometry, 'measurePosition').mockImplementation(() => ({ x, y: 300, width: 2, height: 20 }))
    dispose = installSmoothInputCursor()
    field.focus()
    tick(0)
    tick(16)
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(true)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    for (const [index, text] of ['n', 'ni', '你'].entries()) {
      if (kind === 'textarea') {
        const input = field as HTMLTextAreaElement
        input.value = text
        input.setSelectionRange(text.length, text.length)
      } else {
        field.textContent = text
        window.getSelection()!.collapse(field.firstChild, text.length)
      }
      x = 120 + index * 20
      measure.mockClear()
      field.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: text }))
      field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: text }))
      tick(24 + index * 8)
      expect(measure).toHaveBeenCalled()
      expect(left()).toBe(x)
      expect(caret().style.transitionProperty).toBe('')
      expect(caret().classList.contains('dsh-hidden')).toBe(false)
      expect(caret().classList.contains('dsh-jump')).toBe(false)
      if (kind === 'textarea') {
        expect((field as HTMLTextAreaElement).value).toBe(text)
        expect((field as HTMLTextAreaElement).selectionStart).toBe(text.length)
        expect((field as HTMLTextAreaElement).selectionEnd).toBe(text.length)
      } else {
        expect(field.textContent).toBe(text)
        expect(window.getSelection()!.anchorNode).toBe(field.firstChild)
        expect(window.getSelection()!.anchorOffset).toBe(text.length)
        expect(window.getSelection()!.isCollapsed).toBe(true)
      }
    }
    x = 190
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你' }))
    tick(56)
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    expect(left()).toBe(190)
    expect(caret().style.transitionProperty).toBe('')
    expect(caret().classList.contains('dsh-jump')).toBe(false)
    expect(kind === 'textarea' ? (field as HTMLTextAreaElement).value : field.textContent).toBe('你')
    expect(kind === 'textarea' ? (field as HTMLTextAreaElement).selectionStart : window.getSelection()!.anchorOffset).toBe(1)
  })

  it('remeasures empty compositionupdate events and never blinks idle during composition', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { measure } = followCaret()
    composer().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    tick(24)
    vi.advanceTimersByTime(1000)
    tick(1100)
    expect(caret().classList.contains('dsh-smooth-blink')).toBe(false)
    measure.mockReturnValue({ x: 170, y: 300, width: 2, height: 20 }).mockClear()
    composer().dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '' }))
    tick(1116)
    expect(measure).toHaveBeenCalled()
    expect(left()).toBe(170)
    expect(caret().style.transitionProperty).toBe('')
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
  })

  it.each([null, { x: Number.NaN, y: 300, width: 2, height: 20 }])('uses native fallback only for invalid IME geometry %j and snaps recovery', invalid => {
    const { measure } = followCaret()
    const field = composer()
    field.value = 'ni'
    field.setSelectionRange(2, 2)
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    measure.mockReturnValue(invalid)
    field.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ni' }))
    tick(24)
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    expect(field.hasAttribute('data-dsh-smooth-native-caret')).toBe(true)
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(true)
    const css = document.getElementById('dsh-input-smooth')!.textContent!
    expect(css).toMatch(/\[data-dsh-smooth-native-caret\][^{]*\{[^}]*caret-color:\s*auto/)
    expect(css).not.toMatch(/\[data-dsh-smooth-composing\][^{]*\{[^}]*caret-color:\s*auto/)
    measure.mockReturnValue({ x: 210, y: 300, width: 2, height: 20 })
    field.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '' }))
    tick(32)
    expect(field.hasAttribute('data-dsh-smooth-native-caret')).toBe(false)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    expect(left()).toBe(210)
    expect(caret().style.transitionProperty).toBe('none')
    measure.mockReturnValue({ x: 230, y: 300, width: 2, height: 20 })
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你' }))
    tick(40)
    expect(caret().style.transitionProperty).toBe('')
    expect(field.value).toBe('ni')
    expect(field.selectionStart).toBe(2)
    expect(field.selectionEnd).toBe(2)
  })

  it.each(['blur', 'dispose', 'readonly', 'opt-out', 'field switch'] as const)('cleans composition and native fallback state on %s', action => {
    const { measure } = followCaret()
    const field = composer()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    measure.mockReturnValue(null)
    field.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true }))
    tick(24)
    expect(field.hasAttribute('data-dsh-smooth-native-caret')).toBe(true)
    if (action === 'blur') field.blur()
    else if (action === 'dispose') { dispose!(); dispose = undefined }
    else if (action === 'field switch') {
      const second = document.createElement('textarea')
      second.getBoundingClientRect = () => rect(400)
      document.body.appendChild(second)
      second.focus()
    } else {
      if (action === 'readonly') field.readOnly = true
      else field.setAttribute('data-native-caret', '')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    tick(32)
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    expect(field.hasAttribute('data-dsh-smooth-native-caret')).toBe(false)
  })

  it.each(['readonly', 'disabled', 'native opt-out'] as const)('clears compositionend while %s is temporarily enabled before the next frame', mode => {
    followCaret()
    const field = composer()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    if (mode === 'readonly') field.readOnly = true
    else if (mode === 'disabled') field.disabled = true
    else field.setAttribute('data-native-caret', '')
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你' }))
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    if (mode === 'readonly') field.readOnly = false
    else if (mode === 'disabled') field.disabled = false
    else field.removeAttribute('data-native-caret')
    field.dispatchEvent(new Event('input', { bubbles: true }))
    tick(32)
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    expect(field.hasAttribute('data-dsh-smooth-native-caret')).toBe(false)
  })

  it('cleans composition for an inherited disabled fieldset and reactivates after enabling', () => {
    followCaret()
    const field = composer()
    const fieldset = document.createElement('fieldset')
    field.parentElement!.appendChild(fieldset)
    fieldset.appendChild(field)
    field.focus()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    fieldset.disabled = true
    expect(field.disabled).toBe(false)
    expect(field.matches(':disabled')).toBe(true)
    tick(32)
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    fieldset.disabled = false
    field.dispatchEvent(new Event('input', { bubbles: true }))
    tick(48)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
  })

  it('keeps reduced-motion IME updates and commit snapped without modifying native selection', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    const { measure } = followCaret()
    const field = composer()
    field.value = '你'
    field.setSelectionRange(1, 1)
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    for (const [index, kind] of ['compositionupdate', 'compositionend'].entries()) {
      measure.mockReturnValue({ x: 150 + index * 20, y: 300, width: 2, height: 20 })
      field.dispatchEvent(new CompositionEvent(kind, { bubbles: true, data: '你' }))
      tick(24 + index * 8)
      expect(left()).toBe(150 + index * 20)
      expect(caret().style.transitionProperty).toBe('none')
      expect(caret().classList.contains('dsh-hidden')).toBe(false)
      expect(field.value).toBe('你')
      expect(field.selectionStart).toBe(1)
      expect(field.selectionEnd).toBe(1)
    }
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
  })

  it('cleans up composition state on blur and disposal even before measurement', () => {
    place(300)
    dispose = installSmoothInputCursor()
    const field = composer()
    field.focus()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    field.blur()
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    field.focus()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    dispose()
    dispose = undefined
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
  })

  it('writes a clicked caret target immediately and lets CSS animate the position', () => {
    const { move } = followCaret()
    move(200, 'click')
    tick(24)
    expect(left()).toBe(200)
    expect(caret().style.transitionProperty).toBe('')
  })

  it('follows a composer that moves without any event', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    // The composer is dropped to the bottom of a new conversation by a transform
    // on its card. That fires no input, key, selection or scroll event, so a
    // caret that only measures itself on events used to stay where the composer
    // used to be and end up stranded in mid-air.
    place(620)
    tick(16)
    expect(caret().style.transform).toBe('translate3d(0px, 320px, 0)')
    place(640)
    tick(32)
    expect(caret().style.transform).toBe('translate3d(0px, 340px, 0)')
    expect(caret().classList.contains('dsh-tracking')).toBe(true)
  })

  it('does not apply the upstream all-property transition to fallback container carrying', () => {
    const { move } = followCaret()
    move(120, 'input')
    tick(24)
    expect(caret().style.transitionProperty).toBe('')
    place(350)
    tick(40)
    expect(caret().style.transform).toBe('translate3d(0px, 50px, 0)')
    expect(caret().style.transitionProperty).toBe('none')
  })

  it('keeps sub-pixel steps that an eased movement ends on', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    // The last frames of an eased animation each move a fraction of a pixel.
    // Discarding them as noise left the caret a few pixels short of the resting
    // place, so every step has to be accumulated.
    place(300.4)
    tick(16)
    place(300.8)
    tick(32)
    place(301.2)
    tick(48)
    expect(caret().style.transform).toBe('translate3d(0px, 1.2px, 0)')
  })

  it('re-measures instead of carrying when the text changed too', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    // Typing moves the caret inside its box, so a measure has to happen rather
    // than the caret being carried along by the delta.
    composer().value = 'hello'
    place(360)
    tick(16)
    expect(caret().style.transform).toBe('')
  })

  it('stops following once the composer loses focus', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    composer().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    place(620)
    tick(16)
    expect(caret().style.transform).toBe('')
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
  })

  it('stays glued to the composer across a whole eased drop', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    // Where the caret sits inside its composer is fixed while only the composer
    // moves, so that offset is the invariant the whole drop has to preserve.
    const offsetInComposer = top() - 300

    // The real drop is an element.animate() transform on the composer card: it
    // fires no input, key, selection or scroll event, no transitionend, and it
    // changes no size. Every one of the plugin's other signals stays silent, so a
    // caret that only re-measures on events ends up stranded at the pre-drop
    // position — which is the reported "caret stops a third of the way down".
    for (const step of [0, 60, 120, 180, 240, 300, 320, 330]) {
      place(300 + step)
      tick()
      const absolute = top() + carriedY(caret())
      expect(absolute).toBeCloseTo(300 + step + offsetInComposer, 1)
    }
  })

  it('stops reading a stationary composer each frame and resumes after an eventless move', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick(0)
    const offset = top() + carriedY(caret()) - 300
    tick(501)
    expect(frames).toHaveLength(0)

    document.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)
    tick(520)
    expect(frames).toHaveLength(0)

    place(380)
    vi.advanceTimersByTime(300)
    expect(frames.length).toBeGreaterThan(0)
    tick(550)
    expect(top() + carriedY(caret()))
      .toBeCloseTo(380 + offset, 1)
    vi.useRealTimers()
  })

  it('uses upstream smooth blinking while idle and stays solid while moving', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick(0)
    expect(caret().classList.contains('dsh-moving')).toBe(true)
    expect(caret().classList.contains('dsh-smooth-blink')).toBe(false)
    vi.advanceTimersByTime(550)
    expect(caret().classList.contains('dsh-smooth-blink')).toBe(true)
    expect(caret().classList.contains('dsh-moving')).toBe(false)
    composer().dispatchEvent(new Event('input', { bubbles: true }))
    expect(caret().classList.contains('dsh-smooth-blink')).toBe(false)
    expect(caret().classList.contains('dsh-moving')).toBe(true)
    vi.advanceTimersByTime(550)
    expect(caret().classList.contains('dsh-smooth-blink')).toBe(true)
    vi.useRealTimers()
  })
})
