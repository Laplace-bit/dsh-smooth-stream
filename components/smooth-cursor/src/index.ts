import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import Schema from '@deepseek-ai/schemastery'
import { registerSettingsChannel } from '../../../shared/settings-channel.ts'
import { CURSOR_CHANNEL, CURSOR_ENTRY_ID, DEFAULT_CURSOR_SETTINGS, isCursorSettings, resolveCursorSettings, type CursorSettings } from './settings.ts'

export const name = 'dsh-smooth-cursor'
export type Config = CursorSettings
function volatileField<Input, Output>(schema: Schema<Input, Output>): Schema<Input, Output> {
  return (schema as unknown as { extra(key: string, value: unknown): Schema<Input, Output> }).extra('volatile', true)
}
export const Config: Schema<Config> = Schema.object({
  durationMs: volatileField(Schema.number().min(0).max(240).step(1).default(DEFAULT_CURSOR_SETTINGS.durationMs)),
  blink: volatileField(Schema.boolean().default(DEFAULT_CURSOR_SETTINGS.blink)),
})

interface SettingsForm {
  ns: string
  revision?: unknown
  value?: unknown
}

interface SettingsService {
  writable?: boolean
  describe(): SettingsForm[]
  update(ns: string, patch: CursorSettings, revision?: unknown): Promise<void>
}

export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings', 'webServer'], scope => {
    const settings = scope.get('settings') as unknown as SettingsService
    const form = (): SettingsForm | undefined => settings.describe?.().find(entry => entry.ns === CURSOR_ENTRY_ID)
    const view = () => {
      const current = form()
      const value = current?.value
      return {
        settings: resolveCursorSettings({
          ...resolveCursorSettings(config),
          ...(typeof value === 'object' && value !== null ? value : {}),
        }),
        writable: settings.writable !== false && current !== undefined,
      }
    }
    const handler: ConnectionRpcHandler = async (method, payload) => {
      if (method === 'read') return { ok: true, value: view() }
      if (method !== 'write' || !isCursorSettings(payload)) {
        return { ok: false, error: { code: 'settings-rejected', message: 'Invalid smooth-cursor settings', details: { ns: CURSOR_ENTRY_ID } } }
      }
      const current = form()
      if (settings.writable === false || current === undefined) {
        return { ok: false, error: { code: 'settings-rejected', message: 'Smooth-cursor settings are read-only', details: { ns: CURSOR_ENTRY_ID } } }
      }
      try {
        await settings.update(CURSOR_ENTRY_ID, { durationMs: payload.durationMs, blink: payload.blink }, current.revision)
        return { ok: true, value: view() }
      } catch (error) {
        return { ok: false, error: { code: 'settings-rejected', message: error instanceof Error ? error.message : String(error), details: { ns: CURSOR_ENTRY_ID } } }
      }
    }
    registerSettingsChannel(scope, CURSOR_CHANNEL, handler)
  })
}
