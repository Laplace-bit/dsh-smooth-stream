/**
 * Host half mounts its settings channel even when the kernel's own
 * `connection.rpc.handle()` cannot resolve `webServer` from inside that
 * service. The browser then reaches the card instead of reporting the
 * connection as unable to read plugin settings.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler, ConnectionRpcHandlerOptions } from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import * as DshSettings from '@deepseek-ai/dsh-settings'
const { SettingsProvider } = DshSettings
type SettingsNamespace = DshSettings.SettingsNamespace
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STREAM_PACKAGE_VERSION } from '../src/package-meta.ts'
import { apply, Config } from '../src/plugin.ts'
import { STREAM_SETTINGS_RPC, STREAM_SETTINGS_RPC_CHANNEL } from '../src/settings-api.ts'
import { DEFAULT_STREAM_SETTINGS, STREAM_SETTINGS_NS } from '../src/settings.ts'

/** In-memory settings provider -- same shape as the Harness's own specs. */
class MemorySettings extends SettingsProvider {
  readonly writable = true
  protected load(): Promise<Record<string, unknown>> { return Promise.resolve({}) }
  protected persist(_ns: SettingsNamespace, _section: Record<string, unknown>): Promise<void> {
    return Promise.resolve()
  }
}

/** One recorded reply, so a route can be driven without a real socket. */
interface Exchange {
  status: number
  body: string
}

/** Web server stand-in that records routes and drops them on disposal. */
function fakeWebServer(routes: WebRoute[]): {
  register(route: WebRoute): () => void
  tapIndex(): () => void
} {
  return {
    register(route: WebRoute): () => void {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
    tapIndex(): () => void { return () => {} },
  }
}

/**
 * Mount the Host half over a connection service whose `rpc.handle()` fails the
 * way the broken kernel generation does.
 * @param fenced - whether the fake connection also exposes its request fence.
 */
async function mountHost(fenced: boolean): Promise<{ ctx: Context; routes: WebRoute[]; dispose: () => Promise<void> }> {
  const ctx = new Context()
  ctx.baseUrl = `${pathToFileURL(process.cwd()).href}/`
  const routes: WebRoute[] = []
  ctx.provide('webServer', fakeWebServer(routes) as never)
  ctx.provide('connection', {
    rpc: {
      handle(_channel: string, _handler: ConnectionRpcHandler, _options: ConnectionRpcHandlerOptions): () => Promise<void> {
        throw new Error('cannot get property "webServer" without inject')
      },
    },
    ...fenced
      ? {
        requestRejection(request: unknown): 401 | undefined {
          return (request as IncomingMessage).headers.cookie === undefined ? 401 : undefined
        },
      }
      : {},
  } as never)
  await ctx.plugin(MemorySettings).await()
  const fiber = ctx.plugin({ apply, Config })
  await fiber.await()
  return { ctx, routes, dispose: () => fiber.dispose() }
}

const mounted: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of mounted.splice(0)) await dispose()
})

/** Drive one route with a request envelope and capture the reply. */
async function call(
  route: WebRoute,
  endpoint: string,
  payload: unknown,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Exchange> {
  const method = options.method ?? 'POST'
  const headers = options.headers ?? { 'content-type': 'application/json', cookie: 'dsh=browser' }
  const body = options.body
    ?? JSON.stringify({ type: 'client-request', rpcId: 'probe-1', method: endpoint, payload })
  const req = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage
  req.method = method
  req.url = `${STREAM_SETTINGS_RPC_CHANNEL}/${endpoint}`
  req.headers = headers
  const state: Exchange = { status: 0, body: '' }
  const res = {
    writeHead(status: number) { state.status = status; return res },
    end(value?: string) { state.body = value ?? '' },
    on() { return res },
  } as unknown as ServerResponse
  await route.handler(req, res)
  return state
}

describe('smooth-stream settings channel fallback', () => {
  it('prefers the service channel with both services injected on modern settings', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    const webServer = fakeWebServer(routes)
    ctx.provide('webServer', webServer as never)
    ctx.provide('settings', { settings: {} } as never)
    let handler: ConnectionRpcHandler | undefined
    let removed = 0
    class Connection extends Service {
      constructor(ctx: Context) { super(ctx, 'connection') }
      get rpc() {
        const owner = this.ctx
        return {
          handle(channel: string, callback: ConnectionRpcHandler) {
            expect(owner.webServer).toBe(webServer)
            expect(channel).toBe(STREAM_SETTINGS_RPC_CHANNEL)
            handler = callback
            return () => { removed += 1 }
          },
        }
      }
    }
    await ctx.plugin(Connection).await()
    const fiber = ctx.plugin({ apply, Config })
    await fiber.await()
    mounted.push(() => fiber.dispose())
    expect(handler).toBeTypeOf('function')
    expect(routes).toEqual([])
    expect(await handler!(STREAM_SETTINGS_RPC.read, {}, new AbortController().signal))
      .toMatchObject({ ok: true, value: { writable: false, controlScroll: false } })
    await fiber.dispose()
    mounted.pop()
    expect(removed).toBe(1)
  })

  it('mounts the channel directly when the connection service cannot, and serves the settings', async () => {
    const host = await mountHost(true)
    mounted.push(host.dispose)

    const route = host.routes.find(candidate => candidate.path === STREAM_SETTINGS_RPC_CHANNEL)
    expect(route).toMatchObject({ kind: 'prefix', path: STREAM_SETTINGS_RPC_CHANNEL })

    const read = await call(route as WebRoute, STREAM_SETTINGS_RPC.read, {})
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body)).toEqual({
      type: 'server-response',
      rpcId: 'probe-1',
      result: {
        ok: true,
        value: {
          version: STREAM_PACKAGE_VERSION,
          installation: 'unmanaged',
          writable: true,
          enabled: DEFAULT_STREAM_SETTINGS.enabled,
          controlScroll: DEFAULT_STREAM_SETTINGS.controlScroll,
          preset: DEFAULT_STREAM_SETTINGS.preset,
          motionPreference: DEFAULT_STREAM_SETTINGS.motionPreference,
          thinkRunning: DEFAULT_STREAM_SETTINGS.thinkRunning,
          thinkSettled: DEFAULT_STREAM_SETTINGS.thinkSettled,
          thinkHeight: DEFAULT_STREAM_SETTINGS.thinkHeight,
          turnFold: DEFAULT_STREAM_SETTINGS.turnFold,
          logarithmicFade: DEFAULT_STREAM_SETTINGS.logarithmicFade,
          canUpgrade: false,
        },
      },
    })

    const write = await call(route as WebRoute, STREAM_SETTINGS_RPC.write, {
      enabled: false,
      controlScroll: true,
      thinkRunning: 'expanded',
    })
    expect(JSON.parse(write.body)).toMatchObject({
      result: { ok: true, value: { enabled: false, controlScroll: true } },
    })
    expect(host.ctx.settings.get(STREAM_SETTINGS_NS as SettingsNamespace))
      .toMatchObject({ enabled: false, controlScroll: true })

    await host.dispose()
    mounted.pop()
    expect(host.routes).toEqual([])
  })

  it('keeps the connection request fence and the router rules on the direct route', async () => {
    const host = await mountHost(true)
    mounted.push(host.dispose)
    const route = host.routes.find(candidate => candidate.path === STREAM_SETTINGS_RPC_CHANNEL) as WebRoute

    const anonymous = await call(route, STREAM_SETTINGS_RPC.read, {}, { headers: { 'content-type': 'application/json' } })
    expect(anonymous).toEqual({ status: 401, body: 'unauthorized' })

    const wrongMethod = await call(route, STREAM_SETTINGS_RPC.read, {}, { method: 'GET' })
    expect(wrongMethod.status).toBe(404)

    const wrongType = await call(route, STREAM_SETTINGS_RPC.read, {}, { headers: { 'content-type': 'text/plain', cookie: 'dsh=browser' } })
    expect(wrongType.status).toBe(415)

    const notJson = await call(route, STREAM_SETTINGS_RPC.read, {}, { body: 'not json' })
    expect(notJson.status).toBe(400)

    const mismatched = await call(route, STREAM_SETTINGS_RPC.read, {}, {
      body: JSON.stringify({ type: 'client-request', rpcId: 'probe-2', method: 'settings.write', payload: {} }),
    })
    expect(JSON.parse(mismatched.body)).toMatchObject({
      rpcId: 'probe-2',
      result: { ok: false, error: { code: 'gateway/bad-request' } },
    })

    const malformed = await call(route, STREAM_SETTINGS_RPC.read, {}, { body: JSON.stringify({ rpcId: 7 }) })
    expect(JSON.parse(malformed.body)).toMatchObject({
      rpcId: 'invalid-request',
      result: { ok: false, error: { code: 'gateway/bad-request' } },
    })
  })

  it('fails closed instead of exposing the channel without the connection fence', async () => {
    const host = await mountHost(false)
    mounted.push(host.dispose)
    expect(host.routes).toEqual([])
    // The plugin still applies: only the card's read is unavailable.
    expect(host.ctx.settings.get(STREAM_SETTINGS_NS as SettingsNamespace)).toEqual(DEFAULT_STREAM_SETTINGS)
  })
})

describe('smooth-stream settings channel on dsh 0.2.x', () => {
  /**
   * Mount the Host half over a 0.2.x-shaped settings service — present, but
   * without the legacy `register` capability — so the read-only branch serves
   * the card from the composition config.
   */
  async function mountHost02(config?: { controlScroll?: boolean }, connected = true): Promise<{ dispose: () => Promise<void>; routes: WebRoute[] }> {
    const ctx = new Context()
    ctx.baseUrl = `${pathToFileURL(process.cwd()).href}/`
    const routes: WebRoute[] = []
    ctx.provide('webServer', fakeWebServer(routes) as never)
    ctx.provide('settings', { settings: {} } as never)
    if (connected) {
      ctx.provide('connection', {
        requestRejection(request: IncomingMessage) {
          return request.headers.cookie === undefined ? 401 : undefined
        },
      } as never)
    }
    // The schema fills omitted fields, so a partial overlay-style config is
    // valid at runtime; the cast only widens cordis's fully-resolved type.
    const fiber = ctx.plugin({ apply, Config }, config as never)
    await fiber.await()
    return { routes, dispose: () => fiber.dispose() }
  }

  afterEach(async () => {
    for (const dispose of mounted.splice(0)) await dispose()
  })

  const readView = async (routes: WebRoute[]): Promise<Record<string, unknown>> => {
    const route = routes.find(candidate => candidate.path === STREAM_SETTINGS_RPC_CHANNEL)
    expect(route).toMatchObject({ kind: 'prefix', path: STREAM_SETTINGS_RPC_CHANNEL })
    const read = await call(route as WebRoute, STREAM_SETTINGS_RPC.read, {})
    expect(read.status).toBe(200)
    return (JSON.parse(read.body) as { result: { value: Record<string, unknown> } }).result.value
  }

  it('defaults the takeover off — native bottom-follow — on the read-only branch', async () => {
    const host = await mountHost02()
    mounted.push(host.dispose)
    const view = await readView(host.routes)
    expect(view).toMatchObject({ writable: false, controlScroll: false, enabled: true })
  })

  it('restores the takeover when the overlay config asks for it', async () => {
    const host = await mountHost02({ controlScroll: true })
    mounted.push(host.dispose)
    const view = await readView(host.routes)
    expect(view).toMatchObject({ writable: false, controlScroll: true })
  })

  it('waits for connection instead of mounting an unauthenticated modern channel', async () => {
    const host = await mountHost02(undefined, false)
    mounted.push(host.dispose)
    expect(host.routes).toEqual([])
  })
})

/** Web server provided by its own fiber, as the shipped Web composition does. */
class SiblingWebServer extends Service {
  readonly routes: WebRoute[] = []

  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }

  register(route: WebRoute): () => void {
    this.routes.push(route)
    return () => {
      const index = this.routes.indexOf(route)
      if (index >= 0) this.routes.splice(index, 1)
    }
  }

  tapIndex(): () => void { return () => {} }
}

/**
 * Connection shaped like `dsh` 0.2.2-rc.1: the service resolves `webServer`
 * from its
 * own definition Context, which injects only `credentials`. A caller cannot
 * make this work by injecting `webServer` itself, so the plugin must fall back
 * without treating the kernel gap as a failure.
 */
class KernelGapConnection extends Service {
  attempts = 0

  constructor(ctx: Context) {
    super(ctx, 'connection')
  }

  get rpc() {
    const owner = this.ctx
    return {
      handle: (channel: string) => {
        this.attempts += 1
        const webServer = (owner as unknown as { webServer: SiblingWebServer }).webServer
        return owner.effect(
          () => webServer.register({ kind: 'prefix', path: channel, handler: async () => {} }),
          'test: kernel gap channel',
        )
      },
    }
  }

  requestRejection(): undefined { return undefined }
}

describe('smooth-stream settings channel on a provider-fiber kernel', () => {
  afterEach(async () => {
    for (const dispose of mounted.splice(0)) await dispose()
    vi.restoreAllMocks()
  })

  it('falls back quietly when connection resolves webServer from its own fiber', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ctx = new Context()
    ctx.baseUrl = `${pathToFileURL(process.cwd()).href}/`
    ctx.provide('settings', { settings: {} } as never)
    ctx.plugin({ apply: (webCtx: Context) => { new SiblingWebServer(webCtx) } })
    const connectionFiber = ctx.plugin({ apply: (connectionCtx: Context) => { new KernelGapConnection(connectionCtx) } })
    await connectionFiber.await()
    const connection = ctx.get('connection') as unknown as KernelGapConnection
    const fiber = ctx.plugin({ apply, Config })
    await fiber.await()
    mounted.push(() => fiber.dispose())

    // The service call failed exactly like the kernel does, and the plugin did
    // not report that capability gap as an error.
    expect(connection.attempts).toBe(1)
    expect(warn).not.toHaveBeenCalled()

    const webServer = ctx.get('webServer') as unknown as SiblingWebServer
    const route = webServer.routes.find(candidate => candidate.path === STREAM_SETTINGS_RPC_CHANNEL)
    expect(route).toMatchObject({ kind: 'prefix', path: STREAM_SETTINGS_RPC_CHANNEL })

    const read = await call(route as WebRoute, STREAM_SETTINGS_RPC.read, {})
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body)).toMatchObject({ result: { ok: true, value: { enabled: true } } })
  })

  it('still reports a real registration failure instead of swallowing it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ctx = new Context()
    ctx.baseUrl = `${pathToFileURL(process.cwd()).href}/`
    ctx.provide('settings', { settings: {} } as never)
    ctx.plugin({ apply: (webCtx: Context) => { new SiblingWebServer(webCtx) } })
    class BrokenConnection extends Service {
      constructor(connectionCtx: Context) { super(connectionCtx, 'connection') }
      get rpc() {
        return { handle: () => { throw new Error('channel policy rejected the registration') } }
      }
      requestRejection(): undefined { return undefined }
    }
    const connectionFiber = ctx.plugin({ apply: (connectionCtx: Context) => { new BrokenConnection(connectionCtx) } })
    await connectionFiber.await()
    const fiber = ctx.plugin({ apply, Config })
    await fiber.await()
    mounted.push(() => fiber.dispose())

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('falling back to a directly registered route')
    const webServer = ctx.get('webServer') as unknown as SiblingWebServer
    expect(webServer.routes.some(candidate => candidate.path === STREAM_SETTINGS_RPC_CHANNEL)).toBe(true)
  })
})
