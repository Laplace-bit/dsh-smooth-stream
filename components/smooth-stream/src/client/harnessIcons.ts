import { createElement, type ComponentType } from 'react'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'

type IconProps = {
  className?: string | undefined
  size?: number | undefined
  strokeWidth?: number | undefined
}
type IconExports = Record<string, ComponentType<IconProps> | undefined>

// Harness 把带尺寸后缀的图标导出改名为带字重后缀的名称。在运行时解析，
// 使该插件 bundle 既能配合开发所用的旧版已发布 primitive 包，
// 也能配合当前的 Harness 模块表。
const icons = primitives as unknown as IconExports

/** 对任何 React 能作为元素类型渲染的值返回 true。 */
function isRenderable(value: unknown): value is ComponentType<IconProps> {
  return typeof value === 'function'
    || (typeof value === 'object' && value !== null && '$$typeof' in (value as object))
}

/**
 * 中性的 14px 占位图标，仅当构建未提供任何被探测的图标名称时使用。
 *
 * 渲染占位图标可让周边界面保持完整；反之，把 `undefined` 交给 React 会抛出
 * 压缩后的错误 #130，而在 slot entry 内部，该抛出会让 entry *让位*——
 * outlet 回退到内核自带的渲染器，于是插件继续加载，而它的流式接管
 * 却悄无声息地消失。
 */
function PlaceholderIcon({ className, size = 14 }: IconProps) {
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': true,
      className,
    },
    createElement('circle', { cx: 8, cy: 8, r: 2.25, stroke: 'currentColor', strokeWidth: 1.2 }),
  )
}

/** 新一代图标追加在基础名称之后的字重变体后缀。 */
const MODERN_WEIGHTS = ['Medium', 'Regular', 'Artwork'] as const

/**
 * 解析当前构建实际导出的某个 glyph 的第一个可用拼写。
 *
 * 字重变体会先于带尺寸后缀的旧名称被探测，因为一个构建只会提供其中一种
 * 版本，而 `Medium` 排在最前，是新内核自带的 14/16px 界面所用的字重。
 * 裸基础名称是应对未来改名的最后手段，占位图标则避免缺失导出演变成
 * React 崩溃。
 * @param baseName - 导出基础名称，例如 `IconThinkOutline`。
 * @param legacyName - 旧包提供的带尺寸后缀拼写。
 * @returns 可渲染的图标组件；永远不会是 `undefined`。
 */
function resolveIcon(baseName: string, legacyName: string): ComponentType<IconProps> {
  for (const name of [...MODERN_WEIGHTS.map(weight => `${baseName}${weight}`), legacyName, baseName]) {
    const icon = icons[name]
    if (isRenderable(icon)) return icon
  }
  return PlaceholderIcon
}

export const IconChevronDown = resolveIcon('IconChevronDownOutline', 'IconChevronDownOutline14')
export const IconClose = resolveIcon('IconCloseOutline', 'IconCloseOutline16')
export const IconCode = resolveIcon('IconCodeOutline', 'IconCodeOutline16')
export const IconCopy = resolveIcon('IconCopyOutline', 'IconCopyOutline16')
export const IconQuestion = resolveIcon('IconQuestionOutline', 'IconQuestionOutline14')
export const IconRefresh = resolveIcon('IconRefreshOutline', 'IconRefreshOutline14')
export const IconRefreshSmall = resolveIcon('IconRefreshOutline', 'IconRefreshOutline16')
export const IconThink = resolveIcon('IconThinkOutline', 'IconThinkOutline14')
