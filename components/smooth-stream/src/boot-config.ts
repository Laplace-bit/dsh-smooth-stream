/**
 * 浏览器侧的 Host 渲染配置引导：每次 index 响应都会把通过 schema 校验的
 * 插件配置以内联方式嵌入为 window 全局变量，客户端入口在应用时读取。
 * 与 ui-theme 的 boot theme 采用相同模式。
 */

import { STREAM_BOOT_GLOBAL, type StreamConfig } from './config.ts'

/** 构建内联脚本，把校验后的配置赋给 boot 全局变量。 */
function bootConfigScript(config: StreamConfig): string {
  return `<script>window[${JSON.stringify(STREAM_BOOT_GLOBAL)}]=${JSON.stringify(config)}</script>`
}

/**
 * 将配置引导紧接在 body 开标签之后插入，确保先于任何插件 bundle 运行。
 * 无 body 的片段则在末尾接收，此时 HTML 解析器已合成 body。
 * @param html - 原始应用 index HTML。
 * @param config - 通过 schema 校验的插件配置。
 * @returns 包含配置引导的 HTML。
 */
export function injectStreamConfig(html: string, config: StreamConfig): string {
  const script = bootConfigScript(config)
  const body = /<body(?:\s[^>]*)?>/i.exec(html)
  if (body === null) return `${html}${script}`
  const at = body.index + body[0].length
  return `${html.slice(0, at)}${script}${html.slice(at)}`
}
