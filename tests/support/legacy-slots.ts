/**
 * Read access to slots the pinned 0.2.x typings no longer declare.
 *
 * The plugin keeps a 0.1.x registration for `settings.plugin.item`; the specs
 * assert it directly against the real registry, so the slot name is reached
 * structurally instead of widening the whole `SlotMap`.
 */

import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'

/** One registered entry as the specs inspect it. */
export interface LegacySlotEntry {
  readonly options: Record<string, unknown>
  readonly component?: unknown
  readonly inject?: () => unknown
}

/**
 * List one slot's entries by name.
 * @param slots - live slot registry.
 * @param name - slot key, including keys older kernels declared.
 * @returns the registered entries.
 */
export function legacyEntries(slots: SlotRegistry, name: string): LegacySlotEntry[] {
  return (slots.entries as unknown as (slot: string) => LegacySlotEntry[])(name)
}
