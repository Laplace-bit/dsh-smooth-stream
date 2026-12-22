import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { BUBBLE_CHANNEL, DEFAULT_BUBBLE_SETTINGS, isBubbleSettings, type BubbleSettings, type BubbleSettingsView } from '../settings.ts'

export interface BubbleSettingsApi {
  read(): Promise<BubbleSettingsView>
  write(settings: BubbleSettings): Promise<BubbleSettingsView>
}

export interface BubbleSettingsState extends BubbleSettingsView {
  status: 'loading' | 'ready' | 'error'
  saving: boolean
  error: string | null
}

export function createBubbleSettingsApi(connection: ConnectionHandle): BubbleSettingsApi {
  const request = async (method: string, payload: object): Promise<BubbleSettingsView> => {
    const result = await connection.rpc.call(BUBBLE_CHANNEL, method, payload)
    if (!result.ok) throw new Error(result.error.message)
    const value = result.value as Partial<BubbleSettingsView> | null
    if (!value || !isBubbleSettings(value.settings) || typeof value.writable !== 'boolean') {
      throw new Error('Invalid smooth-bubble settings response')
    }
    return { settings: value.settings, writable: value.writable, diagnosticsEnabled: value.diagnosticsEnabled === true }
  }
  return { read: () => request('read', {}), write: settings => request('write', settings) }
}

export class BubbleSettingsController {
  private state: BubbleSettingsState = {
    status: 'loading', saving: false, error: null, writable: false, settings: DEFAULT_BUBBLE_SETTINGS,
  }
  private readonly listeners = new Set<() => void>()
  private generation = 0

  constructor(private readonly api: BubbleSettingsApi) {}

  getSnapshot = (): BubbleSettingsState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(patch: Partial<BubbleSettingsState>): void {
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

  save = async (settings: BubbleSettings): Promise<void> => {
    if (this.state.status !== 'ready' || !this.state.writable || this.state.saving || !isBubbleSettings(settings)) return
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
