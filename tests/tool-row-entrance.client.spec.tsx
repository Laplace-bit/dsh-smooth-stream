import { expect, it, vi } from 'vitest'
import { installToolRowEntrance } from '../components/smooth-stream/src/client/toolRowEntrance.ts'

it.each(['write', 'pwsh', 'read'])('keeps the measured layout for a single %s row', async tool => {
  const port = document.createElement('div')
  port.dataset.conversationScroll = ''
  port.innerHTML = '<div data-chat-running></div>'
  document.body.append(port)
  const stop = installToolRowEntrance(() => true)
  try {
    const row = document.createElement('div')
    row.dataset.chatFlowKind = 'tool-call'
    row.dataset.tool = tool
    row.style.marginTop = '4px'
    row.getBoundingClientRect = () => new DOMRect(0, 0, 400, 24)
    const cancel = vi.fn()
    const animate = vi.fn(() => ({ cancel }) as unknown as Animation)
    row.animate = animate
    const scroll = vi.spyOn(port, 'scrollTop', 'set')
    port.append(row)
    await Promise.resolve()
    expect(animate).toHaveBeenCalledExactlyOnceWith([
      { clipPath: 'inset(0 0 100% 0)', opacity: 0 },
      { clipPath: 'inset(0 0 0% 0)', opacity: 1 },
    ], expect.objectContaining({ duration: 280 }))
    expect(row.style.marginTop).toBe('4px')
    expect(scroll).not.toHaveBeenCalled()
    stop()
    expect(cancel).toHaveBeenCalledOnce()
  } finally {
    stop()
    port.remove()
    vi.restoreAllMocks()
  }
})

it('keeps native geometry for grouped and staggered tool reads without overriding scroll position', async () => {
  const port = document.createElement('div')
  port.dataset.conversationScroll = ''
  port.innerHTML = '<div data-chat-running></div>'
  document.body.append(port)
  const stop = installToolRowEntrance(() => true)
  const frames: Keyframe[][] = []
  const makeRow = () => {
    const row = document.createElement('div')
    row.dataset.chatFlowKind = 'tool-call'
    row.getBoundingClientRect = () => new DOMRect(0, 0, 400, 24)
    row.animate = keyframes => {
      frames.push(keyframes as Keyframe[])
      return { cancel: vi.fn() } as unknown as Animation
    }
    return row
  }
  try {
    const group = document.createElement('div')
    group.dataset.chatGroupKey = 'batch'
    group.append(makeRow(), makeRow(), makeRow())
    port.append(group)
    await Promise.resolve()
    port.scrollTop = 123
    group.append(makeRow())
    await Promise.resolve()
    expect(port.scrollTop).toBe(123)
    expect(frames).toHaveLength(4)
    for (const frame of frames.flat()) {
      expect(frame.clipPath).toBeDefined()
      expect(frame.maxHeight).toBeUndefined()
      expect(frame.marginTop).toBeUndefined()
    }
  } finally {
    stop()
    port.remove()
  }
})
