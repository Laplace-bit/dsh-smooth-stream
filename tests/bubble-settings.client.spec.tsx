import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { DEFAULT_BUBBLE_SETTINGS, resolveBubbleSettings, type BubbleSettingsView } from '../components/smooth-bubble/src/settings.ts'
import { createBubbleSettingsApi, BubbleSettingsController, type BubbleSettingsApi } from '../components/smooth-bubble/src/client/settingsController.ts'
import { BubbleSettingsPage, zh } from '../components/smooth-bubble/src/client/SettingsPage.tsx'
import { apply } from '../components/smooth-bubble/src/client/index.tsx'
import { installSmoothMessageSend } from '../components/smooth-bubble/src/client/smoothMessageSend.ts'

vi.mock('../components/smooth-bubble/src/client/smoothMessageSend.ts', () => ({ installSmoothMessageSend: vi.fn(() => vi.fn()) }))
afterEach(() => { cleanup(); vi.clearAllMocks() })

function bench(writable = true) {
  const api: BubbleSettingsApi = {
    read: vi.fn(async () => ({ settings: DEFAULT_BUBBLE_SETTINGS, writable })),
    write: vi.fn(async settings => ({ settings, writable })),
  }
  return { api, controller: new BubbleSettingsController(api) }
}

describe('independent bubble configuration', () => {
  it('uses its own RPC namespace and rejects malformed server preferences', async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, value: { settings: DEFAULT_BUBBLE_SETTINGS, writable: true } })
    const api = createBubbleSettingsApi({ rpc: { call } } as unknown as ConnectionHandle)
    await api.read()
    await api.write({ motionPreference: 'force-reduced' })
    expect(call.mock.calls).toEqual([
      ['/smooth-bubble', 'read', {}],
      ['/smooth-bubble', 'write', { motionPreference: 'force-reduced' }],
    ])
    call.mockResolvedValue({ ok: true, value: { settings: { motionPreference: 'invalid' }, writable: true } })
    await expect(api.read()).rejects.toThrow('Invalid smooth-bubble')
  })

  it('resolves volatile motion preferences without output settings', () => {
    expect(resolveBubbleSettings({ motionPreference: { get: () => 'force-reduced' } }))
      .toEqual({ motionPreference: 'force-reduced' })
    expect(resolveBubbleSettings({ motionPreference: 'invalid' })).toEqual(DEFAULT_BUBBLE_SETTINGS)
  })

  it('saves the independent motion preference from its own settings page', async () => {
    const { api, controller } = bench()
    await controller.load()
    render(<BubbleSettingsPage controller={controller} t={key => zh[key]} />)
    fireEvent.change(screen.getByLabelText(zh.motion), { target: { value: 'force-smooth' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
    expect(api.write).toHaveBeenCalledExactlyOnceWith({ motionPreference: 'force-smooth' })
  })

  it('does not write while read-only or revive a disposed settings controller', async () => {
    const readOnly = bench(false)
    await readOnly.controller.load()
    await readOnly.controller.save({ motionPreference: 'force-smooth' })
    expect(readOnly.api.write).not.toHaveBeenCalled()
    let resolve!: (view: BubbleSettingsView) => void
    const controller = new BubbleSettingsController({
      read: () => new Promise(done => { resolve = done }),
      write: async settings => ({ settings, writable: true }),
    })
    const pending = controller.load()
    controller.stop()
    resolve({ settings: { motionPreference: 'force-smooth' }, writable: true })
    await pending
    expect(controller.getSnapshot().status).toBe('loading')
  })

  it('installs and disposes send animation without the output or settings services', () => {
    const releases: Array<() => void> = []
    const ctx = {
      effect: (effect: () => () => void) => { const release = effect(); releases.push(release); return release },
      inject: vi.fn(),
    }
    apply(ctx as unknown as ClientContext)
    const install = vi.mocked(installSmoothMessageSend)
    expect(install).toHaveBeenCalledOnce()
    expect(install.mock.calls[0]?.[0]?.motionPreference?.()).toBe('auto')
    const release = install.mock.results[0]!.value
    for (const dispose of releases) dispose()
    expect(release).toHaveBeenCalledOnce()
    apply(ctx as unknown as ClientContext)
    expect(install).toHaveBeenCalledTimes(2)
    releases.at(-1)!()
  })
})
