/**
 * 平滑光标的输入域识别，合并自 smooth-cursor-global 插件（MIT），本插件现已
 * 取代它。由同一套判定函数决定哪些控件失去原生光标，因此样式表与事件处理器
 * 对覆盖范围的判断永远不会不一致。
 */

export const SUPPORTED_INPUT_TYPES = ['text', 'search', 'email', 'url', 'password', 'number'] as const

/**
 * 光标接管的具名 contenteditable 区域：
 * - DSH 输入框（Lexical）：`[data-composer-input]`；
 * - CodeMirror 6 编辑器：`.cm-content` —— CM6 对只读视图渲染的是
 *   contenteditable="false"，因此只读查看器永远不会启用平滑光标。
 *
 * 要求 `contenteditable="true"` 是有意为之：输入框因提交而禁用时，也正是靠它
 * 让光标退场。
 */
export const CONTENTEDITABLE_SELECTORS = [
  '[data-composer-input][contenteditable="true"]',
  '.cm-content[contenteditable="true"]',
] as const

/** 平滑光标会取代其原生光标的全部控件。 */
export const INPUT_SELECTOR = [
  'textarea:not(.xterm-helper-textarea):not([data-native-caret]):not([readonly]):enabled',
  ...SUPPORTED_INPUT_TYPES.map(type => `input[type=${type}]:not([data-native-caret]):not([readonly]):enabled`),
  ...CONTENTEDITABLE_SELECTORS.map(selector => `${selector}:not([data-native-caret])`),
].join(',')

export type CursorField = HTMLTextAreaElement | HTMLInputElement | HTMLElement

/** 终端拥有自己的光标，绝不要接管它。 */
function isTerminalField(element: Element): boolean {
  return element.closest('.xterm, [data-sidebar-terminal]') !== null
}

export function isSupportedField(element: Element): element is CursorField {
  if (isTerminalField(element)) return false
  if (element.matches('[data-native-caret]')) return false
  if (typeof HTMLTextAreaElement !== 'undefined' && element instanceof HTMLTextAreaElement) return !element.readOnly && !element.matches(':disabled')
  if (typeof HTMLInputElement !== 'undefined' && element instanceof HTMLInputElement) {
    return !element.readOnly && !element.matches(':disabled') && (SUPPORTED_INPUT_TYPES as readonly string[]).includes((element.type || 'text').toLowerCase())
  }
  if (typeof HTMLElement !== 'undefined' && element instanceof HTMLElement) {
    return CONTENTEDITABLE_SELECTORS.some(selector => element.matches(selector))
  }
  return false
}

/**
 * 解析事件所属的输入域。事件目标经常是子文本节点所在的元素，因此要向上走到
 * 用于测量光标的那个编辑器。
 */
export function fieldOf(target: EventTarget | null): CursorField | undefined {
  if (!(typeof Element !== 'undefined' && target instanceof Element)) return undefined
  if (isTerminalField(target)) return undefined
  if (isSupportedField(target)) return target
  for (const selector of CONTENTEDITABLE_SELECTORS) {
    const editor = target.closest<HTMLElement>(selector)
    if (editor !== null && isSupportedField(editor)) return editor
  }
  return undefined
}

/**
 * 漂移防护比较的内容。以编程方式清空值不会触发 key 或 input 事件，而在
 * transform 下移动的输入框也不会触发这两者。
 */
export function signatureOf(el: CursorField): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return `${String(el.value).length}:${el.selectionStart ?? 0}`
  }
  const selection = window.getSelection()
  return `${String(el.textContent ?? '').length}:${selection?.anchorOffset ?? 0}:${selection?.focusOffset ?? 0}`
}
