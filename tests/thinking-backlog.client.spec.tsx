import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { computeLiveBacklogStep, useSmoothStreamContent } from '../components/smooth-stream/src/client/useSmoothStreamContent.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('opts into bounded plain-text recovery without changing ordinary pacing', () => {
  expect(computeLiveBacklogStep(512, 1000 / 120, 0, 4000, 512).revealChars).toBe(0)
  const step = computeLiveBacklogStep(6000, 1000 / 120, 0, 4000, 512)
  expect(step.speedCps).toBeGreaterThan(600)
  expect(step.revealChars).toBeLessThanOrEqual(100)
  expect(step.revealChars).toBeGreaterThan(0)
})

it.each([60, 120])('bounds backlog during 60k-character thinking at %i Hz and 4000 cps', hz => {
  let now = 1000
  let id = 0
  const frames = new Map<number, FrameRequestCallback>()
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id })
  vi.stubGlobal('cancelAnimationFrame', (key: number) => { frames.delete(key) })
  let source = ''
  const { result, rerender, unmount } = renderHook(
    ({ text, done }) => useSmoothStreamContent(text, { enabled: true, inputComplete: done, maxLiveLagChars: 512 }),
    { initialProps: { text: source, done: false } },
  )
  const tick = () => {
    now += 1000 / hz
    const batch = [...frames.values()]
    frames.clear()
    act(() => { for (const callback of batch) callback(now) })
  }
  let maxLag = 0
  let maxStep = 0
  const totalFrames = hz * 15
  for (let frame = 0; frame < totalFrames; frame++) {
    if (frame % (hz / 10) === 0) {
      source += '思'.repeat(400)
      rerender({ text: source, done: false })
    }
    const before = result.current.length
    tick()
    maxStep = Math.max(maxStep, result.current.length - before)
    maxLag = Math.max(maxLag, source.length - result.current.length)
  }
  expect(source.length).toBe(60000)
  expect(maxLag).toBeLessThan(1500)
  expect(maxStep).toBeLessThanOrEqual(Math.ceil(12000 / hz) + 1)
  expect(source.length - result.current.length).toBeLessThan(900)
  rerender({ text: source, done: true })
  for (let i = 0; i < hz; i++) tick()
  expect(result.current).toBe(source)
  console.log('THINK_BACKLOG', { hz, inputCps:4000, chars:source.length, maxLag, maxStep })
  unmount()
  expect(frames.size).toBe(0)
})

it('resumes after immediate history and repeated queue compaction without dropping text', () => {
  let now=1000
  let id=0
  const frames=new Map<number, FrameRequestCallback>()
  vi.spyOn(performance,'now').mockImplementation(()=>now)
  vi.stubGlobal('requestAnimationFrame',(fn:FrameRequestCallback)=>{frames.set(++id,fn);return id})
  vi.stubGlobal('cancelAnimationFrame',(key:number)=>frames.delete(key))
  let text='历史🤔'.repeat(5000)
  const {result,rerender,unmount}=renderHook(
    ({text,enabled})=>useSmoothStreamContent(text,{enabled,maxLiveLagChars:512,inputComplete:true}),
    {initialProps:{text,enabled:false}},
  )
  expect(result.current).toBe(text)
  rerender({text,enabled:true})
  for(let round=0;round<3;round++) {
    text+='追加🤔'.repeat(2000)
    rerender({text,enabled:true})
    for(let i=0;i<180;i++) {
      now+=1000/120
      const batch=[...frames.values()];frames.clear()
      act(()=>{for(const fn of batch)fn(now)})
    }
    expect(result.current).toBe(text)
  }
  unmount()
  expect(frames.size).toBe(0)
})

it('preserves surrogate pairs and replacement edits during recovery', () => {
  let now=1000
  let id=0
  const frames=new Map<number, FrameRequestCallback>()
  vi.spyOn(performance,'now').mockImplementation(()=>now)
  vi.stubGlobal('requestAnimationFrame',(fn:FrameRequestCallback)=>{frames.set(++id,fn);return id})
  vi.stubGlobal('cancelAnimationFrame',(key:number)=>frames.delete(key))
  const text='思🤔'.repeat(2000)
  const {result,rerender,unmount}=renderHook(({text})=>useSmoothStreamContent(text,{maxLiveLagChars:512}),{initialProps:{text}})
  for(let i=0;i<120;i++){
    now+=1000/120
    const batch=[...frames.values()];frames.clear()
    act(()=>{for(const fn of batch)fn(now)})
    expect(result.current).not.toMatch(/[\uD800-\uDBFF]$/u)
  }
  rerender({text:'replacement🤔'})
  expect(result.current).toBe('replacement🤔')
  unmount()
})
