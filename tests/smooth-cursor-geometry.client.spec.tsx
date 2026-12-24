import { afterEach, expect, it, vi } from 'vitest'
import { disposeCursorGeometry, measurePosition } from '../components/smooth-cursor/src/client/smoothCursorGeometry.ts'
import { glyphSampleFor } from '../components/smooth-cursor/src/client/smoothCursorMetrics.ts'

const fieldBox = { left: 100, top: 200, right: 500, bottom: 300, width: 400, height: 100 } as DOMRect

it.each(['input', 'textarea'] as const)('measures the active selection end and left border for %s without changing selection', tag => {
  const field = document.createElement(tag)
  field.value = 'abcdef'
  field.style.cssText = 'font-size:16px;line-height:24px;padding-left:7px;border-left:3px solid black'
  document.body.append(field)
  Object.defineProperty(field, 'clientWidth', { value: 400 })
  Object.defineProperty(field, 'clientHeight', { value: 100 })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'SPAN') {
      const offset = (this.parentElement?.textContent?.length ?? 1) - 1
      return { ...fieldBox, left: offset * 10, top: 0, height: 20 } as DOMRect
    }
    return { ...fieldBox, left: 0, top: 0 } as DOMRect
  })
  for (const [direction, offset] of [['forward', 5], ['backward', 1], ['none', 5]] as const) {
    field.setSelectionRange(1, 5, direction)
    expect(measurePosition(field, fieldBox)?.x).toBe(100 + 3 + 7 + offset * 10)
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([1, 5, direction])
  }
  field.setSelectionRange(3, 3)
  expect(measurePosition(field, fieldBox)?.x).toBe(140)
  expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3])
})

it.each([false, true])('measures contenteditable focus without changing a noncollapsed selection (backward=%s)', backward => {
  const field = document.createElement('div')
  field.setAttribute('data-composer-input', '')
  field.setAttribute('contenteditable', 'true')
  field.style.cssText = 'font-size:16px;line-height:24px'
  field.innerHTML = '<span>abc</span><span>def</span>'
  document.body.append(field)
  const first = field.firstChild!.firstChild!
  const last = field.lastChild!.firstChild!
  const selection = window.getSelection()!
  selection.setBaseAndExtent(backward ? last : first, 2, backward ? first : last, 1)
  const originalRange = selection.getRangeAt(0)
  const snapshot = [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset,
    originalRange.startContainer, originalRange.startOffset, originalRange.endContainer, originalRange.endOffset,
    selection.toString()]
  const measured: Range[] = []
  const probe = originalRange.cloneRange()
  vi.spyOn(originalRange, 'cloneRange').mockReturnValue(probe)
  Object.defineProperty(probe, 'getClientRects', { value: () => {
    measured.push(probe)
    return [{ left: probe.startContainer === first ? 120 : 180, top: 240, width: 0, height: 20 }]
  } })
  expect(measurePosition(field, fieldBox)?.x).toBe(backward ? 120 : 180)
  expect(measured[0]).not.toBe(originalRange)
  expect(measured[0]?.collapsed).toBe(true)
  expect(measured[0]?.startContainer).toBe(selection.focusNode)
  expect(measured[0]?.startOffset).toBe(selection.focusOffset)
  expect(selection.isCollapsed).toBe(false)
  expect(selection.getRangeAt(0)).toBe(originalRange)
  expect([selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset,
    originalRange.startContainer, originalRange.startOffset, originalRange.endContainer, originalRange.endOffset,
    selection.toString()]).toEqual(snapshot)
})

afterEach(()=>{disposeCursorGeometry(document);vi.restoreAllMocks();document.body.replaceChildren();window.getSelection()?.removeAllRanges()})

it('isolates repeated question-input measurements from transcript observers and clears mirrored text', () => {
  const field = document.createElement('input')
  field.type = 'text'
  field.style.cssText = 'font-size:16px;line-height:24px;padding:0;border:0'
  document.body.append(field)
  Object.defineProperty(field, 'clientWidth', { value: 400 })
  Object.defineProperty(field, 'clientHeight', { value: 100 })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  let measuredMirror: HTMLElement | null = null
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'SPAN') {
      measuredMirror = this.parentElement
      return { ...fieldBox, left: ((measuredMirror?.textContent?.length ?? 1) - 1) * 10, top: 0, height: 20 } as DOMRect
    }
    return { ...fieldBox, left: 0, top: 0 } as DOMRect
  })
  field.value = 'abc'
  field.setSelectionRange(1, 1)
  expect(measurePosition(field, fieldBox)?.x).toBe(110)
  const host = document.querySelector('.dsh-cursor-measurement')!
  const observer = new MutationObserver(() => {})
  observer.observe(document.body, { childList: true, characterData: true, attributes: true, subtree: true })
  field.setSelectionRange(3, 3)
  expect(measurePosition(field, fieldBox)?.x).toBe(130)
  expect(observer.takeRecords()).toHaveLength(0)
  expect(document.querySelector('.dsh-cursor-measurement')).toBe(host)
  expect((measuredMirror as HTMLElement | null)?.textContent).toBe('\u200B')
  observer.disconnect()
  disposeCursorGeometry(document)
  expect(host.isConnected).toBe(false)
})

it('reuses a pre-read contenteditable box instead of reading the field a second time',()=>{
  const field=document.createElement('div')
  field.setAttribute('data-composer-input','')
  field.setAttribute('contenteditable','true')
  field.style.cssText='font-size:16px;line-height:24px'
  field.textContent='hello'
  document.body.append(field)
  const range=document.createRange();range.setStart(field.firstChild!,2);range.collapse(true)
  Object.defineProperty(range,'getClientRects',{value:()=>[{left:120,top:240,width:0,height:20,right:120,bottom:260}]})
  const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range)
  const read=vi.spyOn(field,'getBoundingClientRect').mockImplementation(()=>{throw new Error('duplicate field layout read')})
  const box={left:100,top:200,right:500,bottom:300,width:400,height:100,x:100,y:200,toJSON:()=>({})} as DOMRect
  const position=measurePosition(field,box)
  expect(position?.x).toBe(120)
  expect(position?.y).toBeGreaterThanOrEqual(240)
  expect(read).not.toHaveBeenCalled()
})

it('keeps CJK sample detection and password privacy without copying whitespace away',()=>{
  const field=document.createElement('textarea')
  field.value=' \n\t'.repeat(10000)+'中'
  expect(glyphSampleFor(field)).toBe('国')
  field.value='  hello  '
  expect(glyphSampleFor(field)).toBe('H')
  field.value='';field.placeholder='请输入'
  expect(glyphSampleFor(field)).toBe('国')
  const password=document.createElement('input');password.type='password';password.value='中文'
  expect(glyphSampleFor(password)).toBe('H')
})
