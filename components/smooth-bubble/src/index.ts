import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import Schema from '@deepseek-ai/schemastery'
import { registerSettingsChannel } from '../../../shared/settings-channel.ts'
import { BUBBLE_CHANNEL, BUBBLE_ENTRY_ID, DEFAULT_BUBBLE_SETTINGS, isBubbleSettings, resolveBubbleSettings, type BubbleSettings } from './settings.ts'

export const name = 'dsh-smooth-bubble'
export type Config = BubbleSettings & { diagnosticsEnabled?: boolean }
function volatileField<Input, Output>(schema: Schema<Input, Output>): Schema<Input, Output> {
  return (schema as unknown as { extra(key: string, value: unknown): Schema<Input, Output> }).extra('volatile', true)
}
export const Config: Schema<Config> = Schema.object({
  diagnosticsEnabled: volatileField(Schema.boolean().default(false)),
  motionPreference: volatileField(Schema.union([
    Schema.const('auto'), Schema.const('force-smooth'), Schema.const('force-reduced'),
  ] as const).default(DEFAULT_BUBBLE_SETTINGS.motionPreference)),
})

interface SettingsForm {
  ns: string
  revision?: unknown
  value?: unknown
}

interface SettingsService {
  writable?: boolean
  describe(): SettingsForm[]
  update(ns: string, patch: BubbleSettings, revision?: unknown): Promise<void>
}

export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings', 'webServer'], scope => {
    const settings = scope.get('settings') as unknown as SettingsService
    const form = (): SettingsForm | undefined => settings.describe?.().find(entry => entry.ns === BUBBLE_ENTRY_ID)
    const view = () => {
      const current = form()
      const value = current?.value
      return {
        settings: resolveBubbleSettings({
          ...resolveBubbleSettings(config),
          ...(typeof value === 'object' && value !== null ? value : {}),
        }),
        writable: settings.writable !== false && current !== undefined,
        diagnosticsEnabled: false,
      }
    }
    const handler: ConnectionRpcHandler = async (method, payload) => {
      if (method === 'read') return { ok: true, value: view() }
      if (method !== 'write' || !isBubbleSettings(payload)) {
        return { ok: false, error: { code: 'settings-rejected', message: 'Invalid smooth-bubble settings', details: { ns: BUBBLE_ENTRY_ID } } }
      }
      const current = form()
      if (settings.writable === false || current === undefined) {
        return { ok: false, error: { code: 'settings-rejected', message: 'Smooth-bubble settings are read-only', details: { ns: BUBBLE_ENTRY_ID } } }
      }
      try {
        await settings.update(BUBBLE_ENTRY_ID, { motionPreference: payload.motionPreference }, current.revision)
        return { ok: true, value: view() }
      } catch (error) {
        return { ok: false, error: { code: 'settings-rejected', message: error instanceof Error ? error.message : String(error), details: { ns: BUBBLE_ENTRY_ID } } }
      }
    }
    registerSettingsChannel(scope, BUBBLE_CHANNEL, handler)
  })
}
