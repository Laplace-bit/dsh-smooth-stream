/**
 * smooth-stream 插件配置卡片。偏好在用户保存之前会暂存 —— 与 Host 自带的
 * 卡片形态一致；之所以手写，是因为 Host 卡片的界面外壳没有导出复用。
 *
 * 两种形态，一套实现：
 *
 * - `card`（默认）是 0.1.5 的形态：设置 → 插件 → 插件配置 中的可折叠卡片，
 *   注册在 `settings.plugin.item` 上。
 * - `page` 是 0.1.7 的形态：同样的各行构成侧边栏插件页条目的整个主体，
 *   注册在 `plugins.item` 上。该页面宿主已经绘制标题、图标和面包屑，
 *   因此卡片自身的头部与折叠控件被去掉，各行默认展开 —— 开关永远不会
 *   距离打开它们的条目多出一次点击。
 */

import { useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import { IconChevronDown, IconRefresh } from './harnessIcons.ts'
import type { SmoothStreamLocaleKey } from './locales.ts'
import type { SmoothStreamCardFace } from './smooth-stream-card-controller.ts'
import css from './SmoothStreamCard.module.css'

/** 渲染器为 smooth-stream 卡片绑定的 props。 */
export type SmoothStreamCardProps =
  PropsRuntime<'settings.plugin.item'>
  & PropsLocale<'settings.smoothStream'>
  & InjectFace<SmoothStreamCardFace>
  & {
    /**
     * 绘制哪种形态：可折叠卡片（默认），或侧边栏插件页的主体 —— 后者通过
     * `plugins.item` 插槽的 `view: 'page'` 传入。
     */
    variant?: 'card' | 'page'
  }

/** 一项折叠设置：一组带标签的单选按钮及其提示行。 */
function FoldRow<Value extends string>(props: {
  t: SmoothStreamCardProps['t']
  label: SmoothStreamLocaleKey
  hint: SmoothStreamLocaleKey
  name: string
  value: Value
  options: readonly (readonly [Value, SmoothStreamLocaleKey])[]
  disabled: boolean
  onPick: (value: Value) => void
}) {
  return (
    <div className={css.foldRow}>
      <div className={css.foldHead}>
        <span className={css.foldLabel}>{props.t(props.label)}</span>
        <span className={css.choiceRow} role="radiogroup" aria-label={props.t(props.label)}>
          {props.options.map(([option, optionLabel]) => (
            <label key={option} className={css.choice}>
              <input
                type="radio"
                className={css.choiceInput}
                name={props.name}
                checked={props.value === option}
                disabled={props.disabled}
                onChange={() => { props.onPick(option) }}
              />
              {props.t(optionLabel)}
            </label>
          ))}
        </span>
      </div>
      <span className={css.hint}>{props.t(props.hint)}</span>
    </div>
  )
}

/** 独立于核心设置命名空间白名单渲染 smooth-stream 卡片。 */
export function SmoothStreamCard(props: SmoothStreamCardProps) {
  const { t } = props
  // page 形态没有用于打开卡片的头部，因此默认展开。
  const pageMode = props.variant === 'page'
  const [open, setOpen] = useState(pageMode)
  const state = props.useSmoothStreamCard(snapshot => snapshot)
  const blocked = !state.dirty || state.saving || state.status !== 'ready'
  const versionLabel = state.version === undefined
    ? null
    : t(state.installation === 'development' ? 'developmentVersion' : 'version')
      .replace('{version}', state.version)

  return (
    <li className={pageMode ? css.page : open ? `${css.card} ${css.cardOpen}` : css.card}>
      {pageMode
        ? null
        : (
          <button
            type="button"
            className={css.header}
            aria-expanded={open}
            onClick={() => { setOpen(!open) }}
          >
            <span className={css.headText}>
              <span className={css.name}>{t('title')}</span>
              <span className={css.description}>{t('description')}</span>
            </span>
            {versionLabel === null ? null : <span className={css.version}>{versionLabel}</span>}
            {state.dirty ? <span className={css.pending}>{t('unsaved')}</span> : null}
            <IconChevronDown className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron} />
          </button>
        )}
      {open
        ? (
          <div className={pageMode ? `${css.body} ${css.pageBody}` : css.body}>
            {state.status === 'loading' ? <p className={css.readOnly} role="status">{t('loading')}</p> : null}
            {state.status === 'unavailable' ? (
              <div className={css.failure}>
                <p className={css.readOnly} role="status">{t('unavailable')}</p>
                <button type="button" className={css.discard} onClick={props.reload}>{t('retry')}</button>
              </div>
            ) : null}
            {state.status === 'ready' ? (
              <>
                {!state.writable ? <p className={css.readOnly} role="status">{t('readOnly')}</p> : null}
                <label className={css.field}>
                  <span className={css.fieldHead}>
                    <span className={css.label}>{t('enabled')}</span>
                    <input
                      type="checkbox"
                      className={css.toggle}
                      checked={state.enabled}
                      disabled={!state.writable || state.saving}
                      onChange={(event) => { props.edit({ enabled: event.target.checked }) }}
                    />
                  </span>
                  <span className={css.hint}>{t('enabledHint')}</span>
                </label>
                <label className={state.enabled ? css.field : `${css.field} ${css.fieldDisabled}`}>
                  <span className={css.fieldHead}>
                    <span className={css.label}>{t('logarithmicFade')}</span>
                    <input
                      type="checkbox"
                      className={css.toggle}
                      checked={state.logarithmicFade}
                      disabled={!state.writable || state.saving || !state.enabled}
                      onChange={(event) => { props.edit({ logarithmicFade: event.target.checked }) }}
                    />
                  </span>
                  <span className={css.hint}>{t('logarithmicFadeHint')}</span>
                </label>
                {/* 动效偏好是一组单选按钮，所以这一行用 div：
                    若把选项 label 嵌套进字段 <label>，就是非法 HTML
                    （label 套 label），浏览器会把内部点击导向别处，
                    使 React 始终收不到 onChange。 */}
                <div className={state.enabled ? css.field : `${css.field} ${css.fieldDisabled}`}>
                  <span className={css.fieldHead}>
                    <span className={css.label}>{t('motionPreference')}</span>
                  </span>
                  <span className={css.hint}>{t('motionPreferenceHint')}</span>
                  <span className={css.choiceRow} role="radiogroup" aria-label={t('motionPreference')}>
                    {([
                      ['auto', 'motionAuto', 'motionAutoHint'],
                      ['force-smooth', 'motionForceSmooth', 'motionForceSmoothHint'],
                      ['force-reduced', 'motionForceReduced', 'motionForceReducedHint'],
                    ] as const).map(([value, label, hint]) => (
                      <label key={value} className={css.choice} title={t(hint)}>
                        <input
                          type="radio"
                          className={css.choiceInput}
                          name="smooth-stream-motion"
                          checked={state.motionPreference === value}
                          disabled={!state.writable || state.saving || !state.enabled}
                          onChange={() => { props.edit({ motionPreference: value }) }}
                        />
                        {t(label)}
                      </label>
                    ))}
                  </span>
                </div>
                <div className={state.enabled ? css.field : `${css.field} ${css.fieldDisabled}`}>
                  <span className={css.fieldHead}>
                    <span className={css.label}>{t('preset')}</span>
                  </span>
                  <span className={css.hint}>{t('presetHint')}</span>
                  <span className={css.choiceRow} role="radiogroup" aria-label={t('preset')}>
                    {([
                      ['realtime', 'presetRealtime', 'presetRealtimeHint'],
                      ['balanced', 'presetBalanced', 'presetBalancedHint'],
                      ['silky', 'presetSilky', 'presetSilkyHint'],
                    ] as const).map(([value, label, hint]) => (
                      <label key={value} className={css.choice} title={t(hint)}>
                        <input
                          type="radio"
                          className={css.choiceInput}
                          name="smooth-stream-preset"
                          checked={state.preset === value}
                          disabled={!state.writable || state.saving || !state.enabled}
                          onChange={() => { props.edit({ preset: value }) }}
                        />
                        {t(label)}
                      </label>
                    ))}
                  </span>
                </div>
                <div className={state.enabled ? css.field : `${css.field} ${css.fieldDisabled}`}>
                  <span className={css.label}>{t('foldBehavior')}</span>
                  <FoldRow
                    t={t}
                    label="thinkRunning"
                    hint="thinkRunningHint"
                    name="smooth-stream-think-running"
                    value={state.thinkRunning}
                    options={[['expanded', 'foldExpanded'], ['collapsed', 'foldCollapsed']]}
                    disabled={!state.writable || state.saving || !state.enabled}
                    onPick={(value) => { props.edit({ thinkRunning: value }) }}
                  />
                  <FoldRow
                    t={t}
                    label="thinkSettled"
                    hint="thinkSettledHint"
                    name="smooth-stream-think-settled"
                    value={state.thinkSettled}
                    options={[['expanded', 'foldExpanded'], ['collapsed', 'foldCollapsed']]}
                    disabled={!state.writable || state.saving || !state.enabled}
                    onPick={(value) => { props.edit({ thinkSettled: value }) }}
                  />
                  <FoldRow
                    t={t}
                    label="thinkHeight"
                    hint="thinkHeightHint"
                    name="smooth-stream-think-height"
                    value={state.thinkHeight}
                    options={[['limited', 'foldLimited'], ['full', 'foldFull']]}
                    disabled={!state.writable || state.saving || !state.enabled}
                    onPick={(value) => { props.edit({ thinkHeight: value }) }}
                  />
                  <FoldRow
                    t={t}
                    label="turnFold"
                    hint="turnFoldHint"
                    name="smooth-stream-turn-fold"
                    value={state.turnFold}
                    options={[['follow', 'foldFollow'], ['expanded', 'foldKeep'], ['collapsed', 'foldCollapse']]}
                    disabled={!state.writable || state.saving || !state.enabled}
                    onPick={(value) => { props.edit({ turnFold: value }) }}
                  />
                </div>
                <label className={state.debugAvailable ? css.field : `${css.field} ${css.fieldDisabled}`}>
                  <span className={css.fieldHead}>
                    <span className={css.label}>{t('debugEnabled')}</span>
                    <input
                      type="checkbox"
                      className={css.toggle}
                      checked={state.debugEnabled}
                      disabled={!state.debugAvailable || !state.writable || state.saving}
                      onChange={(event) => { props.edit({ debugEnabled: event.target.checked }) }}
                    />
                  </span>
                  <span className={css.hint}>{state.debugAvailable ? t('debugEnabledHint') : t('debugUnavailable')}</span>
                </label>
                <div className={css.updateRow}>
                  <span className={css.updateCopy}>
                    <span className={css.label}>{t('updates')}</span>
                    <span className={css.hint}>
                      {state.restartRequired
                        ? t('restartRequired')
                        : state.installation === 'npm' ? t('updateHint')
                          : state.installation === 'development' ? t('developmentBuild') : t('updateUnavailable')}
                    </span>
                  </span>
                  <button
                    type="button"
                    className={css.update}
                    disabled={!state.canUpgrade || state.upgrading || state.restartRequired}
                    title={state.canUpgrade ? undefined : t('updateUnavailable')}
                    onClick={props.upgrade}
                  >
                    <span aria-hidden="true"><IconRefresh /></span>
                    {t(state.upgrading ? 'updating' : 'update')}
                  </button>
                </div>
                {state.upgradeFailed ? <p className={css.failed} role="status">{t('updateFailed')}</p> : null}
                <div className={css.footer}>
                  {state.failed ? <p className={css.failed} role="status">{t('saveFailed')}</p> : null}
                  <button
                    type="button"
                    className={css.discard}
                    disabled={!state.dirty || state.saving}
                    onClick={props.discard}
                  >
                    {t('discard')}
                  </button>
                  <button
                    type="button"
                    className={css.save}
                    disabled={blocked}
                    onClick={props.save}
                  >
                    {t(state.saving ? 'saving' : 'save')}
                  </button>
                </div>
              </>
            ) : null}
          </div>
        )
        : null}
    </li>
  )
}
