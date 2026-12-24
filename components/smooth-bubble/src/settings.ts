export const BUBBLE_ENTRY_ID = 'smooth-bubble'
export const BUBBLE_CHANNEL = '/smooth-bubble'

export type BubbleMotionPreference = 'auto' | 'force-smooth' | 'force-reduced'

export interface BubbleSettings {
  motionPreference: BubbleMotionPreference
}

export interface BubbleSettingsView {
  settings: BubbleSettings
  writable: boolean
  diagnosticsEnabled?: boolean
}

export const DEFAULT_BUBBLE_SETTINGS: BubbleSettings = { motionPreference: 'auto' }

export function isBubbleMotionPreference(value: unknown): value is BubbleMotionPreference {
  return value === 'auto' || value === 'force-smooth' || value === 'force-reduced'
}

export function resolveBubbleSettings(value: unknown): BubbleSettings {
  const values = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  const field = values.motionPreference
  const preference = typeof field === 'object' && field !== null && typeof Reflect.get(field, 'get') === 'function'
    ? (field as { get(): unknown }).get() : field
  return { motionPreference: isBubbleMotionPreference(preference) ? preference : DEFAULT_BUBBLE_SETTINGS.motionPreference }
}

export function isBubbleSettings(value: unknown): value is BubbleSettings {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && isBubbleMotionPreference((value as Partial<BubbleSettings>).motionPreference)
}
