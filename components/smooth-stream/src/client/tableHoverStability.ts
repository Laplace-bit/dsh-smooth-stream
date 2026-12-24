/**
 * 让 Harness 的宽 Markdown 表格在其水平滚动条于 hover/focus 时显现的过程中
 * 保持 layout 稳定。
 *
 * Host 会在静止的 `.md-table-wide` 下方预留 padding，并在 `overflow-x: auto`
 * 显现滚动条时将其移除。即便合成的 `overflow: scroll` 探针报告存在 gutter，
 * Chromium 仍可能把该滚动条绘制为 overlay，因此基于度量的补偿并不可靠：
 * hover 时消息仍会收缩，移开后又会回弹。让 padding 在任何状态下都保持为零；
 * 为保留现有显现交互，overflow 仍可切换，但表格的 layout 高度不再参与该状态变化。
 */

export const TABLE_HOVER_STABILITY_STYLE_ID = 'dsh-smooth-stream-table-hover-stability'
export const TABLE_HOVER_STABILITY_SELECTOR = '[data-conversation-scroll] .md-table-wide'
export const TABLE_HOVER_STABILITY_CSS = [
  `${TABLE_HOVER_STABILITY_SELECTOR},`,
  `${TABLE_HOVER_STABILITY_SELECTOR}:hover,`,
  `${TABLE_HOVER_STABILITY_SELECTOR}:focus-visible{padding-bottom:0!important}`,
].join('')

/** 安装作用域内、与状态无关的表格 padding 覆盖样式。 */
export function installTableHoverStability(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  const style = document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID) ?? document.createElement('style')
  style.id = TABLE_HOVER_STABILITY_STYLE_ID
  style.dataset.plugin = 'dsh-smooth-output'
  style.dataset.pluginCss = TABLE_HOVER_STABILITY_STYLE_ID
  if (!style.isConnected) document.head.appendChild(style)

  style.textContent = TABLE_HOVER_STABILITY_CSS
  return () => {
    style.remove()
  }
}
