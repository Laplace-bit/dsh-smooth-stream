/**
 * 让 DSH 的 composer 统计对话框始终附着在打开它的 pill 上。
 *
 * Host 把它们作为 `document.body` portal 渲染，由 CSS Anchor
 * Positioning 定位：面板带内联 `position-anchor`，Host 样式表同时写入
 * 两条垂直声明——`top: max(12px, var(--dsh-frame-overlay-top, 12px))`
 * 作为窗口钳制，`bottom: max(12px, calc(anchor(top) + 8px))` 作为实际
 * 定位——而 `height: fit-content` 使这对声明过度约束。
 *
 * Chromium 143 解析这对声明时偏向锚点，因此对话框从 pill 向上生长。
 * 更新的内核（Electron 桌面外壳的 Chromium 152/157；可独立复现）偏向
 * `top`，把对话框钉在窗口的 overlay 顶部：看起来就像面板被从 composer
 * 中取出、搬进了滚动中的 transcript。
 *
 * 下面的 CSS 规则会对声明了稳定内容标记的对话框系列释放 `top` 那一半。
 * 定位流程才是关键的一半：它依据锚点实时的 viewport 盒自行写入对话框的
 * inset，因此结果不再取决于某个引擎偏好哪条声明、`position-try-fallbacks`，
 * 或合成器位移。
 *
 * 只定位 composer 表面：锚点必须是统计 pill，或位于 composer card 内部。
 * 菜单和 popover 保留自己的定位——它们完全可能通过 position-try 回退
 * 在触发器下方打开。
 */
const TAG_ID = 'dsh-smooth-stream/anchor-overlay-placement.css'
const PLUGIN = 'dsh-smooth-output'
const MARGIN = 8
const VIEWPORT_PAD = 12
const CANDIDATE = 'body > [role="dialog"][style*="position-anchor"]'
const RULE = [
  '[role="dialog"][style*="position-anchor"]:has([data-session-stats-usage]),',
  '[role="dialog"][style*="position-anchor"]:has([data-session-stats-details]) {',
  '  top: auto !important;',
  '}',
].join('\n')

/** 该元素声明的所有锚点名（一个列表可能包含多个）。 */
function anchorNames(el: Element): string[] {
  const computed = getComputedStyle(el).getPropertyValue('anchor-name')
  const inline = el instanceof HTMLElement ? el.style.getPropertyValue('anchor-name') : ''
  return `${computed},${inline}`
    .split(',')
    .map(name => name.trim())
    .filter(name => name !== '' && name !== 'none')
}

/**
 * 输入 card 周围的 composer 堆栈：card 本身、其下方的 dock
 * （统计、上下文压力），以及同时容纳两者的座位。锚点可以
 * 出现在其中任一控件上，而不只是在 card 内部。
 */
function composerRegion(): Element | null {
  const card = document.querySelector<HTMLElement>('[data-composer-card]')
  if (card !== null) {
    let element: Element = card
    for (let step = 0; step < 4 && element.parentElement !== null; step += 1) {
      element = element.parentElement
    }
    return element
  }
  return document.querySelector('[data-slot*="composer"], [data-slot*="conversation.input"]')
}

/** 对话框所锚定的元素，通过它自身的锚点名解析。 */
function anchorElement(panel: HTMLElement): HTMLElement | null {
  const wanted = getComputedStyle(panel).getPropertyValue('position-anchor').trim()
  if (wanted === '') return null
  // 统计 pill 只有少数几个元素，却能对上大多数对话框。
  for (const pill of document.querySelectorAll<HTMLElement>('[data-composer-stat]')) {
    if (anchorNames(pill).includes(wanted)) return pill
  }
  // 上下文压力、权限以及其余 composer 控件位于
  // card 周围的 composer 堆栈中。
  const region = composerRegion()
  if (region === null) return null
  for (const element of region.querySelectorAll<HTMLElement>('*')) {
    if (anchorNames(element).includes(wanted)) return element
  }
  // 兜底：当标记中的锚点名不可读时，将 composer 堆栈里处于展开状态的
  // 控件视为打开此对话框的触发器。
  return region.querySelector<HTMLElement>('[aria-expanded="true"]')
}

/** 带有标记时，判断是哪个统计控件打开了此对话框。 */
function statsKind(panel: HTMLElement): string | null {
  if (panel.querySelector('[data-session-stats-usage]') !== null) return 'usage'
  if (panel.querySelector('[data-session-stats-details]') !== null) return 'activity'
  return null
}

/**
 * 将一个已打开的 composer 对话框放到其锚点上方。
 *
 * inset 依据面板自身的包含块而非 viewport 写入：引擎可能把
 * `position: fixed` 解析到某个已变换的祖先上，因此先测量该块的
 * 原点（使用中性 inset，执行一次 layout），再从期望的 viewport
 * 坐标中减去。
 * @param panel - body 中的 portal 对话框元素。
 * @returns 面板底部与锚点顶部之间实际生效的间距；当该对话框
 *   不是 composer 对话框（或尚未完成 layout）时返回 null。
 */
export function placeStatsDialog(panel: HTMLElement): number | null {
  const kind = statsKind(panel)
  const anchor = kind !== null
    ? document.querySelector<HTMLElement>(`[data-composer-stat="${kind}"]`) ?? anchorElement(panel)
    : anchorElement(panel)
  if (anchor === null) return null
  // 上面两次查找在构造上就限定在 composer 范围内；其余元素都是
  // 菜单或页面级 popover，保留 Host 自身的定位。
  if (kind === null && !anchor.hasAttribute('data-composer-stat')
    && composerRegion()?.contains(anchor) !== true) return null
  panel.style.setProperty('top', '0px', 'important')
  panel.style.setProperty('bottom', 'auto', 'important')
  panel.style.setProperty('left', '0px', 'important')
  panel.style.setProperty('right', 'auto', 'important')
  // 在中性写入之后读取，可在一次强制 layout 中同时确定
  // 包含块原点与对话框的自然高度。
  const box = panel.getBoundingClientRect()
  const pill = anchor.getBoundingClientRect()
  if (box.width <= 0 || box.height <= 0 || pill.width <= 0) return null
  let top = pill.top - MARGIN - box.height
  if (top < VIEWPORT_PAD) top = Math.min(pill.bottom + MARGIN, window.innerHeight - VIEWPORT_PAD - box.height)
  top = Math.max(VIEWPORT_PAD, Math.min(top, window.innerHeight - VIEWPORT_PAD - box.height))
  const left = Math.max(VIEWPORT_PAD, Math.min(pill.left, window.innerWidth - VIEWPORT_PAD - box.width))
  panel.style.setProperty('top', `${Math.round(top - box.top)}px`, 'important')
  panel.style.setProperty('left', `${Math.round(left - box.left)}px`, 'important')
  panel.style.setProperty('height', 'fit-content', 'important')
  return Math.round(pill.top - (top + box.height))
}

/**
 * 为当前 document 安装样式表。
 * @returns 当本插件创建了该 sheet 时，返回用于移除规则的 disposer。
 */
export function installAnchorOverlayPlacement(): () => void {
  if (typeof document === 'undefined' || document.head === null) return () => {}
  let tag = document.head.querySelector<HTMLStyleElement>(
    `style[data-plugin-css="${TAG_ID}"]`,
  )
  const created = tag === null
  if (tag === null) {
    tag = document.createElement('style')
  }
  tag.dataset.plugin = PLUGIN
  tag.dataset.pluginCss = TAG_ID
  tag.textContent = RULE
  if (created) document.head.appendChild(tag)
  return () => {
    if (!created) return
    tag.remove()
  }
}

/**
 * 让每个已打开的 composer 对话框都定位在其锚点上方。
 * Host 在打开时挂载对话框、关闭时移除，因此 body 的子节点列表
 * 就是完整的生命周期。
 * @returns 停止观察并移除已安装 sheet 的 disposer。
 */
export function installStatsDialogPlacement(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  const disposeSheet = installAnchorOverlayPlacement()
  const placeAll = (): void => {
    for (const panel of document.querySelectorAll<HTMLElement>(CANDIDATE)) placeStatsDialog(panel)
  }
  // 内容尚未完成 layout 的对话框会报告零尺寸盒；下一帧再执行一次
  // 就能在 commit 完成 paint 之后捕获它。
  const placeSoon = (panel: HTMLElement): void => {
    if (placeStatsDialog(panel) !== null) return
    requestAnimationFrame(() => { placeStatsDialog(panel) })
  }
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && node.matches(CANDIDATE)) placeSoon(node)
      }
    }
  })
  observer.observe(document.body, { childList: true })
  window.addEventListener('resize', placeAll)
  placeAll()
  return () => {
    observer.disconnect()
    window.removeEventListener('resize', placeAll)
    disposeSheet()
  }
}
