/** 在侧边栏的 bundle 详情页内复用这些设置控件。 */
import type { ReactElement } from 'react'

import { SmoothStreamCard, type SmoothStreamCardProps } from './SmoothStreamCard.tsx'
import { en, zh, type SmoothStreamLocaleKey } from './locales.ts'

/** 渲染器为侧边栏 Plugins 页中的一个条目绑定的 Props。 */
export interface SmoothStreamPluginsPageProps extends SmoothStreamCardProps {
  /** Plugins 页请求的是哪一种呈现形式。 */
  view?: 'summary' | 'page' | string
}

/**
 * 无框架路径下的 locale 读取器：离线校验器会直接渲染该
 * 组件，其余场景由 slot 绑定提供 `t`。
 */
function fallbackTranslator(key: SmoothStreamLocaleKey): string {
  const englishDocument = typeof document !== 'undefined'
    && document.documentElement.lang.toLowerCase().startsWith('en')
  return (englishDocument ? en : zh)[key]
}

/** 渲染展开形式；Harness 页面自带标题。 */
export function SmoothStreamPluginsPage(props: SmoothStreamPluginsPageProps): ReactElement {
  if (props.view === 'summary') {
    const t = typeof props.t === 'function' ? props.t : fallbackTranslator
    return <>{t('description')}</>
  }
  return <SmoothStreamCard {...props} variant="page" />
}
