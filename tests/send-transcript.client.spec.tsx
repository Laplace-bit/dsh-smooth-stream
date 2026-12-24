import { afterEach, describe, expect, it, vi } from 'vitest'
import { box, createSendScene, flushMutations } from './helpers/send-scene.ts'
import { createSendTranscript } from '../components/smooth-bubble/src/client/sendTranscript.ts'

let scene: ReturnType<typeof createSendScene> | undefined
afterEach(() => {
  scene?.dispose()
  scene = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('send transcript displacement', () => {
  it('stops measuring history above the visible tail and shares the displacement frames', async () => {
    scene = createSendScene()
    const read = vi.fn(() => box(700, 70, -400, 80))
    const rows = Array.from({ length: 500 }, (_, index) => {
      const row = document.createElement('div')
      row.dataset.chatAnchorKey = String(index)
      row.getBoundingClientRect = read
      scene!.flow.append(row)
      return row
    })
    let top = 200
    rows[498]!.getBoundingClientRect = () => box(700, 70, top, 80)
    rows[499]!.getBoundingClientRect = () => box(700, 70, top + 100, 80)
    scene.send('next')
    expect(read).toHaveBeenCalledOnce()
    top -= 120
    await scene.add('user', 'next')
    const motions = scene.calls.filter(call => call.element === rows[498] || call.element === rows[499])
    expect(motions).toHaveLength(2)
    expect(motions[0]!.frames).toBe(motions[1]!.frames)
    expect(motions[0]!.frames).toHaveLength(2)
    expect(motions[0]!.frames[0]!.transform).toBe('translate3d(0px, 120px, 0)')
  })

  it('finds painted old messages through contents slots when the new send creates a different inner flow', async () => {
    scene = createSendScene()
    const old = await scene.add('user', 'existing conversation')
    const slot = document.createElement('div')
    slot.style.display = 'contents'
    const oldFlow = document.createElement('div')
    oldFlow.setAttribute('data-chat-flow', '')
    old.row.setAttribute('data-chat-anchor-key', 'old')
    oldFlow.append(old.row)
    slot.append(oldFlow)
    scene.flow.append(slot)
    let top = 200
    old.row.getBoundingClientRect = () => box(700, 70, top, 80)
    scene.send('next')
    top = 80
    const newFlow = document.createElement('div')
    newFlow.setAttribute('data-chat-flow', '')
    slot.append(newFlow)
    await scene.add('user', 'next', 60, 36, false, newFlow)
    const transcript = scene.calls.find(call => call.element === old.row)
    expect(transcript?.frames[0]).toMatchObject({ transform: 'translate3d(0px, 120px, 0)' })
    expect(scene.calls.filter(call => call.element.hasAttribute('data-smooth-funnel-visual'))).toHaveLength(1)
    expect(scene.calls.some(call => call.element === slot || call.element === newFlow)).toBe(false)
  })

  it('moves existing visible text with the bubble clock while leaving its final target independent', async () => {
    scene = createSendScene()
    const old = await scene.add('user', 'existing conversation')
    old.row.style.transform = 'translate3d(0, 3px, 0)'
    let top = 200
    old.row.getBoundingClientRect = () => box(700, 70, top, 80)
    scene.send('next')
    top = 80
    const incoming = await scene.add('user', 'next')
    const bubble = scene.calls.find(call => call.element.hasAttribute('data-smooth-funnel-visual'))!
    const transcript = scene.calls.find(call => call.element === old.row)!
    expect(transcript.frames[0]).toMatchObject({ translate: '0px 120px', composite: 'add' })
    expect(transcript.frames.at(-1)).toMatchObject({ translate: '0px 0px' })
    expect(bubble.animation.startTime).toBeNull()
    expect(bubble.animation.currentTime).toBe(0)
    expect(transcript.animation.currentTime).toBe(0)
    expect(transcript.animation.startTime).toBe(bubble.animation.startTime)
    expect(transcript.options.duration).toBe(bubble.options.duration)
    expect(scene.calls.some(call => call.element === incoming.row)).toBe(false)
    expect(old.row.style.transform).toBe('translate3d(0, 3px, 0)')
    scene.finish()
    expect(transcript.cancel).toHaveBeenCalledOnce()
    expect(incoming.bubble!.style.visibility).toBe('')
  })

  it('yields to manual scrolling without cancelling the sent bubble', async () => {
    scene = createSendScene()
    const old = await scene.add('user', 'existing conversation')
    old.row.getBoundingClientRect = () => box(700, 70, 200, 80)
    scene.send('next')
    old.row.getBoundingClientRect = () => box(700, 70, 80, 80)
    await scene.add('user', 'next')
    const bubble = scene.calls.find(call => call.element.hasAttribute('data-smooth-funnel-visual'))!
    const transcript = scene.calls.find(call => call.element === old.row)!
    scene.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
    expect(transcript.cancel).toHaveBeenCalledOnce()
    expect(bubble.cancel).not.toHaveBeenCalled()
  })
})

describe('tool items and assistant text move as one transcript', () => {
  const mountTurn = () => {
    const group = document.createElement('div')
    group.setAttribute('data-chat-anchor-key', 'group:edited')
    group.setAttribute('data-step-process', '')
    group.innerHTML = '<div data-tool-header>Edited</div><div data-chat-flow><div data-chat-anchor-key="tool:edit">item</div></div>'
    const text = document.createElement('div')
    text.setAttribute('data-chat-anchor-key', 'assistant:answer')
    text.setAttribute('data-chat-flow-kind', 'assistant-step')
    text.style.transform = 'translate3d(0, 7px, 0)'
    scene!.flow.append(group, text)
    group.getBoundingClientRect = () => box(700, 70, 100, 80)
    text.getBoundingClientRect = () => box(700, 70, 220, 100)
    return { group, text }
  }

  it('uses identical displacement frames for outer tool groups and text despite different native layout deltas', async () => {
    scene = createSendScene()
    const { group, text } = mountTurn()
    scene.send('next')
    group.getBoundingClientRect = () => box(700, 70, 20, 40)
    text.getBoundingClientRect = () => box(700, 70, 60, 100)
    await scene.add('user', 'next')
    const tools = scene.calls.find(call => call.element === group)!
    const answer = scene.calls.find(call => call.element === text)!
    expect(tools.frames).toEqual(answer.frames)
    expect(tools.frames[0]!.translate).toBe('0px 160px')
    expect(tools.animation.startTime).toBe(answer.animation.startTime)
    expect(scene.calls.some(call => group.contains(call.element) && call.element !== group)).toBe(false)
    expect(text.style.transform).toBe('translate3d(0, 7px, 0)')
  })

  it('includes a keyed tool group replaced between the send snapshot and animation setup', async () => {
    scene = createSendScene()
    const { group, text } = mountTurn()
    scene.send('next')
    const replacement = group.cloneNode(true) as HTMLElement
    replacement.getBoundingClientRect = () => box(700, 70, 20, 40)
    group.replaceWith(replacement)
    text.getBoundingClientRect = () => box(700, 70, 60, 100)
    await scene.add('user', 'next')
    const tools = scene.calls.find(call => call.element === replacement)!
    const answer = scene.calls.find(call => call.element === text)!
    expect(tools.frames).toEqual(answer.frames)
    expect(tools.animation.startTime).toBe(answer.animation.startTime)
    expect(scene.calls.some(call => call.element === group)).toBe(false)
  })

  it('transfers a replaced tool group onto the existing text clock during the flight', async () => {
    scene = createSendScene()
    const { group, text } = mountTurn()
    group.style.willChange = 'opacity'
    scene.send('next')
    group.getBoundingClientRect = () => box(700, 70, 20, 40)
    text.getBoundingClientRect = () => box(700, 70, 60, 100)
    await scene.add('user', 'next')
    const flight = scene.calls.findIndex(call => call.element.hasAttribute('data-smooth-funnel-visual'))
    scene.calls[flight]!.animation.currentTime = 260
    scene.scroll.scrollTop = 80
    scene.scroll.dispatchEvent(new Event('scroll'))
    const original = scene.calls.find(call => call.element === group)!
    const answer = scene.calls.find(call => call.element === text)!
    const replacement = document.createElement('div')
    replacement.setAttribute('data-chat-anchor-key', 'group:edited')
    replacement.style.willChange = 'contents'
    replacement.getBoundingClientRect = () => box(700, 70, 20, 40)
    group.replaceWith(replacement)
    await flushMutations()
    const continued = scene.calls.find(call => call.element === replacement)!
    expect(original.cancel).toHaveBeenCalledOnce()
    expect(group.style.willChange).toBe('opacity')
    expect(continued.frames).toEqual(answer.frames)
    expect(continued.animation.startTime).toBe(answer.animation.startTime)
    expect(answer.cancel).not.toHaveBeenCalled()
    expect(scene.calls[flight]!.cancel).not.toHaveBeenCalled()
    expect(scene.calls.filter(call => call.element.hasAttribute('data-smooth-funnel-visual'))).toHaveLength(1)
    scene.finish(flight)
    expect(continued.cancel).toHaveBeenCalledOnce()
    expect(replacement.style.willChange).toBe('contents')
  })
})

// Native tail scrolling can finish after the fixed-duration send animation.
describe('native bubble landing handoff', () => {
  const prepare = async () => {
    vi.stubGlobal('ScrollTimeline', class {})
    vi.stubGlobal('CSS', { supports: () => true })
    scene = createSendScene()
    let height = 1000
    Object.defineProperties(scene.scroll, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 900 },
    })
    scene.scroll.scrollTop = 100
    const old = await scene.add('user', 'previous')
    old.row.getBoundingClientRect = () => box(700, 70, 200, 80)
    scene.send('next')
    height = 1200
    const incoming = await scene.add('user', 'next')
    const flight = scene.calls.findIndex(call => call.element.hasAttribute('data-smooth-funnel-visual'))
    return { old, incoming, flight }
  }

  it('lands on the actual settled box without retaining the earlier tail prediction', async () => {
    const { incoming, flight } = await prepare()
    const call = scene!.calls[flight]!
    // Actual scrollTop is 100, although the available range is 300. The
    // bubble must use its measured 120px top, never the predicted -80px top.
    expect(call.frames.at(-1)!.transform).toBe('translate3d(710px, 120px, 0)')
    scene!.finish(flight)
    const correction = scene!.calls.find(call => call.element === incoming.bubble)!
    expect(correction.frames[0]).toMatchObject({ translate: '0px -100px' })
    expect(correction.cancel).toHaveBeenCalledOnce()
    expect(incoming.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')).toBeNull()
  })

  it('never counteracts native scrolling beyond the original send landing', async () => {
    const { incoming, flight } = await prepare()
    const oldCorrection = scene!.calls.find(call => call.options.duration === 'auto')!
    expect(oldCorrection.frames.at(-1)).toMatchObject({ translate: '0px 0px' })
    const zero = oldCorrection.frames[1]!
    expect(zero.offset).toBeCloseTo(100 / (300 + 900 * 4 + 10000))
    expect(zero.translate).toBe('0px 0px')
    scene!.finish(flight)
    const correction = scene!.calls.find(call => call.element === incoming.bubble)!
    scene!.scroll.scrollTop = 380
    scene!.scroll.dispatchEvent(new Event('scroll'))
    expect(correction.cancel).toHaveBeenCalledOnce()
  })

  it('does not replay native upward scrolling as a downward offset during flight', async () => {
    const { old, flight } = await prepare()
    const row = scene!.calls.find(call => call.element === old.row && call.options.duration !== 'auto')!
    const original = row.frames
    vi.mocked(row.setKeyframes).mockClear()
    for (const top of [100, 140, 180, 220]) {
      scene!.calls[flight]!.animation.currentTime = top * 2
      scene!.scroll.scrollTop = top
      scene!.scroll.dispatchEvent(new Event('scroll'))
      expect(row.frames).toBe(original)
    }
    expect(row.setKeyframes).not.toHaveBeenCalled()
    expect(scene!.calls[flight]!.cancel).not.toHaveBeenCalled()
  })

  it('reveals at the actual native position if scrolling has already passed the landing', async () => {
    const { incoming, flight } = await prepare()
    scene!.scroll.scrollTop = 380
    scene!.finish(flight)
    expect(scene!.calls[flight]!.options.duration).toBe(520)
    const correction = scene!.calls.find(call => call.element === incoming.bubble)!
    expect(correction.cancel).toHaveBeenCalledOnce()
    expect(incoming.bubble!.style.visibility).toBe('')
  })

  it('does not attach a predicted offset when a native row is replaced after the completed flight', async () => {
    const { incoming, flight } = await prepare()
    scene!.finish(flight)
    const previous = scene!.calls.find(call => call.element === incoming.bubble)!
    incoming.row.remove()
    const durable = await scene!.add('user', 'next')
    expect(previous.cancel).toHaveBeenCalledOnce()
    expect(scene!.calls.some(call => call.element === durable.bubble)).toBe(false)
    expect(durable.bubble!.style.visibility).toBe('')
    expect(scene!.calls.filter(call => call.element.hasAttribute('data-smooth-funnel-visual'))).toHaveLength(1)
  })

  it('does not add a delayed release animation after landing at the measured position', async () => {
    vi.useFakeTimers()
    const { incoming, flight } = await prepare()
    scene!.finish(flight)
    const calls = scene!.calls.length
    await vi.advanceTimersByTimeAsync(1200)
    expect(scene!.calls).toHaveLength(calls)
    expect(scene!.calls.every(call => call.options.duration !== 160)).toBe(true)
    expect(incoming.bubble!.style.visibility).toBe('')
  })

})

describe('clock and actions share the native landing', () => {
  it('keeps a late clock row hidden with the flight while retaining its layout space', async () => {
    scene = createSendScene()
    const incoming = await scene.depart()
    const footer = document.createElement('div')
    footer.setAttribute('data-clock', 'start')
    footer.style.height = '28px'
    footer.innerHTML = '<span>12:30</span><button>Copy</button>'
    incoming.row.append(footer)
    await flushMutations()
    expect(footer.style.visibility).toBe('hidden')
    expect(footer.style.height).toBe('28px')
    expect(footer.style.display).toBe('')
    scene.finish()
    expect(footer.style.visibility).toBe('')
    expect(footer.style.height).toBe('28px')
  })

  it('compensates the common message surface rather than separating its clock from the bubble', async () => {
    vi.stubGlobal('ScrollTimeline', class {})
    vi.stubGlobal('CSS', { supports: () => true })
    scene = createSendScene()
    let height = 1000
    Object.defineProperties(scene.scroll, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 900 },
    })
    scene.scroll.scrollTop = 100
    const old = await scene.add('user', 'previous')
    old.row.getBoundingClientRect = () => box(700, 70, 200, 80)
    scene.send('next')
    height = 1200
    const incoming = await scene.add('user', 'next')
    const footer = document.createElement('div')
    footer.setAttribute('data-clock', 'start')
    incoming.row.append(footer)
    await flushMutations()
    const flight = scene.calls.findIndex(call => call.element.hasAttribute('data-smooth-funnel-visual'))
    scene.finish(flight)
    const correction = scene.calls.find(call => call.element === incoming.row)!
    expect(correction.options).toMatchObject({ duration: 'auto', composite: 'add' })
    expect(scene.calls.some(call => call.element === incoming.bubble)).toBe(false)
    expect(footer.style.visibility).toBe('')
    scene.scroll.scrollTop = 300
    scene.scroll.dispatchEvent(new Event('scroll'))
    expect(correction.cancel).toHaveBeenCalledOnce()
  })
})

describe('landing projection after native scroll reaches the send target', () => {
  it('uses the real higher bubble position instead of projecting back to the old tail', async () => {
    vi.stubGlobal('ScrollTimeline', class {})
    vi.stubGlobal('CSS', { supports: () => true })
    scene = createSendScene()
    let height = 1000
    Object.defineProperties(scene.scroll, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 900 },
    })
    scene.scroll.scrollTop = 100
    const old = await scene.add('user', 'previous')
    old.row.getBoundingClientRect = () => box(700, 70, 200, 80)
    const transcript = createSendTranscript()
    try {
      transcript.capture()
      height = 1200
      const shift = transcript.prepare(scene.flow)!
      expect(shift.landing(box(60, 710, 500, 36)).top).toBe(300)
      scene.scroll.scrollTop = 380
      const actual = box(60, 710, 220, 36)
      expect(shift.landing(actual).top).toBe(220)
      expect(shift.landing(actual).height).toBe(36)
    } finally { transcript.dispose() }
  })
})
