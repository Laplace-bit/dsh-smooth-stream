import { cleanup, render, screen } from '@testing-library/react'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TypewriterAssistantNodeView } from '../components/smooth-stream/src/client/TypewriterAssistantNodeView.tsx'
import { DebugPanel, type DebugPanelProps } from '../components/smooth-stream/src/client/DebugPanel.tsx'
import { createSnapshotStore } from '../components/smooth-stream/src/client/clientStore.ts'
import { debugRuntime } from '../components/smooth-stream/src/client/debugRuntime.ts'
import { en } from '../components/smooth-stream/src/client/locales.ts'
import { DEFAULT_STREAM_DEBUG_TUNING } from '../components/smooth-stream/src/settings.ts'

/**
 * The primitives module is mocked into the shape a renamed generation serves:
 * every fixed-size icon export (`IconThinkOutline14`, `IconCloseOutline16`, …)
 * is gone and only the `…Regular` family exists — exactly what DSH
 * 0.1.7-alpha.2 ships. Five panel-only artwork names are additionally
 * withheld, which is the "no generation provides it" case the resolver's
 * inline fallback exists for.
 *
 * Regression this suite pins: the plugin used to import the fixed-size names
 * statically, so on that generation every icon was `undefined`, rendering the
 * Think row threw React #130, and the slot machinery retired the crashed entry
 * — the stream engine fell back to the shipped renderer for the rest of the
 * page's life and the Think block stopped auto-expanding.
 */
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const table: Record<string, unknown> = { ...actual }
  for (const key of Object.keys(table)) {
    const renamed = /^Icon(.+?)Outline(?:14|16)$/.exec(key)
    if (renamed === null) continue
    delete table[key]
    table[`Icon${renamed[1]}OutlineRegular`] = actual[key]
  }
  for (const withheld of [
    'IconRefreshOutlineRegular',
    'IconCloseOutlineRegular',
    'IconCodeOutlineRegular',
    'IconCopyOutlineRegular',
    'IconQuestionOutlineRegular',
  ]) delete table[withheld]
  // Vitest throws on an absent mocked export; real namespace lookups return undefined.
  return new Proxy(table, {
    has: (target, key) => (typeof key === 'string' && key.startsWith('Icon')) || Reflect.has(target, key),
  })
})

afterEach(() => {
  cleanup()
  debugRuntime.resetRuntime()
  vi.restoreAllMocks()
})

type AssistantProps = Parameters<typeof TypewriterAssistantNodeView>[0]

function assistant(status: 'running' | 'settled', blocks: unknown[]): AssistantProps {
  return {
    node: {
      kind: 'assistant-step',
      location: { kind: 'unresolved' },
      data: { status, blocks, turn: 1, step: 1, time: 0 },
    },
    useTurnData: () => undefined,
    openFile: () => {},
    fileMentions: () => undefined,
    t: (key: string) => key,
  } as unknown as AssistantProps
}

describe('icon resolution across harness generations', () => {
  it('renders the plugin Think disclosure when only the renamed icon family exists', () => {
    const view = render(
      <TypewriterAssistantNodeView {...assistant('running', [{ kind: 'reasoning', text: '第一步\n第二步' }])} />,
    )
    const row = view.container.querySelector('[data-variant="think"] [data-disclosure-row]')
    expect(row).not.toBeNull()
    // The plugin's own disclosure body (the shipped row never renders one)
    // proves the takeover entry rendered instead of abdicating.
    expect(view.container.querySelector('[data-disclosure-content]')).not.toBeNull()
    expect(row?.getAttribute('aria-expanded')).toBe('true')
    expect(row?.querySelector('svg')).not.toBeNull()
  })

  it('draws inline fallback artwork when no generation provides an icon', () => {
    const store = createSnapshotStore({
      available: true,
      enabled: true,
      writable: true,
      dirty: false,
      status: 'ready',
      tuning: DEFAULT_STREAM_DEBUG_TUNING,
      metrics: {
        fps: 58,
        frameMs: 17.2,
        fpsDegraded: false,
        streamActive: true,
        streamBacklog: 0,
        streamSpeedCps: 80,
        streamTargetChars: 100,
        streamDisplayedChars: 90,
        followActive: false,
        followLagPx: 0,
        followVelocityPxPerSec: 0,
        followReservePx: 0,
        followCapacityPx: 0,
        followRevealScale: 1,
        followFollowing: true,
        followConstrained: false,
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 100,
        lastUpdatedMs: 0,
      },
    })
    const props = {
      hooks: { debugRuntime: store },
      edit: vi.fn(),
      save: vi.fn(),
      discard: vi.fn(),
      reset: vi.fn(),
      t: (key: keyof typeof en) => en[key],
      useDebugRuntime: (selector: (snapshot: never) => unknown) => selector(store.getSnapshot() as never),
    }
    const view = render(<DebugPanel {...(props as unknown as DebugPanelProps)} />)
    // The copy action keeps its affordance: artwork comes from the resolver's
    // own paths because the module exports none of the icons it asks for. The
    // panel is portaled out of the render container, so query the document.
    expect(view).toBeTruthy()
    const button = screen.getByRole('button', { name: en.debugCopy })
    expect(button.querySelector('svg')).not.toBeNull()
  })

  it('keeps every icon behind the resolver module', () => {
    const directory = join(process.cwd(), 'components/smooth-stream/src/client')
    const offenders: string[] = []
    for (const file of readdirSync(directory)) {
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
      const source = readFileSync(join(directory, file), 'utf8')
      const imports = /import\s*\{([^}]*)\}\s*from\s*'@deepseek-ai\/dsh-client-ui-primitives'/g
      for (const match of source.matchAll(imports)) {
        for (const name of (match[1] ?? '').split(',')) {
          if (/^\s*Icon[A-Za-z0-9]+\s*$/.test(name)) offenders.push(`${file}: ${name.trim()}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
