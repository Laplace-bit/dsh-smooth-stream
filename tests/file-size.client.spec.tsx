import { expect, it, vi } from 'vitest'
import { installRunningClock } from '../components/smooth-stream/src/client/runningClock.ts'

it('reserves the same task time column across digit and status changes', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const root = document.createElement('div')
  root.innerHTML = '<div class="test_rowLine"><span class="test_time"></span></div><span class="test_time"></span>'
  document.body.append(root)
  const label = root.querySelector('span')!
  const stop = installRunningClock(() => true)
  try {
    for (const value of ['9秒', '10秒', '1分9秒', '1分10秒', '1分钟前']) {
      label.textContent = value
      const css = getComputedStyle(label)
      expect(css.minInlineSize).toBe('5em')
      expect(css.textAlign).toBe('right')
      expect(css.fontVariantNumeric).toBe('tabular-nums')
    }
    expect(getComputedStyle(root.lastElementChild!).minInlineSize).not.toBe('5em')
  } finally {
    stop()
    root.remove()
    vi.unstubAllGlobals()
  }
  expect(document.querySelector('[data-plugin-css="smooth-task-time-column"]')).toBeNull()
})

it('rolls elapsed seconds independently in parallel subagent rows', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const root = document.createElement('div')
  root.innerHTML = '<div class="test_rowLine"><span class="test_time">1分29秒</span></div>'.repeat(2) + '<div><span class="test_time">1分29秒</span></div>'
  const rect = new DOMRect(0, 0, 12, 16)
  const proto = HTMLElement.prototype
  const original = Object.getOwnPropertyDescriptor(proto, 'animate')
  Object.defineProperty(proto, 'animate', { configurable: true, value: () => ({ cancel() {} }) })
  vi.spyOn(document, 'createRange').mockReturnValue({ setStart() {}, setEnd() {}, getBoundingClientRect: () => rect } as unknown as Range)
  const stop = installRunningClock(() => true)
  try {
    document.body.append(root)
    await Promise.resolve()
    for (const label of root.querySelectorAll('span')) {
      label.getBoundingClientRect = () => new DOMRect(-30, 0, 60, 16)
      label.textContent = '1分30秒'
    }
    await Promise.resolve()
    expect([...root.querySelectorAll('[aria-hidden="true"]')].map(node => node.textContent)).toEqual(['1分29秒1分30秒', '1分29秒1分30秒'])
    const wheel = root.querySelector<HTMLElement>('[aria-hidden="true"]')!
    expect(wheel.style.left).toBe('auto')
    expect(wheel.style.right).not.toBe('')
    expect(wheel.previousElementSibling?.className).toBe('test_time')
    expect(wheel.style.clipPath).toBe('inset(0 18px 0 30px)')
    expect(wheel.style.textAlign).toBe('right')
    expect((wheel.lastElementChild as HTMLElement).style.display).toBe('block')
    expect(wheel.lastElementChild?.textContent).toBe(wheel.previousElementSibling?.textContent)
    stop()
    expect(root.textContent).toBe('1分30秒'.repeat(3))
  } finally {
    stop()
    root.remove()
    if (original) Object.defineProperty(proto, 'animate', original)
    else Reflect.deleteProperty(proto, 'animate')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('rolls the latest write size down without duplicating the path or unit', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const animate = vi.fn(() => ({ cancel() {} }))
  const row = document.createElement('div')
  row.dataset.tool = 'write'
  row.innerHTML = '<span>file123.html</span><span class="test_summarySuffix">6KB</span>'
  const label = row.lastElementChild as HTMLElement
  const rect = new DOMRect(0, 0, 10, 16)
  label.getBoundingClientRect = () => rect
  const stop = installRunningClock(() => true)
  try {
    vi.spyOn(document, 'createRange').mockReturnValue({ setStart() {}, setEnd() {}, getBoundingClientRect: () => rect } as unknown as Range)
    const proto = HTMLElement.prototype
    const original = Object.getOwnPropertyDescriptor(proto, 'animate')
    Object.defineProperty(proto, 'animate', { configurable: true, value: animate })
    try {
      document.body.append(row)
      await Promise.resolve()
      label.textContent = '7KB'
      label.textContent = '8KB'
      await Promise.resolve()
      const wheel = row.querySelector<HTMLElement>('[aria-hidden="true"]')
      expect(wheel?.textContent).toBe('68')
      expect(wheel?.style.maskImage).toMatch(/transparent 0%.*black 24%.*black 76%.*transparent 100%/)
      expect(animate).toHaveBeenCalledWith({ transform: ['translateY(-100%)', 'translateY(0)'] }, expect.anything())
      stop()
      expect(row.textContent).toBe('file123.html8KB')
    } finally {
      if (original) Object.defineProperty(proto, 'animate', original)
      else Reflect.deleteProperty(proto, 'animate')
    }
  } finally {
    stop()
    row.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
