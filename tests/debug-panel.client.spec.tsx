import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '../components/smooth-stream/src/client/clientStore.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DebugPanel, type DebugPanelProps } from '../components/smooth-stream/src/client/DebugPanel.tsx'
import { debugRuntime, type DebugPanelFace, type DebugRuntimeState } from '../components/smooth-stream/src/client/debugRuntime.ts'
import { en } from '../components/smooth-stream/src/client/locales.ts'
import { DEFAULT_STREAM_DEBUG_TUNING } from '../components/smooth-stream/src/settings.ts'

afterEach(() => {
  cleanup()
  debugRuntime.resetRuntime()
  vi.restoreAllMocks()
})

function state(overrides: Partial<DebugRuntimeState> = {}): DebugRuntimeState {
  return {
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
      streamBacklog: 18,
      streamSpeedCps: 146,
      streamTargetChars: 240,
      streamDisplayedChars: 222,
      followActive: true,
      followLagPx: 12.5,
      followVelocityPxPerSec: 84,
      followReservePx: 20,
      followCapacityPx: 42,
      followRevealScale: 0.86,
      followFollowing: true,
      followConstrained: false,
      followTerminalPhase: 'terminal-drain',
      followRunwayPx: 72,
      followTerminalBudgetPx: 48,
      followBaselineShiftPx: 24,
      followAnchorDeltaPx: 0,
      followRemainingRevealChars: 18,
      scrollTop: 840,
      scrollHeight: 1400,
      clientHeight: 560,
      lastUpdatedMs: 100,
    },
    ...overrides,
  }
}

function setup(overrides: Partial<DebugRuntimeState> = {}) {
  const store = createSnapshotStore(state(overrides))
  const face: DebugPanelFace = {
    hooks: { debugRuntime: store },
    edit: vi.fn(),
    save: vi.fn(),
    discard: vi.fn(),
    reset: vi.fn(),
  }
  const props = {
    ...face,
    t: (key: keyof typeof en) => en[key],
    useDebugRuntime: (selector: (snapshot: DebugRuntimeState) => unknown) => selector(store.getSnapshot()),
  } as unknown as DebugPanelProps
  const view = render(<DebugPanel {...props} />)
  return {
    face,
    view,
    setState: (next: Partial<DebugRuntimeState>) => {
      store.set({ ...store.getSnapshot(), ...next })
      view.rerender(<DebugPanel {...props} />)
    },
  }
}

describe('render diagnostics panel', () => {
  it('ignores legacy collection requests while the render panel is disabled', () => {
    debugRuntime.syncSettings({
      available: true,
      enabled: false,
      collecting: true,
      writable: true,
      dirty: false,
      status: 'ready',
      tuning: { ...DEFAULT_STREAM_DEBUG_TUNING, revealScale: 2 },
    })
    debugRuntime.reportFrame(350, 1000)
    debugRuntime.reportFrame(8, 1008)
    debugRuntime.reportFrame(8, 1008) // Several active renderers share one clock.
    debugRuntime.reportFps(28, 35.7, true)
    expect(debugRuntime.isEnabled()).toBe(false)
    expect(debugRuntime.activeTuning()).toEqual(DEFAULT_STREAM_DEBUG_TUNING)
    expect(debugRuntime.diagnosticsSnapshot()).toMatchObject({
      collecting: false,
      panelVisible: false,
      metrics: { fps: null },
      frames: [],
      summary: { samples: 0, maxFrameMs: null },
    })
    setup({ enabled: false, collecting: true })
    expect(screen.queryByRole('complementary', { name: en.debugPanelTitle })).toBeNull()
    debugRuntime.edit({ debugEnabled: true })
    debugRuntime.reportFrame(8, 1016)
    expect(debugRuntime.diagnosticsSnapshot().summary.samples).toBe(1)
    debugRuntime.edit({ debugEnabled: false })
    expect(debugRuntime.diagnosticsSnapshot().summary.samples).toBe(0)
    expect(debugRuntime.isEnabled()).toBe(false)
  })

  it('bounds local history during manual debugging without a global probe', () => {
    debugRuntime.syncSettings({ enabled: true, writable: false, dirty: false, status: 'ready' })
    for (let index = 0; index < 4100; index++) debugRuntime.reportFrame(8, index + 1)
    const snapshot = debugRuntime.diagnosticsSnapshot()
    expect(snapshot.frames).toHaveLength(4096)
    expect(snapshot.frames[0]?.atMs).toBe(5)
    debugRuntime.clearFps()
    expect(debugRuntime.diagnosticsSnapshot().summary.samples).toBe(4096)
    expect(globalThis).not.toHaveProperty('__DSH_SMOOTH_STREAM_DIAGNOSTICS__')
  })

  it('clears stale measurements whenever diagnostics are toggled or a source stops', () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000)
    debugRuntime.syncSettings({
      enabled: true,
      writable: true,
      dirty: false,
      status: 'ready',
      tuning: DEFAULT_STREAM_DEBUG_TUNING,
    })
    const metric = {
      backlog: 24,
      speedCps: 180,
      targetChars: 120,
      displayedChars: 96,
      active: true,
      producerComplete: false,
    }

    debugRuntime.reportStream('reply', metric)
    expect(debugRuntime.getSnapshot().metrics).toMatchObject({ streamActive: true, streamBacklog: 24 })

    // Removal must publish immediately even inside the normal 80ms throttle.
    debugRuntime.reportStream('reply', null)
    expect(debugRuntime.getSnapshot().metrics).toMatchObject({ streamActive: false, streamBacklog: 0 })

    debugRuntime.reportStream('reply', metric)
    debugRuntime.edit({ debugEnabled: false })
    debugRuntime.edit({ debugEnabled: true })
    expect(debugRuntime.getSnapshot().metrics).toMatchObject({
      streamActive: false,
      streamBacklog: 0,
      lastUpdatedMs: null,
    })

    debugRuntime.reportFps(28, 35.7, true)
    debugRuntime.clearFps()
    expect(debugRuntime.getSnapshot().metrics).toMatchObject({
      fps: null,
      frameMs: null,
      fpsDegraded: false,
    })
  })

  it('shows live stream and follow measurements in the chat-side panel', () => {
    setup()

    expect(screen.getByRole('complementary', { name: en.debugPanelTitle })).toBeTruthy()
    expect(screen.getByText('58')).toBeTruthy()
    expect(screen.getByText('18')).toBeTruthy()
    expect(screen.getByText('222 / 240')).toBeTruthy()
    expect(screen.getByText(en.debugFollowing)).toBeTruthy()
  })

  it('does not expose diagnostics when the Host lacks the debug RPC', () => {
    setup({ available: false, enabled: false })

    expect(screen.queryByRole('complementary', { name: en.debugPanelTitle })).toBeNull()
    expect(screen.queryByRole('button', { name: en.debugPanelToggle })).toBeNull()
  })

  it('edits tuning live and exposes save, discard, and reset actions', () => {
    const { face } = setup({ dirty: true })
    const revealSlider = screen.getByRole('slider', { name: en.debugRevealMultiplier })

    fireEvent.change(revealSlider, { target: { value: '1.5' } })
    expect(face.edit).toHaveBeenCalledWith({
      debugTuning: { ...DEFAULT_STREAM_DEBUG_TUNING, revealScale: 1.5 },
    })

    fireEvent.click(screen.getByRole('button', { name: en.debugReset }))
    fireEvent.click(screen.getByRole('button', { name: en.debugDiscard }))
    fireEvent.click(screen.getByRole('button', { name: en.debugSave }))
    expect(face.reset).toHaveBeenCalledOnce()
    expect(face.discard).toHaveBeenCalledOnce()
    expect(face.save).toHaveBeenCalledOnce()
  })

  it('explains each tuning control and disables diagnostics when the panel is closed', async () => {
    const { face, setState } = setup()
    const info = screen.getAllByRole('button', { name: en.debugRevealMultiplier })[0]
    if (info === undefined) throw new Error('reveal multiplier info button was not rendered')
    // Browser mouse hover emits both events; Harness generations use either.
    fireEvent.pointerEnter(info, { pointerType: 'mouse' })
    fireEvent.mouseEnter(info)
    expect((await screen.findByRole('tooltip', { hidden: true })).textContent).toContain(en.debugTipRevealMultiplier)

    fireEvent.click(screen.getByRole('button', { name: en.debugPanelClose }))
    expect(face.edit).toHaveBeenCalledWith({ debugEnabled: false })
    expect(face.save).toHaveBeenCalledOnce()
    setState({ enabled: false })
    expect(screen.queryByRole('complementary', { name: en.debugPanelTitle })).toBeNull()
    expect(screen.queryByRole('button', { name: en.debugPanelToggle })).toBeNull()
  })

  it('removes the panel trigger when diagnostics are disabled', () => {
    const { setState } = setup()
    fireEvent.click(screen.getByRole('button', { name: en.debugPanelClose }))
    setState({ enabled: false })
    expect(screen.queryByRole('complementary', { name: en.debugPanelTitle })).toBeNull()
    expect(screen.queryByRole('button', { name: en.debugPanelToggle })).toBeNull()
  })

  it('disables close while settings are temporarily unwritable', () => {
    const { face } = setup({ writable: false })
    const close = screen.getByRole('button', { name: en.debugPanelClose })

    expect(close.getAttribute('disabled')).not.toBeNull()
    fireEvent.click(close)

    expect(face.edit).not.toHaveBeenCalled()
    expect(face.save).not.toHaveBeenCalled()
    expect(screen.getByRole('complementary', { name: en.debugPanelTitle })).toBeTruthy()
  })

  it('does not render a trigger when diagnostics are disabled', () => {
    const { face } = setup({ enabled: false })
    expect(face.edit).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: en.debugPanelToggle })).toBeNull()
  })
})
