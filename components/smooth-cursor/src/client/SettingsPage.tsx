import { useEffect, useState, useSyncExternalStore } from 'react'
import type { CursorSettingsController } from './settingsController.ts'
import css from './SettingsPage.module.css'

export const en = {
  description: 'Smooth caret, independent of output smoothing.',
  duration: 'Movement duration (ms)',
  blink: 'Smooth blinking',
  save: 'Save',
  saving: 'Saving…',
  loading: 'Loading…',
  retry: 'Retry',
  readOnly: 'This component configuration is read-only.',
}
export type CursorLocaleKey = keyof typeof en
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'settings.smoothCursor': CursorLocaleKey
  }
}
export const zh: Record<CursorLocaleKey, string> = {
  description: '独立的平滑光标，不依赖平滑输出组件。',
  duration: '移动动画时长（毫秒）',
  blink: '平滑闪烁',
  save: '保存',
  saving: '保存中…',
  loading: '读取中…',
  retry: '重试',
  readOnly: '当前组件配置为只读。',
}

export interface CursorSettingsPageProps {
  controller: CursorSettingsController
  t: (key: CursorLocaleKey) => string
  view?: string
}

export function CursorSettingsPage({ controller, t, view }: CursorSettingsPageProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  const [draft, setDraft] = useState(state.settings)
  useEffect(() => { setDraft(state.settings) }, [state.settings])
  if (view === 'summary') return <>{t('description')}</>
  const disabled = state.status !== 'ready' || !state.writable || state.saving
  const dirty = draft.durationMs !== state.settings.durationMs || draft.blink !== state.settings.blink
  return <section className={css.page}>
    {state.status === 'loading' ? <p className={css.status} role="status">{t('loading')}</p> : null}
    {state.status === 'ready' && !state.writable ? <p className={css.status}>{t('readOnly')}</p> : null}
    <label className={css.field}>
      <span>{t('duration')}</span>
      <input className={css.number} type="number" min={0} max={240} step={1} value={draft.durationMs}
        disabled={disabled} onChange={event => { setDraft({ ...draft, durationMs: Number(event.target.value) }) }} />
    </label>
    <label className={css.field}>
      <span>{t('blink')}</span>
      <input type="checkbox" checked={draft.blink} disabled={disabled}
        onChange={event => { setDraft({ ...draft, blink: event.target.checked }) }} />
    </label>
    {state.error ? <p className={css.status} role="alert">{state.error}</p> : null}
    {state.status === 'error'
      ? <button type="button" className={css.button} onClick={() => { void controller.load() }}>{t('retry')}</button>
      : <button type="button" className={css.button} disabled={disabled || !dirty || !Number.isInteger(draft.durationMs) || draft.durationMs < 0 || draft.durationMs > 240}
        onClick={() => { void controller.save(draft) }}>{t(state.saving ? 'saving' : 'save')}</button>}
  </section>
}
