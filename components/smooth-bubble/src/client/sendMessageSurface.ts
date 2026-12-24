const ROW_SELECTOR = '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-submission-echo], [data-pending-steering]'

/** 让原生 clock/actions 与其所属消息保持在一起，即便跨越 Host 包装层。 */
export function sendMessageSurface(bubble: HTMLElement): { surface: HTMLElement; chrome: HTMLElement[] } {
  const row = bubble.closest<HTMLElement>(ROW_SELECTOR)
  if (row === null || row === bubble) return { surface: bubble, chrome: [] }
  for (let parent = bubble.parentElement; parent !== null; parent = parent.parentElement) {
    const chrome = [...parent.querySelectorAll<HTMLElement>('[data-clock="start"]')]
      .filter(element => !bubble.contains(element) && element.closest(ROW_SELECTOR) === row)
    if (chrome.length > 0) return { surface: parent, chrome }
    if (parent === row) break
  }
  return { surface: bubble, chrome: [] }
}
