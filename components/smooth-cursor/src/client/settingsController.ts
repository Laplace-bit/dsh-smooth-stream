import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { CURSOR_CHANNEL, DEFAULT_CURSOR_SETTINGS, isCursorSettings, type CursorSettings, type CursorSettingsView } from '../settings.ts'

export interface CursorSettingsApi {
  read(): Promise<CursorSettingsView>
  write(settings: CursorSettings): Promise<CursorSettingsView>
}

export interface CursorSettingsState extends CursorSettingsView {
  status: 'loading' | 'ready' | 'error'
  saving: boolean
  error: string | null
}

export function createCursorSettingsApi(connection: ConnectionHandle): CursorSettingsApi {
  const request = async (method: string, payload: object): Promise<CursorSettingsView> => {
    const result = await connection.rpc.call(CURSOR_CHANNEL, method, payload)
    if (!result.ok) throw new Error(result.error.message)
    const value = result.value as Partial<CursorSettingsView> | null
    if (!value || !isCursorSettings(value.settings) || typeof value.writable !== 'boolean') {
      throw new Error('Invalid smooth-cursor settings response')
    }
    return { settings: value.settings, writable: value.writable }
  }
  return { read: () => request('read', {}), write: settings => request('write', settings) }
}

export class CursorSettingsController {
  private state: CursorSettingsState = {
    status: 'loading', saving: false, error: null, writable: false, settings: DEFAULT_CURSOR_SETTINGS,
  }
  private readonly listeners = new Set<() => void>()
  private generation = 0

  constructor(private readonly api: CursorSettingsApi) {}

  getSnapshot = (): CursorSettingsState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(patch: Partial<CursorSettingsState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  load = async (): Promise<void> => {
    const generation = ++this.generation
    this.publish({ status: 'loading', saving: false, error: null })
    try {
      const view = await this.api.read()
      if (generation === this.generation) this.publish({ ...view, status: 'ready' })
    } catch (error) {
      if (generation === this.generation) this.publish({ status: 'error', error: String(error) })
    }
  }

  save = async (settings: CursorSettings): Promise<void> => {
    if (this.state.status !== 'ready' || !this.state.writable || this.state.saving || !isCursorSettings(settings)) return
    const generation = this.generation
    this.publish({ saving: true, error: null })
    try {
      const view = await this.api.write(settings)
      if (generation === this.generation) this.publish({ ...view, saving: false })
    } catch (error) {
      if (generation === this.generation) this.publish({ saving: false, error: String(error) })
    }
  }

  stop(): void {
    this.generation++
    this.listeners.clear()
  }
}
