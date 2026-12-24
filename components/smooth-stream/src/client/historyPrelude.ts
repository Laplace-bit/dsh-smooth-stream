// Host reads the transcript during React's layout effects, before mutation
// observers can restore row styles. Prime only previously measured groups.
export function installHistoryPrelude() {
  const sizes = new Map<string, Map<string, number>>()
  const sheetId = 'dsh-smooth-output/history-group-sizes'
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-smooth-output'
  style.dataset.pluginCss = sheetId
  document.head.append(style)

  const remember = (row: HTMLElement, height: number) => {
    if (!row.hasAttribute('data-step-process') || height <= 0) return
    const session = row.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')
    const key = row.dataset.chatFlowKey
    if (!session || !key || key.length > 512) return
    let groups = sizes.get(session)
    if (!groups) {
      groups = new Map()
      sizes.set(session, groups)
      if (sizes.size > 12) sizes.delete(sizes.keys().next().value!)
    }
    groups.set(key, height)
    if (groups.size > 96) groups.delete(groups.keys().next().value!)
  }

  const prime = (event: MouseEvent) => {
    if (!(event.target instanceof Element) || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return
    const tab = event.target.closest<HTMLElement>('[data-sidebar-list-area] [data-row-key][aria-selected="false"]')
    const id = tab?.dataset.rowKey
    if (!id?.startsWith('session:') || typeof CSS === 'undefined' || !CSS.escape) return
    const session = id.slice(8)
    const groups = sizes.get(session)
    const scope = `[data-conversation-session="${CSS.escape(session)}"] [data-conversation-scroll] [data-slot="conversation.chat.flow"]`
    const rules: string[] = []
    for (const [key, height] of groups ?? []) {
      rules.push(`${scope} > [data-step-process][data-chat-flow-key="${CSS.escape(key)}"]{content-visibility:auto;contain-intrinsic-size:auto ${height}px}`)
    }
    const css = rules.join('\n')
    if (style.textContent !== css) style.textContent = css
  }
  const clear = () => {
    sizes.clear()
    style.textContent = ''
  }
  document.addEventListener('click', prime, true)
  window.addEventListener('resize', clear)
  return {
    remember,
    dispose() {
      document.removeEventListener('click', prime, true)
      window.removeEventListener('resize', clear)
      style.remove()
      sizes.clear()
    },
  }
}

