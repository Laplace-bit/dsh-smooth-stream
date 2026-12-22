import { useEffect, useState, useSyncExternalStore } from 'react'
import { isBubbleMotionPreference } from '../settings.ts'
import type { BubbleSettingsController } from './settingsController.ts'
import css from './SettingsPage.module.css'

export const en = {
  description: 'One continuous bubble animation from the composer to the sent message.',
  motion: 'Motion preference',
  auto: 'Follow system',
  smooth: 'Always animate',
  reduced: 'Reduce motion',
  save: 'Save',
  saving: 'Saving…',
  loading: 'Loading…',
  retry: 'Retry',
  readOnly: 'This component configuration is read-only.',
}
export type BubbleLocaleKey = keyof typeof en
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'settings.smoothBubble': BubbleLocaleKey
  }
}
export const zh: Record<BubbleLocaleKey, string> = {
  description: '从输入框到消息位置的单一气泡发送动画。',
  motion: '动效偏好',
  auto: '跟随系统',
  smooth: '始终播放动画',
  reduced: '减少动态效果',
  save: '保存',
  saving: '保存中…',
  loading: '读取中…',
  retry: '重试',
  readOnly: '当前组件配置为只读。',
}

export interface BubbleSettingsPageProps {
  controller: BubbleSettingsController
  t: (key: BubbleLocaleKey) => string
  view?: string
}

export function BubbleSettingsPage({ controller, t, view }: BubbleSettingsPageProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  const [draft, setDraft] = useState(state.settings)
  useEffect(() => { setDraft(state.settings) }, [state.settings])
  if (view === 'summary') return <>{t('description')}</>
  const disabled = state.status !== 'ready' || !state.writable || state.saving
  const dirty = draft.motionPreference !== state.settings.motionPreference
  return <section className={css.page}>
    {state.status === 'loading' ? <p className={css.status} role="status">{t('loading')}</p> : null}
    {state.status === 'ready' && !state.writable ? <p className={css.status}>{t('readOnly')}</p> : null}
    <label className={css.field}>
      <span>{t('motion')}</span>
      <select className={css.select} value={draft.motionPreference} disabled={disabled}
        onChange={event => {
          const value = event.target.value
          if (isBubbleMotionPreference(value)) setDraft({ motionPreference: value })
        }}>
        <option value="auto">{t('auto')}</option>
        <option value="force-smooth">{t('smooth')}</option>
        <option value="force-reduced">{t('reduced')}</option>
      </select>
    </label>
    {state.error ? <p className={css.status} role="alert">{state.error}</p> : null}
    {state.status === 'error'
      ? <button type="button" className={css.button} onClick={() => { void controller.load() }}>{t('retry')}</button>
      : <button type="button" className={css.button} disabled={disabled || !dirty}
        onClick={() => { void controller.save(draft) }}>{t(state.saving ? 'saving' : 'save')}</button>}
  </section>
}
