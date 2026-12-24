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

it('avoids layout reads for an invisible subagent and resumes with the latest value', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const panel = document.createElement('aside')
  panel.dataset.subagentPanel = ''
  panel.hidden = true
  panel.innerHTML = '<span class="test_time">10秒</span>'
  const label = panel.firstElementChild as HTMLElement
  const read = vi.spyOn(label, 'getBoundingClientRect')
  const start = vi.fn()
  vi.spyOn(document, 'createRange').mockReturnValue({
    setStart: start, setEnd() {}, getBoundingClientRect: () => new DOMRect(),
  } as unknown as Range)
  document.body.append(panel)
  const stop = installRunningClock(() => true)
  try {
    for (let n = 11; n <= 15; n++) {
      label.textContent = `${n}秒`
      await Promise.resolve()
    }
    expect(read).not.toHaveBeenCalled()
    panel.hidden = false
    label.textContent = '16秒'
    await Promise.resolve()
    expect(read).toHaveBeenCalledOnce()
    expect(start).toHaveBeenCalledWith(label.firstChild, 1)
  } finally {
    stop()
    panel.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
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

it('clips only changed time digits in tasks, subagents, metrics and statistics', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const root = document.createElement('div')
  root.innerHTML = `<div class="test_rowLine"><span class="test_time"></span></div>
    <div data-subagent-panel><span class="test_time"></span></div>
    <div class="test_metrics"><span class="test_metricDuration"></span></div>
    <div data-composer-stat="activity"><button aria-haspopup="dialog"><span></span></button></div>`
  const labels = [...root.querySelectorAll('span')]
  const button = root.querySelector('button')!
  const update = (value: string) => {
    for (const label of labels) label.textContent = value
    button.setAttribute('aria-label', value)
  }
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: () => ({ cancel() {} }) })
  const measured: number[][] = []
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const pair: number[] = []
    measured.push(pair)
    return {
      setStart(_: Node, i: number) { pair.push(i) }, setEnd(_: Node, i: number) { pair.push(i) },
      getBoundingClientRect: () => new DOMRect(pair[0]! * 8, 0, (pair[1]! - pair[0]!) * 8, 16),
    } as unknown as Range
  })
  for (const label of labels) label.getBoundingClientRect = () => new DOMRect(0, 0, 64, 16)
  update('1分16秒')
  document.body.append(root)
  const stop = installRunningClock(() => true)
  try {
    for (const [next, spans] of [['1分17秒', [[3, 4]]], ['1分19秒', [[3, 4]]], ['1分20秒', [[2, 4]]],
      ['1分30秒', [[2, 3]]], ['1分59秒', [[2, 4]]], ['2分00秒', [[0, 1], [2, 4]]]] as const) {
      measured.length = 0
      update(next)
      await Promise.resolve()
      expect(measured).toEqual(labels.flatMap(() => [...spans]))
      expect(root.querySelectorAll('[aria-hidden="true"]')).toHaveLength(labels.length * spans.length)
    }
  } finally {
    stop()
    root.remove()
    if (original) Object.defineProperty(HTMLElement.prototype, 'animate', original)
    else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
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
