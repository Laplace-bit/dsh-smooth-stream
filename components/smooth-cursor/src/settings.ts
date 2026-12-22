export const CURSOR_ENTRY_ID = 'smooth-cursor'
export const CURSOR_CHANNEL = '/smooth-cursor'

export interface CursorSettings {
  durationMs: number
  blink: boolean
}

export interface CursorSettingsView {
  settings: CursorSettings
  writable: boolean
}

export const DEFAULT_CURSOR_SETTINGS: CursorSettings = { durationMs: 80, blink: true }

export function resolveCursorSettings(value: unknown): CursorSettings {
  const values = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  const read = (key: string): unknown => {
    const field = values[key]
    return typeof field === 'object' && field !== null && typeof Reflect.get(field, 'get') === 'function'
      ? (field as { get(): unknown }).get() : field
  }
  const durationMs = read('durationMs')
  const blink = read('blink')
  return {
    durationMs: typeof durationMs === 'number' && Number.isInteger(durationMs) && durationMs >= 0 && durationMs <= 240
      ? durationMs : DEFAULT_CURSOR_SETTINGS.durationMs,
    blink: typeof blink === 'boolean' ? blink : DEFAULT_CURSOR_SETTINGS.blink,
  }
}

export function isCursorSettings(value: unknown): value is CursorSettings {
  if (typeof value !== 'object' || value === null) return false
  const settings = value as Partial<CursorSettings>
  return typeof settings.durationMs === 'number' && Number.isInteger(settings.durationMs)
    && settings.durationMs >= 0 && settings.durationMs <= 240 && typeof settings.blink === 'boolean'
}
