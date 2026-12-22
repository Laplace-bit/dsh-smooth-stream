import * as cordis from '@deepseek-ai/cordis'
import * as slots from '@deepseek-ai/dsh-client-ui-slots'
import { loadClientBundle } from './client-bundle.ts'

/**
 * The audit graph only needs `createSnapshotStore`; this mirror keeps
 * the same shape (zustand-style snapshot store with an immer-style mutable
 * draft) without per-update deep clones, so reportStream's per-frame writes
 * do not distort frame timing.
 */
export interface SnapshotStoreLike<T> {
  getSnapshot(): T
  subscribe(listener: (state: T) => void): () => void
  update(mutator: (draft: T) => void): void
  set(next: T): void
}

export function createSnapshotStore<T extends object>(init: T): SnapshotStoreLike<T> {
  let state = init
  const listeners = new Set<(state: T) => void>()
  return {
    getSnapshot: () => state,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update: mutator => {
      const draft = Object.create(
        Object.getPrototypeOf(state),
        Object.getOwnPropertyDescriptors(state),
      ) as T
      mutator(draft)
      state = draft
      for (const listener of [...listeners]) listener(state)
    },
    set: next => {
      state = next
      for (const listener of [...listeners]) listener(state)
    },
  }
}

export const { SlotRegistry } = loadClientBundle<typeof import('@deepseek-ai/dsh-client-runtime/client')>(
  '@deepseek-ai/dsh-client-runtime',
  { '@deepseek-ai/cordis': cordis, '@deepseek-ai/dsh-client-ui-slots': slots },
)
