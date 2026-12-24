/**
 * 跨版本访问客户端 primitives 包。
 *
 * 为什么不用普通的具名导入：服务端内核不再导出的具名导入，在运行时
 * 就是 `undefined`。这类值一旦被渲染，React 会立即抛出压缩后的
 * 错误 #130（"Element type is invalid … got: undefined"），而在 slot entry
 * 内部，这种崩溃会让该 entry *让位*：outlet 会重新渲染到下一个幸存者——
 * 内核自带的 assistant 渲染器——于是插件继续加载、样式仍被注入、
 * 设置通道仍可访问，而流式接管却悄无声息地消失。这就是
 * “Web 侧已加载但毫无变化”的症状。
 *
 * 图标位于 `harnessIcons.ts`，它对改名后的 glyph 导出做同样的探测。
 * 这里剩下的是接管自身渲染的块渲染器和剪贴板辅助函数，它们都从模块
 * 表中读取，并在当前构建未提供时给出安全的替代实现。
 */

import type { ComponentType } from 'react'
import * as attachmentModule from '@deepseek-ai/dsh-client-ui-attachment'
import * as primitivesModule from '@deepseek-ai/dsh-client-ui-primitives'

type Primitives = typeof import('@deepseek-ai/dsh-client-ui-primitives')
type Attachment = typeof import('@deepseek-ai/dsh-client-ui-attachment')

/** 对某个客户端模块表条目的运行时视图。 */
type ModuleTable = Record<string, unknown>

const primitives = primitivesModule as unknown as ModuleTable
const attachment = attachmentModule as unknown as ModuleTable

/** 对任何 React 能作为元素类型渲染的值返回 true。 */
function isRenderable(value: unknown): value is ComponentType<never> {
  return typeof value === 'function'
    || (typeof value === 'object' && value !== null && '$$typeof' in (value as object))
}

/** 读取一个 primitive；当前构建未导出时为 `undefined`。 */
function primitive(name: string): unknown {
  return primitives[name]
}

/**
 * markdown 渲染器的纯文本替代实现。仅在完全不提供 `MarkdownText` 的构建上
 * 才会走到这里，而那种构建本来就会跳过接管（见 {@link markdownAvailable}）——
 * 它的存在是为了让零星的渲染退化为文本，而不是抛错。
 */
function PlainTextFallback({ text }: { readonly text?: string }) {
  return <div>{text ?? ''}</div>
}

/** 可选块渲染器的替代实现：什么都不渲染，也绝不抛错。 */
function NullBlock(): null {
  return null
}

/** `Tooltip` 的透传替代实现：保留触发元素，丢弃外层装饰。 */
function PassthroughTooltip({ children }: { readonly children?: unknown }) {
  return <>{children as never}</>
}

/** 当前构建是否提供接管所需的真实 markdown 渲染器。 */
export const markdownAvailable = isRenderable(primitive('MarkdownText'))

export const MarkdownText = (
  markdownAvailable ? primitive('MarkdownText') : PlainTextFallback
) as Primitives['MarkdownText']

export const JsonBlock = (
  isRenderable(primitive('JsonBlock')) ? primitive('JsonBlock') : NullBlock
) as unknown as Primitives['JsonBlock']

export const Tooltip = (
  isRenderable(primitive('Tooltip')) ? primitive('Tooltip') : PassthroughTooltip
) as unknown as Primitives['Tooltip']

export const ImageGallery = (
  isRenderable(attachment.ImageGallery) ? attachment.ImageGallery : NullBlock
) as unknown as Attachment['ImageGallery']

/** 剪贴板写入，针对旧形态提供 `navigator.clipboard` 回退。 */
async function fallbackWriteClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export const writeClipboard = (
  typeof primitive('writeClipboard') === 'function'
    ? primitive('writeClipboard')
    : fallbackWriteClipboard
) as Primitives['writeClipboard']
