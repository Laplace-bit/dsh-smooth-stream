import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../components/smooth-bubble/src/index.ts'
import { DEFAULT_BUBBLE_SETTINGS } from '../components/smooth-bubble/src/settings.ts'

function mount(writable = true) {
  let value = { ...DEFAULT_BUBBLE_SETTINGS }
  const release = vi.fn()
  const update = vi.fn(async (_namespace: string, patch: typeof value, _revision: unknown) => { value = patch })
  let handler!: ConnectionRpcHandler
  let registeredChannel = ''
  let dispose!: () => void
  const settings = {
    writable,
    describe: () => [{ ns: 'smooth-bubble', revision: 7, value }],
    update,
  }
  const context = {
    inject: (_services: string[], callback: (scope: Context) => void) => callback(context as unknown as Context),
    effect: (callback: () => () => void) => { dispose = callback(); return dispose },
    provide: vi.fn(),
    get: (name: string) => name === 'settings' ? settings : name === 'connection' ? {
      rpc: { handle: (channel: string, callback: ConnectionRpcHandler) => {
        registeredChannel = channel
        handler = callback
        return release
      } },
    } : undefined,
  }
  apply(context as unknown as Context, { ...DEFAULT_BUBBLE_SETTINGS })
  return {
    update, release, dispose, registeredChannel,
    call: (method: string, payload: unknown = {}) => handler(method, payload, new AbortController().signal),
  }
}

describe('bubble Host settings isolation', () => {
  it('does not expose the retired background collection methods', async () => {
    const host = mount()
    for (const method of ['runtime.write', 'performance.write', 'performance.read']) {
      expect(await host.call(method)).toMatchObject({ ok: false })
    }
    expect(host.update).not.toHaveBeenCalled()
    host.dispose()
  })

  it('registers and tears down only its own channel', async () => {
    const host = mount()
    expect(host.registeredChannel).toBe('/smooth-bubble')
    expect(await host.call('read')).toEqual({ ok: true, value: { settings: DEFAULT_BUBBLE_SETTINGS, writable: true, diagnosticsEnabled: false } })
    host.dispose()
    expect(host.release).toHaveBeenCalledOnce()
  })

  it('writes only the bubble form with its current revision', async () => {
    const host = mount()
    const settings = { motionPreference: 'force-smooth' as const }
    expect(await host.call('write', settings)).toEqual({ ok: true, value: { settings, writable: true, diagnosticsEnabled: false } })
    expect(host.update).toHaveBeenCalledExactlyOnceWith('smooth-bubble', settings, 7)
  })

  it('rejects read-only writes and invalid payloads', async () => {
    const readOnly = mount(false)
    expect(await readOnly.call('write', DEFAULT_BUBBLE_SETTINGS)).toMatchObject({ ok: false })
    expect(readOnly.update).not.toHaveBeenCalled()
    const writable = mount()
    for (const payload of [{ motionPreference: 'invalid' }, {}, null]) {
      expect(await writable.call('write', payload)).toMatchObject({ ok: false })
    }
    expect(writable.update).not.toHaveBeenCalled()
  })

  it('exposes an independent editable motion preference to the native settings form', () => {
    expect(Config()).toEqual({ ...DEFAULT_BUBBLE_SETTINGS, diagnosticsEnabled: false })
    expect(() => Reflect.apply(Config, undefined, [{ motionPreference: 'invalid' }])).toThrow()
    expect(Config.dict?.motionPreference?.meta).toMatchObject({ volatile: true })
  })
})
