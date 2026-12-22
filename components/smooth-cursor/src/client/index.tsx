import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { DEFAULT_CURSOR_SETTINGS, type CursorSettings } from '../settings.ts'
import { installSmoothInputCursor } from './smoothInputCursor.ts'
import { createCursorSettingsApi, CursorSettingsController } from './settingsController.ts'
import { CursorSettingsPage, en, zh } from './SettingsPage.tsx'

export const inject = ['slots']

interface RowSlots {
  inject(name: string, register: () => unknown): unknown
  register(options: Record<string, unknown>, component: unknown): unknown
}

export function apply(ctx: ClientContext): void {
  let preferences: CursorSettings = DEFAULT_CURSOR_SETTINGS
  let disposeCursor = installSmoothInputCursor(preferences)
  ctx.effect(() => () => { disposeCursor() }, 'dsh-smooth-cursor: input caret')
  ctx.inject(['slots', 'locale', 'connection'], scope => {
    const controller = new CursorSettingsController(createCursorSettingsApi(scope.get('connection') as unknown as ConnectionHandle))
    const unsubscribe = controller.subscribe(() => {
      const state = controller.getSnapshot()
      if (state.status !== 'ready' || (state.settings.durationMs === preferences.durationMs && state.settings.blink === preferences.blink)) return
      preferences = state.settings
      disposeCursor()
      disposeCursor = installSmoothInputCursor(preferences)
    })
    scope.effect(() => scope.locale.register('settings.smoothCursor', { en, zh }), 'dsh-smooth-cursor: settings locale')
    const slots = scope.slots as unknown as RowSlots
    slots.inject('plugins.row.config', () => slots.register({
      name: 'plugins.row.config',
      key: 'dsh-smooth-stream#smooth-cursor',
      locale: 'settings.smoothCursor',
      inject: () => ({ controller }),
    }, CursorSettingsPage))
    void controller.load()
    return () => { unsubscribe(); controller.stop() }
  })
}
