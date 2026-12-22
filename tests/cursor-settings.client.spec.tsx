import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { DEFAULT_CURSOR_SETTINGS, resolveCursorSettings, type CursorSettingsView } from '../components/smooth-cursor/src/settings.ts'
import { createCursorSettingsApi, CursorSettingsController, type CursorSettingsApi } from '../components/smooth-cursor/src/client/settingsController.ts'
import { CursorSettingsPage, zh } from '../components/smooth-cursor/src/client/SettingsPage.tsx'

afterEach(cleanup)

function bench(writable = true) {
  const view: CursorSettingsView = { settings: { ...DEFAULT_CURSOR_SETTINGS }, writable }
  const api: CursorSettingsApi = {
    read: vi.fn(async () => view),
    write: vi.fn(async settings => ({ settings, writable })),
  }
  return { api, controller: new CursorSettingsController(api) }
}

describe('independent cursor configuration', () => {
  it('uses its own RPC namespace and rejects malformed server responses', async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, value: { settings: DEFAULT_CURSOR_SETTINGS, writable: true } })
    const api = createCursorSettingsApi({ rpc: { call } } as unknown as ConnectionHandle)
    await api.read()
    await api.write({ durationMs: 120, blink: false })
    expect(call.mock.calls).toEqual([
      ['/smooth-cursor', 'read', {}],
      ['/smooth-cursor', 'write', { durationMs: 120, blink: false }],
    ])
    call.mockResolvedValue({ ok: true, value: { settings: { durationMs: -1, blink: true }, writable: true } })
    await expect(api.read()).rejects.toThrow('Invalid smooth-cursor')
  })

  it('resolves volatile Host fields and preserves explicit zero and false', () => {
    expect(resolveCursorSettings({ durationMs: { get: () => 0 }, blink: { get: () => false } }))
      .toEqual({ durationMs: 0, blink: false })
    expect(resolveCursorSettings({ durationMs: NaN, blink: 'yes' })).toEqual(DEFAULT_CURSOR_SETTINGS)
  })

  it('persists only cursor preferences and keeps the controller current', async () => {
    const { api, controller } = bench()
    await controller.load()
    await controller.save({ durationMs: 120, blink: false })
    expect(api.write).toHaveBeenCalledExactlyOnceWith({ durationMs: 120, blink: false })
    expect(controller.getSnapshot()).toMatchObject({ saving: false, status: 'ready', settings: { durationMs: 120, blink: false } })
  })

  it('does not write while read-only or when values are invalid', async () => {
    const readOnly = bench(false)
    await readOnly.controller.load()
    await readOnly.controller.save({ durationMs: 10, blink: false })
    expect(readOnly.api.write).not.toHaveBeenCalled()
    const writable = bench()
    await writable.controller.load()
    for (const durationMs of [-1, 241, 1.5, NaN]) {
      await writable.controller.save({ durationMs, blink: true })
    }
    expect(writable.api.write).not.toHaveBeenCalled()
  })

  it('ignores a settings response after the component is disposed', async () => {
    let resolveRead!: (view: CursorSettingsView) => void
    const controller = new CursorSettingsController({
      read: () => new Promise(resolve => { resolveRead = resolve }),
      write: async settings => ({ settings, writable: true }),
    })
    const listener = vi.fn()
    controller.subscribe(listener)
    const pending = controller.load()
    controller.stop()
    listener.mockClear()
    resolveRead({ settings: { durationMs: 200, blink: false }, writable: true })
    await pending
    expect(listener).not.toHaveBeenCalled()
    expect(controller.getSnapshot().status).toBe('loading')
  })

  it('retains saved preferences and exposes a failed write for retry', async () => {
    const { api, controller } = bench()
    await controller.load()
    vi.mocked(api.write).mockRejectedValueOnce(new Error('write denied'))
    await controller.save({ durationMs: 30, blink: false })
    expect(controller.getSnapshot()).toMatchObject({ saving: false, settings: DEFAULT_CURSOR_SETTINGS })
    expect(controller.getSnapshot().error).toContain('write denied')
    await controller.save({ durationMs: 30, blink: false })
    expect(controller.getSnapshot().settings).toEqual({ durationMs: 30, blink: false })
  })

  it('renders separate duration and blink controls and saves their values', async () => {
    const { api, controller } = bench()
    await controller.load()
    render(<CursorSettingsPage controller={controller} t={key => zh[key]} view="page" />)
    fireEvent.change(screen.getByLabelText(zh.duration), { target: { value: '100' } })
    fireEvent.click(screen.getByLabelText(zh.blink))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
    expect(api.write).toHaveBeenCalledExactlyOnceWith({ durationMs: 100, blink: false })
  })

  it('rejects fractional animation durations in the settings UI', async () => {
    const { controller } = bench()
    await controller.load()
    render(<CursorSettingsPage controller={controller} t={key => zh[key]} />)
    fireEvent.change(screen.getByLabelText(zh.duration), { target: { value: '10.5' } })
    expect((screen.getByRole('button', { name: zh.save }) as HTMLButtonElement).disabled).toBe(true)
  })
})
