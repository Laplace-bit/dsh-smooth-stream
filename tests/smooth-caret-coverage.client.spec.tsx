import { afterEach, describe, expect, it } from 'vitest'
import {
  CONTENTEDITABLE_SELECTORS, INPUT_SELECTOR, fieldOf, isSupportedField,
} from '../components/smooth-cursor/src/client/smoothCursorFields.ts'

/**
 * Coverage the merged caret inherited from the smooth-cursor-global plugin: it is
 * one caret for every text field in the page, not only the composer.
 */

function mount(html: string): HTMLElement {
  document.body.innerHTML = html
  return document.body.firstElementChild as HTMLElement
}

/** A focus event's target is frequently a child of the editor, so the resolver
 *  is given elements, never events. */
function fieldFor(element: Element) {
  return fieldOf(element)
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('smooth caret field recognition', () => {
  it('takes over a plain textarea outside the composer', () => {
    const field = mount('<textarea id="f"></textarea>')
    expect(isSupportedField(field)).toBe(true)
    expect(fieldFor(field)).toBe(field)
  })

  it('takes over every supported input type and leaves the rest alone', () => {
    for (const type of ['text', 'search', 'email', 'url', 'password', 'number']) {
      const field = mount(`<input id="f" type="${type}">`)
      expect(isSupportedField(field), type).toBe(true)
    }
    for (const type of ['checkbox', 'radio', 'range', 'file', 'date']) {
      const field = mount(`<input id="f" type="${type}">`)
      expect(isSupportedField(field), type).toBe(false)
    }
  })

  it('takes over the editable composer and CodeMirror surfaces only', () => {
    expect(isSupportedField(mount('<div data-composer-input contenteditable="true"></div>'))).toBe(true)
    expect(isSupportedField(mount('<div data-composer-input contenteditable="false"></div>'))).toBe(false)
    expect(isSupportedField(mount('<div class="cm-content" contenteditable="true"></div>'))).toBe(true)
    // A read-only CodeMirror viewer must keep its own rendering untouched.
    expect(isSupportedField(mount('<div class="cm-content" contenteditable="false"></div>'))).toBe(false)
  })

  it('keeps native-caret opt-outs out of both runtime recognition and hiding CSS', () => {
    for (const html of [
      '<textarea data-native-caret></textarea>',
      '<input type="text" data-native-caret>',
      '<input type="password" data-native-caret>',
      '<div data-composer-input contenteditable="true" data-native-caret><span>native</span></div>',
      '<div class="cm-content" contenteditable="true" data-native-caret><span>native</span></div>',
    ]) {
      const field=mount(html)
      expect(isSupportedField(field)).toBe(false)
      expect(field.matches(INPUT_SELECTOR)).toBe(false)
      expect(fieldFor(field)).toBeUndefined()
      if(field.firstElementChild) expect(fieldFor(field.firstElementChild)).toBeUndefined()
    }
  })

  it('never takes over a terminal', () => {
    const terminal = mount('<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>')
    const textarea = terminal.querySelector('textarea')!
    expect(isSupportedField(textarea)).toBe(false)
    expect(fieldFor(textarea)).toBeUndefined()
  })

  it('walks up from a child of an editor to the measured surface', () => {
    const editor = mount(
      '<div data-composer-input contenteditable="true"><p><span id="inner">hi</span></p></div>',
    )
    const inner = editor.querySelector('#inner')!
    expect(fieldFor(inner)).toBe(editor)
  })

  it('hides the native caret on exactly the surfaces it takes over', () => {
    for (const selector of CONTENTEDITABLE_SELECTORS) {
      expect(INPUT_SELECTOR).toContain(selector)
    }
    expect(INPUT_SELECTOR).toContain('textarea:not(.xterm-helper-textarea)')
    expect(INPUT_SELECTOR).toContain('input[type=password]')
  })
})
