import { vi } from 'vitest'
import { installSmoothMessageSend, type SmoothMessageSendOptions } from '../../components/smooth-bubble/src/client/smoothMessageSend.ts'

const nativeFrame = requestAnimationFrame

export function box(width: number, left = 0, top = 100, height = 36): DOMRect {
  return { width, height, left, right: left + width, top, bottom: top + height,
    x: left, y: top, toJSON: () => ({}) } as DOMRect
}

export async function flushMutations(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/** Recover the visible outline from the fixed layer and its animated inset. */
export function visibleFrame(element: Element, frame: Keyframe) {
  const style = (element as HTMLElement).style
  const inset = /^inset\(0px ([\d.]+)px ([\d.]+)px 0px round ([\d.]+)px\)$/.exec(String(frame.clipPath))
  if (!inset) throw new Error('Expected a rounded inset for the flight')
  return {
    width: Number.parseFloat(style.width) - Number(inset[1]),
    height: Number.parseFloat(style.height) - Number(inset[2]),
    radius: Number(inset[3]),
  }
}

export function createSendScene(options: SmoothMessageSendOptions = {}) {
  document.body.innerHTML = '<div data-conversation-scroll><div data-chat-flow></div></div><div data-composer-card><textarea data-composer-input></textarea><button aria-label="Send message">Send</button><button aria-label="Attach file">Attach</button></div>'
  const scroll = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
  const flow = document.querySelector<HTMLElement>('[data-chat-flow]')!
  const card = document.querySelector<HTMLElement>('[data-composer-card]')!
  const input = document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
  scroll.getBoundingClientRect = () => box(900, 0, 0, 900)
  flow.getBoundingClientRect = () => box(700, 70, 100, 800)
  card.getBoundingClientRect = () => box(736, 70, 700, 60)
  input.getBoundingClientRect = () => box(680, 90, 710, 40)
  card.style.borderTopLeftRadius = '24px'
  const calls: Array<{
    element: Element
    frames: Keyframe[]
    options: KeyframeAnimationOptions
    animation: Animation
    setKeyframes: (next: Keyframe[]) => void
    cancel: () => void
  }> = []
  const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
  Element.prototype.animate = function (
    this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ): Animation {
    const setKeyframes = vi.fn((next: Keyframe[]) => { call.frames = next })
    const updateTiming = vi.fn((timing: OptionalEffectTiming) => { Object.assign(call.options, timing) })
    let cancelled = false
    const animation = Object.assign(new EventTarget(), {
      currentTime: 0,
      startTime: null,
      effect: { setKeyframes, updateTiming },
      pause: vi.fn(),
      play: vi.fn(),
      cancel: vi.fn(() => { cancelled = true; animation.dispatchEvent(new Event('cancel')) }),
    }) as unknown as Animation
    const call = { element: this, frames: frames as Keyframe[],
      options: options as KeyframeAnimationOptions, animation, setKeyframes, cancel: animation.cancel }
    calls.push(call)
    // Layout reads include additive translate effects in Chromium. Model those
    // offsets so preflight measurements can remove their own paused hold.
    const readBox = this.getBoundingClientRect.bind(this)
    this.getBoundingClientRect = () => {
      const rect = readBox()
      if (cancelled) return rect
      const progress = call.options.duration === 'auto'
        ? scroll.scrollTop / Number.parseFloat(String((call.options as KeyframeAnimationOptions & { rangeEnd?: string }).rangeEnd))
        : Number(animation.currentTime ?? 0) / Number(call.options.duration)
      const at = Math.max(0, Math.min(1, progress || 0))
      const values = call.frames.flatMap(frame => {
        if (frame.translate !== undefined) return [frame]
        const move = /^translate3d\(([^,]+), ([^,]+), 0\)$/.exec(String(frame.transform))
        return move ? [{ ...frame, translate: `${move[1]} ${move[2]}` }] : []
      })
      if (values.length === 0) return rect
      const index = values.findIndex(frame => Number(frame.offset ?? 1) >= at)
      const end = values[index < 0 ? values.length - 1 : index]!
      const from = values[Math.max(0, index - 1)]!
      const beginAt = Number(from.offset ?? 0), endAt = Number(end.offset ?? 1)
      const share = endAt <= beginAt ? 1 : (at - beginAt) / (endAt - beginAt)
      const parse = (value: Keyframe) => String(value.translate).split(' ').map(Number.parseFloat)
      const a = parse(from), b = parse(end)
      const x = a[0]! + (b[0]! - a[0]!) * share, y = a[1]! + (b[1]! - a[1]!) * share
      return box(rect.width, rect.left + x, rect.top + y, rect.height)
    }
    return animation
  }
  const release = installSmoothMessageSend(options)
  const dispose = () => {
    release()
    if (originalAnimate === undefined) Reflect.deleteProperty(Element.prototype, 'animate')
    else Object.defineProperty(Element.prototype, 'animate', originalAnimate)
  }
  const add = async (kind: 'echo' | 'user' | 'steering-echo' | 'steering', text = '你好',
    width = 60, height = 36, attachmentOnly = false, mount: HTMLElement = flow) => {
    const row = document.createElement('div')
    if (kind === 'echo' || kind === 'steering-echo') {
      row.setAttribute('data-submission-echo', '')
      if (kind === 'steering-echo') row.setAttribute('data-pending-steering', '')
    } else row.setAttribute('data-chat-flow-kind', kind)
    const attachment = document.createElement('div')
    attachment.setAttribute('data-message-attachments', '')
    row.append(attachment)
    let bubble: HTMLElement | undefined
    if (!attachmentOnly) {
      bubble = document.createElement('div')
      bubble.className = 'host_bubble'
      bubble.textContent = text
      bubble.style.borderTopLeftRadius = '20px'
      bubble.getBoundingClientRect = () => box(width, 770 - width, 120, height)
      row.append(bubble)
    }
    mount.append(row)
    await flushMutations()
    if (requestAnimationFrame === nativeFrame || vi.isFakeTimers()) {
      const painted = new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(40)
      await painted
    }
    return { row, bubble }
  }
  const send = (text = '你好') => {
    input.value = text
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }
  const depart = async (text = '你好', width = 60, height = 36) => {
    send(text)
    return add('user', text, width, height)
  }
  const finish = (index = 0) => {
    calls[index]!.animation.currentTime = Number(calls[index]!.options.duration)
    calls[index]!.animation.dispatchEvent(new Event('finish'))
  }
  return { scroll, flow, card, input, calls, dispose, add, send, depart, finish }
}
