import { afterEach, describe, expect, it, vi } from 'vitest'
import { box, createSendScene, flushMutations, visibleFrame } from './helpers/send-scene.ts'

let scene: ReturnType<typeof createSendScene> | undefined
afterEach(() => {
  scene?.dispose()
  scene = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('single sent-bubble flight', () => {
  it('animates exactly one opaque box from the input dimensions to the final bubble', async () => {
    scene = createSendScene()
    const { bubble } = await scene.depart()
    expect(scene.calls).toHaveLength(1)
    const call = scene.calls[0]!
    expect(call.element.hasAttribute('data-smooth-funnel-visual')).toBe(true)
    expect(call.options).toMatchObject({ duration: 520, easing: 'linear' })
    expect(call.frames[0]).toMatchObject({
      transform: 'translate3d(90px, 710px, 0)',
    })
    expect(call.frames.at(-1)).toMatchObject({
      transform: 'translate3d(710px, 120px, 0)',
    })
    expect(visibleFrame(call.element, call.frames[0]!)).toMatchObject({ width: 680, height: 40 })
    expect(visibleFrame(call.element, call.frames.at(-1)!)).toMatchObject({ width: 60, height: 36 })
    expect(call.frames.every(frame => frame.opacity === undefined && frame.clipPath !== undefined
      && frame.width === undefined && frame.height === undefined && frame.borderRadius === undefined)).toBe(true)
    const middle = visibleFrame(call.element, call.frames[Math.floor(call.frames.length / 2)]!)
    expect(middle.width).toBeGreaterThan(60)
    expect(middle.width).toBeLessThan(680)
    expect((call.element as HTMLElement).style.opacity).toBe('1')
    expect(bubble!.style.visibility).toBe('hidden')
    for (const frame of call.frames) {
      const { width, height, radius } = visibleFrame(call.element, frame)
      const left = Number.parseFloat(String(frame.transform).slice('translate3d('.length))
      expect(left + width).toBeCloseTo(770, 1)
      expect(radius).toBeLessThanOrEqual(width / 2 + 0.01)
      expect(radius).toBeLessThanOrEqual(height / 2 + 0.01)
    }
  })

  it('wraps long text once at the landing width without scaling or JS measurements', async () => {
    const range = vi.spyOn(document, 'createRange')
    scene = createSendScene()
    const text = '长消息'.repeat(100)
    await scene.depart(text, 200, 200)
    expect(scene.calls).toHaveLength(1)
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-text]')!
    expect(label.textContent).toBe(text)
    expect(label.style.width).toBe('100%')
    expect(label.parentElement?.style.width).toBe('200px')
    const flight = scene.calls[0]!
    expect(flight.frames.every(frame => frame.width == null && frame.height == null)).toBe(true)
    expect(visibleFrame(flight.element, flight.frames.at(-1)!)).toMatchObject({ width: 200, height: 200 })
    expect(label.style.transform).toBe('')
    expect(label.style.opacity).toBe('')
    expect(range).not.toHaveBeenCalled()
  })

  it('does not animate ordinary composer layout changes outside a hero send', async () => {
    scene = createSendScene()
    scene.send()
    scene.card.getBoundingClientRect = () => box(736, 70, 800, 60)
    await scene.add('user')
    expect(scene.calls).toHaveLength(1)
    expect(scene.calls.every(call => call.element !== scene!.card)).toBe(true)
    expect(scene.calls[0]!.frames[0]!.transform).toBe('translate3d(90px, 710px, 0)')
  })

  it('moves the resident composer smoothly when a first send changes the content phase', async () => {
    scene = createSendScene()
    const content = document.createElement('div')
    content.setAttribute('data-conversation-content', '')
    content.setAttribute('data-content-phase', 'hero')
    content.setAttribute('data-conversation-session', 'first-session')
    document.body.append(content)
    content.append(scene.card)
    let top = 450
    scene.card.getBoundingClientRect = () => box(736, 70, top, 60)
    scene.card.style.setProperty('will-change', 'opacity', 'important')
    scene.input.focus()
    scene.send()
    top = 800
    content.setAttribute('data-content-phase', 'active')
    await flushMutations()
    const composer = scene.calls.find(call => call.element === scene!.card)!
    expect(composer.frames[0]).toMatchObject({ transform: 'translate3d(0px, -350px, 0)' })
    expect(composer.frames.at(-1)).toMatchObject({ transform: 'translate3d(0px, 0px, 0)' })
    expect(composer.options).toMatchObject({ duration: 520, composite: 'replace' })
    expect(scene.card.style.willChange).toBe('opacity, transform')
    expect(document.querySelectorAll('[data-composer-input]')).toHaveLength(1)
    expect(document.activeElement).toBe(scene.input)
    await scene.add('echo')
    expect(scene.calls.filter(call => call.element.hasAttribute('data-smooth-funnel-visual'))).toHaveLength(1)
    expect(composer.frames).toHaveLength(2)
    expect(composer.options.easing).toBe('cubic-bezier(0.35, 0.2, 0.5, 1)')
    const flight = scene.calls.find(call => call.element.hasAttribute('data-smooth-funnel-visual'))!
    expect(flight.animation.play).toHaveBeenCalledOnce()
    expect(flight.frames.every(frame => frame.clipPath && frame.width == null && frame.height == null)).toBe(true)
    scene.input.value = 'next draft'
    scene.finish(scene.calls.indexOf(composer))
    expect(scene.input.value).toBe('next draft')
    expect(scene.card.style.getPropertyValue('will-change')).toBe('opacity')
    expect(scene.card.style.getPropertyPriority('will-change')).toBe('important')
  })

  it('leaves a moving composer seat to the host and skips hero transcript measurements', async () => {
    scene = createSendScene()
    const scope = document.createElement('div')
    scope.dataset.conversationContent = ''
    scope.dataset.contentPhase = 'hero'
    const seat = document.createElement('div')
    scope.append(seat)
    document.body.append(scope)
    seat.append(scene.card)
    const read = vi.spyOn(scene.scroll, 'getBoundingClientRect')
    scene.send()
    expect(read).not.toHaveBeenCalled()
    Object.defineProperty(seat, 'getAnimations', { value: () => [{
      playState: 'running', effect: { getKeyframes: () => [{ transform: 'translateY(-300px)' }] },
    }] })
    scene.card.getBoundingClientRect = () => box(736, 70, 800, 60)
    scope.dataset.contentPhase = 'active'
    await flushMutations()
    expect(scene.calls.some(call => call.element === scene!.card)).toBe(false)
    await scene.add('user')
    expect(scene.calls.filter(call => call.element.hasAttribute('data-smooth-funnel-visual'))).toHaveLength(1)
  })

  it('does not carry a rejected first send into a later hero navigation', async () => {
    vi.useFakeTimers()
    scene = createSendScene()
    const content = document.createElement('div')
    content.setAttribute('data-conversation-content', '')
    content.setAttribute('data-content-phase', 'hero')
    document.body.append(content)
    content.append(scene.card)
    scene.send()
    vi.advanceTimersByTime(5000)
    scene.card.getBoundingClientRect = () => box(736, 70, 800, 60)
    content.setAttribute('data-content-phase', 'active')
    await flushMutations()
    expect(scene.calls).toHaveLength(0)
  })

  it('cleans up the first-send composer movement when smoothing is disabled', async () => {
    let active = true
    let changed: (() => void) | undefined
    scene = createSendScene({ enabled: () => active, subscribe: listener => {
      changed = listener
      return () => { changed = undefined }
    } })
    const content = document.createElement('div')
    content.setAttribute('data-conversation-content', '')
    content.setAttribute('data-content-phase', 'hero')
    document.body.append(content)
    content.append(scene.card)
    scene.send()
    scene.card.getBoundingClientRect = () => box(736, 70, 800, 60)
    content.setAttribute('data-content-phase', 'active')
    await flushMutations()
    const composer = scene.calls.find(call => call.element === scene!.card)!
    active = false
    changed?.()
    expect(composer.cancel).toHaveBeenCalledOnce()
    expect(scene.card.style.willChange).toBe('')
  })

  it('launches a stable local echo on the first frame without waiting for acknowledgement', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    scene = createSendScene()
    scene.scroll.append(scene.card)
    const other = document.createElement('div')
    other.dataset.conversationScroll = ''
    document.body.append(other)
    const read = vi.spyOn(other, 'getBoundingClientRect')
    scene.send()
    expect(read).not.toHaveBeenCalled()
    const echo = await scene.add('echo')
    const call = scene.calls[0]!
    frames.shift()!(performance.now())
    expect(call.animation.play).toHaveBeenCalledOnce()
    echo.row.remove()
    const durable = await scene.add('user')
    expect(durable.bubble!.style.visibility).toBe('hidden')
    expect(call.setKeyframes).toHaveBeenCalledOnce()
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(scene.calls).toHaveLength(1)
  })

  it('uses the authoritative box when it replaces the echo before the first frame', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { frames.push(callback); return frames.length }))
    scene = createSendScene()
    scene.send()
    const echo = await scene.add('echo')
    const call = scene.calls[0]!
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBe(call.element)
    expect(call.animation.pause).toHaveBeenCalledOnce()
    expect(echo.bubble!.style.visibility).toBe('hidden')
    expect(call.animation.play).not.toHaveBeenCalled()
    expect(call.setKeyframes).not.toHaveBeenCalled()
    echo.row.remove()
    const native = await scene.add('user', '你好', 260, 80)
    frames.shift()!(performance.now())
    expect(call.animation.play).not.toHaveBeenCalled()
    frames.shift()!(performance.now())
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(call.animation.currentTime).toBe(0)
    expect(call.options.duration).toBe(520)
    expect(call.frames[0]!.transform).toBe('translate3d(90px, 710px, 0)')
    expect(call.frames.at(-1)!.transform).toBe('translate3d(510px, 120px, 0)')
    expect(visibleFrame(call.element, call.frames.at(-1)!)).toMatchObject({ width: 260, height: 80 })
    expect(native.bubble!.style.visibility).toBe('hidden')
    expect(call.frames).toHaveLength(65)
    expect(scene.calls).toHaveLength(1)
  })

  it('chooses the final flow and geometry before starting the same visual', async () => {
    scene = createSendScene()
    scene.flow.setAttribute('data-input-fold', '')
    scene.send()
    const provisional = document.createElement('div')
    provisional.setAttribute('data-chat-flow', '')
    scene.flow.append(provisional)
    await scene.add('echo', '你好', 60, 36, false, provisional)
    const call = scene.calls[0]!
    provisional.remove()
    await flushMutations()
    expect(call.cancel).not.toHaveBeenCalled()
    const durableFlow = document.createElement('div')
    durableFlow.setAttribute('data-chat-flow', '')
    scene.flow.append(durableFlow)
    scene.flow.removeAttribute('data-input-fold')
    const durable = await scene.add('user', '你好', 260, 80, false, durableFlow)
    expect(call.cancel).not.toHaveBeenCalled()
    expect(call.animation.currentTime).toBe(0)
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(durable.bubble!.style.visibility).toBe('hidden')
    expect(scene.calls).toHaveLength(1)
    expect(call.frames.at(-1)!.transform).toBe('translate3d(510px, 120px, 0)')
    call.animation.currentTime = 200
    durableFlow.append(document.createElement('div'))
    await flushMutations()
    expect(call.setKeyframes).toHaveBeenCalledOnce()
    expect(call.animation.currentTime).toBe(200)
  })

  it('flies once from the echo on slow acknowledgement without replaying the flight', async () => {
    vi.useFakeTimers()
    scene = createSendScene()
    const echo = await scene.add('echo')
    const call = scene.calls[0]!
    expect(call.frames).toHaveLength(1)
    expect(call.frames[0]!.clipPath).toBeDefined()
    expect(call.element.parentElement?.style.width).toBe('770px')
    const initial = call.frames[0]
    await vi.advanceTimersByTimeAsync(500)
    expect(call.frames).toHaveLength(65)
    expect(call.frames[0]).toEqual(initial)
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(call.setKeyframes).toHaveBeenCalledOnce()
    echo.row.remove()
    const durable = await scene.add('user', '你好', 200, 100)
    expect(call.animation.play).toHaveBeenCalledOnce()
    scene.finish()
    expect(durable.bubble!.style.visibility).toBe('')
    expect(scene.calls).toHaveLength(1)
  })

  it('waits for Host input folding and its final geometry before departure', async () => {
    vi.useFakeTimers()
    scene = createSendScene()
    scene.send()
    scene.flow.setAttribute('data-input-fold', '')
    const native = await scene.add('user')
    const call = scene.calls[0]!
    await vi.advanceTimersByTimeAsync(100)
    expect(call.animation.play).not.toHaveBeenCalled()
    native.bubble!.getBoundingClientRect = () => box(200, 570, 80, 100)
    scene.flow.removeAttribute('data-input-fold')
    await vi.advanceTimersByTimeAsync(40)
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(call.frames.at(-1)!.transform).toBe('translate3d(570px, 80px, 0)')
    expect(call.options.duration).toBe(520)
    expect(call.setKeyframes).toHaveBeenCalledOnce()
  })

  it('waits for actual native scroll to settle instead of flying toward a predicted position', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length })
    scene = createSendScene()
    scene.send()
    Object.defineProperty(scene.scroll, 'scrollHeight', { value: 1400 })
    const incoming = await scene.add('user')
    incoming.bubble!.getBoundingClientRect = () => box(60, 710, 500 - scene!.scroll.scrollTop, 36)
    const call = scene.calls[0]!
    for (const top of [100, 180, 240]) {
      scene.scroll.scrollTop = top
      frames.shift()!(performance.now())
      expect(call.animation.play).not.toHaveBeenCalled()
    }
    frames.shift()!(performance.now())
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(call.frames.at(-1)!.transform).toBe('translate3d(710px, 260px, 0)')
    scene.finish()
    expect(incoming.bubble!.style.visibility).toBe('')
    expect(call.options.duration).toBe(520)
  })

  it('does not mistake the persistent Host motion scope for an active fold', async () => {
    scene = createSendScene()
    scene.flow.setAttribute('data-chat-motion', '')
    await scene.depart()
    expect(scene.calls[0]!.animation.play).toHaveBeenCalledOnce()
  })

  it('tracks an upward scroll during flight without restarting or resizing the bubble', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    scene = createSendScene()
    const incoming = await scene.depart()
    frames.shift()!(100)
    const call = scene.calls[0]!
    const layer = call.element.parentElement!
    incoming.bubble!.getBoundingClientRect = () => box(60, 710, 90, 36)
    call.animation.currentTime = 260
    scene.scroll.dispatchEvent(new Event('scroll'))
    frames.shift()!(360)
    expect(layer.style.transform).toContain('translate3d(0, -')
    expect(layer.style.transform).not.toContain('-30px')
    call.animation.currentTime = 510
    frames.shift()!(610)
    expect(layer.style.transform).toBe('translate3d(0, -30px, 0)')
    expect(call.setKeyframes).toHaveBeenCalledOnce()
    expect(call.animation.play).toHaveBeenCalledOnce()
    scene.finish()
    expect(incoming.bubble!.style.visibility).toBe('')
    expect(scene.calls).toHaveLength(1)
  })

  it('bridges a late shift before revealing the native bubble', async () => {
    scene = createSendScene()
    const incoming = await scene.depart()
    incoming.bubble!.getBoundingClientRect = () => box(60, 710, 108, 36)
    scene.finish()
    expect(incoming.bubble!.style.visibility).toBe('hidden')
    expect(scene.calls[1]!.frames.at(-1)?.transform).toBe('translate3d(0, -12px, 0)')
    scene.finish(1)
    expect(incoming.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')).toBeNull()
  })

  it('checks the final box once and skips correction when the landing is stable', async () => {
    scene = createSendScene()
    const incoming = await scene.depart()
    const call = scene.calls[0]!
    const measured = vi.spyOn(incoming.bubble!, 'getBoundingClientRect')
    const finalFrames = call.frames
    scene.finish()
    expect(measured).toHaveBeenCalledOnce()
    expect(call.options.duration).toBe(520)
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(call.setKeyframes).toHaveBeenCalledOnce()
    expect(call.frames).toBe(finalFrames)
    expect(call.cancel).toHaveBeenCalledOnce()
    expect(incoming.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')).toBeNull()
  })

  it('uses the local echo after the bounded wait and restores it on landing', async () => {
    vi.useFakeTimers()
    scene = createSendScene()
    const incoming = await scene.add('echo')
    await vi.advanceTimersByTimeAsync(200)
    const call = scene.calls[0]!
    expect(call.animation.play).toHaveBeenCalledOnce()
    scene.finish()
    expect(call.cancel).toHaveBeenCalledOnce()
    expect(incoming.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')).toBeNull()
  })

  it('keeps the fixed curve when an identical authoritative row is replaced', async () => {
    scene = createSendScene()
    const original = await scene.depart()
    const call = scene.calls[0]!
    const frames = call.frames
    call.animation.currentTime = 260
    original.row.remove()
    const replacement = await scene.add('user')
    expect(call.frames).toBe(frames)
    expect(call.setKeyframes).toHaveBeenCalledOnce()
    expect(call.animation.currentTime).toBe(260)
    expect(call.animation.play).toHaveBeenCalledOnce()
    expect(replacement.bubble!.style.visibility).toBe('hidden')
    expect(scene.calls).toHaveLength(1)
  })

  it('does not remeasure or rewrite a flying bubble on unrelated Host commits', async () => {
    scene = createSendScene()
    const native = await scene.depart()
    const measure = vi.spyOn(native.bubble!, 'getBoundingClientRect')
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame')
    for (let index = 0; index < 4; index++) {
      scene.flow.append(document.createElement('div'))
      await flushMutations()
    }
    expect(measure).not.toHaveBeenCalled()
    expect(raf).not.toHaveBeenCalled()
    expect(scene.calls[0]!.setKeyframes).toHaveBeenCalledOnce()
  })

  it('does not install a geometry observer that could alter the flight after departure', async () => {
    const observe = vi.fn()
    vi.stubGlobal('IntersectionObserver', class { observe = observe })
    scene = createSendScene()
    await scene.depart()
    scene.flow.append(document.createElement('div'))
    scene.scroll.dispatchEvent(new Event('scroll'))
    await flushMutations()
    expect(observe).not.toHaveBeenCalled()
    expect(scene.calls[0]!.setKeyframes).toHaveBeenCalledOnce()
  })

  it('does not replay when the same row is removed and reinserted', async () => {
    scene = createSendScene()
    const echo = await scene.depart()
    scene.flow.append(echo.row)
    await flushMutations()
    expect(scene.calls).toHaveLength(1)
  })

  it('deduplicates a replaced durable row within the same send gesture', async () => {
    scene = createSendScene()
    scene.send()
    const first = await scene.add('user')
    first.row.remove()
    const second = await scene.add('user')
    expect(scene.calls).toHaveLength(1)
    expect(second.bubble!.style.visibility).toBe('hidden')
    scene.finish()
    scene.send()
    await scene.add('user')
    expect(scene.calls).toHaveLength(2)
  })

  it('uses the same animation for steering and keeps attachments in their native row', async () => {
    scene = createSendScene()
    const echo = await scene.add('steering-echo', 'continue')
    echo.row.remove()
    await scene.add('steering', 'continue')
    expect(scene.calls).toHaveLength(1)
    expect(scene.flow.querySelector('[data-message-attachments]')).not.toBeNull()
  })

  it('does not treat composer button icons as message attachments', async () => {
    scene = createSendScene()
    scene.card.querySelector('button')!.append(document.createElement('img'))
    await scene.depart()
    expect(scene.calls[0]?.animation.play).toHaveBeenCalledOnce()
  })

  it('keeps mixed messages together when the composer preview disappears on submit', async () => {
    scene = createSendScene()
    const preview = document.createElement('img')
    scene.card.append(preview)
    scene.send()
    preview.remove()
    const echo = await scene.add('echo')
    expect(echo.bubble!.style.visibility).toBe('')
    echo.row.remove()
    await scene.add('user')
    expect(scene.calls).toHaveLength(0)
  })

  it('restores text immediately when an image arrives after the echo', async () => {
    scene = createSendScene()
    const echo = await scene.add('echo')
    expect(echo.bubble!.style.visibility).toBe('hidden')
    echo.row.querySelector('[data-message-attachments]')!.append(document.createElement('img'))
    await flushMutations()
    expect(echo.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')).toBeNull()
  })

  it('does not invent a bubble for attachment-only rows', async () => {
    scene = createSendScene()
    await scene.add('echo', '', 60, 36, true)
    expect(scene.calls).toHaveLength(0)
  })

  it('honors reduced motion and restores native bubbles when switched off', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    scene = createSendScene()
    await scene.add('echo')
    expect(scene.calls).toHaveLength(0)
    scene.dispose()
    vi.unstubAllGlobals()
    let active = true
    let changed: (() => void) | undefined
    scene = createSendScene({
      enabled: () => active,
      subscribe: listener => { changed = listener; return () => { changed = undefined } },
    })
    const echo = await scene.add('echo')
    active = false
    changed?.()
    expect(echo.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
    await scene.add('echo', 'off')
    expect(scene.calls).toHaveLength(1)
  })

  it('removes its visual and restores scroll positioning on disposal', async () => {
    scene = createSendScene()
    const echo = await scene.depart()
    expect(scene.scroll.style.position).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')?.parentElement).toBe(document.documentElement)
    expect(scene.scroll.querySelector('[data-smooth-send-layer]')).toBeNull()
    scene.dispose()
    expect(scene.scroll.style.position).toBe('')
    expect(echo.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })
})
