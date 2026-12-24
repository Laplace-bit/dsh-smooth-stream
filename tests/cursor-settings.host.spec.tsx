import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../components/smooth-cursor/src/index.ts'
import { DEFAULT_CURSOR_SETTINGS } from '../components/smooth-cursor/src/settings.ts'

function mount(writable = true) {
  let value = { ...DEFAULT_CURSOR_SETTINGS }
  const release = vi.fn()
  const update = vi.fn(async (_namespace: string, patch: typeof value, _revision: unknown) => { value = patch })
  let handler!: ConnectionRpcHandler
  let registeredChannel = ''
  let dispose!: () => void
  const settings = {
    writable,
    describe: () => [{ ns: 'smooth-cursor', revision: 7, value }],
    update,
  }
  const context = {
    inject: (_services: string[], callback: (scope: Context) => void) => callback(context as unknown as Context),
    effect: (callback: () => () => void) => { dispose = callback(); return dispose },
    get: (name: string) => name === 'settings' ? settings : name === 'connection' ? {
      rpc: { handle: (channel: string, callback: ConnectionRpcHandler) => {
        registeredChannel = channel
        handler = callback
        return release
      } },
    } : undefined,
  }
  apply(context as unknown as Context, { ...DEFAULT_CURSOR_SETTINGS })
  return {
    update, release, dispose, registeredChannel,
    call: (method: string, payload: unknown = {}) => handler(method, payload, new AbortController().signal),
  }
}

describe('cursor Host settings isolation', () => {
  it('registers and tears down only its own channel', async () => {
    const host = mount()
    expect(host.registeredChannel).toBe('/smooth-cursor')
    expect(await host.call('read')).toEqual({ ok: true, value: { settings: DEFAULT_CURSOR_SETTINGS, writable: true } })
    host.dispose()
    expect(host.release).toHaveBeenCalledOnce()
  })

  it('writes only the cursor form with its current revision', async () => {
    const host = mount()
    const settings = { durationMs: 100, blink: false }
    expect(await host.call('write', settings)).toEqual({ ok: true, value: { settings, writable: true } })
    expect(host.update).toHaveBeenCalledExactlyOnceWith('smooth-cursor', settings, 7)
  })

  it('rejects read-only writes and invalid payloads', async () => {
    const readOnly = mount(false)
    expect(await readOnly.call('write', DEFAULT_CURSOR_SETTINGS)).toMatchObject({ ok: false })
    expect(readOnly.update).not.toHaveBeenCalled()
    const writable = mount()
    for (const payload of [{ durationMs: 241, blink: true }, { durationMs: 10 }, null]) {
      expect(await writable.call('write', payload)).toMatchObject({ ok: false })
    }
    expect(writable.update).not.toHaveBeenCalled()
  })

  it('exposes bounded editable fields to the native settings form', () => {
    expect(Config()).toEqual(DEFAULT_CURSOR_SETTINGS)
    expect(() => Config({ durationMs: 241, blink: true })).toThrow()
    expect(Config.dict?.durationMs?.meta).toMatchObject({ volatile: true })
    expect(Config.dict?.blink?.meta).toMatchObject({ volatile: true })
  })
})
