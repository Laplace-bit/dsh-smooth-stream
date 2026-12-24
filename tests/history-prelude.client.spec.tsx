import { expect, it, vi } from 'vitest'
import { installHistoryPrelude } from '../components/smooth-stream/src/client/historyPrelude.ts'

it('primes measured process groups only for the selected session and clears them on resize', () => {
  vi.stubGlobal('CSS', { escape: (key: string) => key })
  const prelude = installHistoryPrelude()
  const fixture = document.createElement('div')
  fixture.innerHTML = `
    <div data-sidebar-list-area>
      <div data-row-key="session:other" aria-selected="false"></div>
      <div data-row-key="session:known" aria-selected="false"><span></span></div>
    </div>
    <div data-conversation-session="known">
      <div data-chat-flow-key="group" data-step-process></div>
      <div data-chat-flow-key="text"></div>
    </div>`
  document.body.append(fixture)
  const style = document.querySelector<HTMLStyleElement>('style[data-plugin-css="dsh-smooth-output/history-group-sizes"]')!
  try {
    expect(style.dataset.plugin).toBe('dsh-smooth-output')
    const [group, text] = fixture.querySelectorAll<HTMLElement>('[data-chat-flow-key]')
    prelude.remember(group!, 128)
    prelude.remember(text!, 950)
    fixture.querySelector<HTMLElement>('[data-row-key]')!.click()
    expect(style.textContent).toBe('')
    fixture.querySelector('span')!.click()
    expect(style.textContent).toContain('[data-conversation-session="known"]')
    expect(style.textContent).toContain('auto 128px')
    expect(style.textContent).not.toContain('950px')
    window.dispatchEvent(new Event('resize'))
    fixture.querySelector('span')!.click()
    expect(style.textContent).toBe('')
  } finally {
    prelude.dispose()
    fixture.remove()
    vi.unstubAllGlobals()
  }
  expect(style.isConnected).toBe(false)
})
