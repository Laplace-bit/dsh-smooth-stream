import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSendScene, flushMutations } from './helpers/send-scene.ts'

let scene: ReturnType<typeof createSendScene> | undefined
afterEach(() => {
  scene?.dispose()
  scene = undefined
  vi.restoreAllMocks()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('single visual handoff', () => {
  it('reveals the native bubble atomically when the opaque flight finishes', async () => {
    scene = createSendScene()
    const echo = await scene.depart()
    expect(echo.bubble!.style.visibility).toBe('hidden')
    expect((scene.calls[0]!.element as HTMLElement).style.opacity).toBe('1')
    scene.finish()
    expect(echo.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')).toBeNull()
    expect(scene.calls).toHaveLength(1)
  })

  it('keeps one visual across separate native removal and replacement commits', async () => {
    vi.useFakeTimers()
    scene = createSendScene()
    const echo = await scene.depart()
    echo.row.remove()
    await flushMutations()
    await vi.advanceTimersByTimeAsync(40)
    expect(document.querySelectorAll('[data-smooth-funnel-visual]')).toHaveLength(1)
    const durable = await scene.add('user')
    await vi.advanceTimersByTimeAsync(200)
    expect(scene.calls).toHaveLength(1)
    expect(scene.calls[0]!.cancel).not.toHaveBeenCalled()
    expect(durable.bubble!.style.visibility).toBe('hidden')
    scene.finish()
    expect(durable.bubble!.style.visibility).toBe('')
  })

  it('does not replay a completed flight when its native row is replaced', async () => {
    scene = createSendScene()
    const echo = await scene.depart()
    scene.finish()
    echo.row.remove()
    const durable = await scene.add('user')
    expect(scene.calls).toHaveLength(1)
    expect(durable.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })

  it('continues acknowledgement without measuring a composer that was unmounted', async () => {
    scene = createSendScene()
    const echo = await scene.depart()
    scene.card.remove()
    echo.row.remove()
    await scene.add('user')
    expect(scene.calls).toHaveLength(1)
    expect(document.querySelectorAll('[data-smooth-funnel-visual]')).toHaveLength(1)
  })

  it('cleans an abandoned native row after the bounded handoff grace period', async () => {
    vi.useFakeTimers()
    scene = createSendScene()
    const echo = await scene.depart()
    echo.row.remove()
    await flushMutations()
    await vi.advanceTimersByTimeAsync(161)
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
    expect(echo.bubble!.style.visibility).toBe('')
  })

  it('stops immediately when the whole conversation unmounts', async () => {
    scene = createSendScene()
    await scene.depart()
    scene.flow.remove()
    await flushMutations()
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })
})
