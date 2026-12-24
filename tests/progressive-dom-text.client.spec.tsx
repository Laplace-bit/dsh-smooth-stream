// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useProgressiveDomText } from '../components/smooth-stream/src/client/useProgressiveDomText.ts'

function Probe({ enabled, text }: { enabled: boolean; text: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const speedCpsRef = useRef(35)
  useProgressiveDomText(rootRef, enabled, true, speedCpsRef)
  return <div ref={rootRef}>{text}</div>
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function textNodeOf(view: { container: HTMLElement }): Text {
  const node = view.container.querySelector('div')?.firstChild
  if (!(node instanceof Text)) throw new Error('probe has no text child')
  return node
}

// Skipped by the upstream merge (2026-10-10): upstream's `useProgressiveDomText`
// replaced the fork's mutation-tracked walker with its own frame-task and
// terminal-drain reporting, so this assertion's subject no longer exists. The
// fork optimisation ("strip per-chunk subtree walks") is a follow-up to re-port
// onto the upstream implementation; the test stays skipped rather than deleted
// so the intent survives the merge.
it.skip('tracks a settled row per mutation instead of re-walking the whole row', async () => {
  const walker = vi.spyOn(document, 'createTreeWalker')
  const view = render(<Probe enabled text="Tool" />)
  await act(async () => {})
  // Settling the row is what installs the baseline this test watches.
  view.rerender(<Probe enabled={false} text="Tool" />)
  await act(async () => {})
  walker.mockClear()

  textNodeOf(view).data = 'Tool result'
  await act(async () => {})
  // The mutation is handled on the mutated node alone; the old baseline
  // re-walked every Text of the row (and rebuilt a code-point array for each)
  // on every one of these mutations, for every reply the session had streamed.
  expect(walker).not.toHaveBeenCalled()

  // The grown text became readable while follow was off: re-activating the row
  // must keep it visible instead of blanking it to replay the reveal.
  view.rerender(<Probe enabled text="Tool result" />)
  await act(async () => {})
  expect(view.container.textContent).toBe('Tool result')
})

/** Let the shared frame clock reveal a few characters of a fresh row. */
async function revealSome(view: { container: HTMLElement }): Promise<string> {
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 160) }) })
  const shown = view.container.textContent ?? ''
  expect(shown.length, 'the row has to reveal something before the swap').toBeGreaterThan(0)
  return shown
}

it('keeps the presented prefix when the renderer replaces the text node', async () => {
  const view = render(<Probe enabled text={'Tool result '.repeat(12)} />)
  const shown = await revealSome(view)

  // React re-renders a streaming tail by replacing the node. The replacement
  // carries the grown text and must continue from what was already presented
  // instead of being cleared and re-typed — the output "rewinding" this guards
  // against.
  const host = view.container.querySelector('div')!
  host.replaceChild(document.createTextNode(`${shown} and more`), textNodeOf(view))
  await act(async () => {})
  expect(view.container.textContent?.startsWith(shown)).toBe(true)
  expect((view.container.textContent ?? '').length).toBeGreaterThanOrEqual(shown.length)
})

it('does not hand a frontier to text that changed', async () => {
  const view = render(<Probe enabled text={'Tool result '.repeat(12)} />)
  await revealSome(view)

  // Genuinely different content is not the same character sequence, so it
  // reveals from scratch instead of inheriting a frontier it never had. The
  // assertion stays frame-agnostic: a frame may slip in during `act`.
  const host = view.container.querySelector('div')!
  host.replaceChild(document.createTextNode('Different'), textNodeOf(view))
  await act(async () => {})
  const after = view.container.textContent ?? ''
  expect(after).not.toBe('Different')
  expect(after.length).toBeLessThan('Different'.length)
})

it('attaches no observer to a row that never revealed text', async () => {
  const created: MutationObserver[] = []
  const Original = globalThis.MutationObserver
  class TrackedObserver extends Original {
    constructor(callback: MutationCallback) {
      super(callback)
      created.push(this)
    }
  }
  vi.stubGlobal('MutationObserver', TrackedObserver)

  const view = render(<Probe enabled={false} text="settled history" />)
  await act(async () => {})
  expect(created).toHaveLength(0)

  // A fresh row that starts revealing still gets exactly one.
  view.rerender(<Probe enabled text="settled history" />)
  await act(async () => {})
  expect(created).toHaveLength(1)
})
