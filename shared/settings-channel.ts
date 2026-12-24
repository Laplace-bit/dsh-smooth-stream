/**
 * 插件自有 settings RPC channel 的 Host 侧注册。
 *
 * 文档给出的路径是 `connection.rpc.handle()`，这里优先尝试它：该服务
 * 掌握 channel 的信任策略及其物理路由。部分已发布的内核版本会在该服务
 * 内部通过一个从未注入过它的 Context 解析 `webServer`，于是调用抛出
 * （`cannot get property "webServer" without inject`），channel 永远不会
 * 被挂载——浏览器随后会把设置卡片报告为不可达。
 *
 * 当服务调用失败时，本模块会把同样的绝对 channel 前缀直接挂到
 * `webServer` 上，置于 connection 服务自身的请求栅栏之后，并使用文档规定的
 * 请求/响应信封。这里没有任何地方放松该栅栏：没有
 * `requestRejection` 的内核会失效关闭，而不是把 channel 暴露给任何
 * 能访问该端口的人。服务调用恢复后，该回退会自行退场。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

/** 该 channel 缓冲的最大请求体；settings 负载都很小。 */
const MAX_REQUEST_BYTES = 1 << 20

/** Connection 路由接受的 endpoint 段格式，此处照抄一份。 */
const ENDPOINT_SEGMENT = /^[A-Za-z0-9_$.-]+$/

/** 浏览器调用方发送的信封判别字段。 */
const CLIENT_REQUEST = 'client-request'

/** 浏览器调用方期望收到的信封判别字段。 */
const SERVER_RESPONSE = 'server-response'

/** 一个已解码的浏览器请求。 */
interface RequestEnvelope {
  readonly rpcId: string
  readonly method: string
  readonly payload: unknown
}

/** 本模块依赖的 Host Connection handle 子集。 */
interface ChannelConnection {
  readonly rpc?: {
    handle?: (
      channel: string,
      handler: ConnectionRpcHandler,
      options: { readonly authority: 'loopback' },
    ) => unknown
  }
  readonly requestRejection?: (request: unknown) => 401 | 403 | undefined
}

/** 本模块依赖的 Web 服务器服务子集。 */
interface ChannelWebServer {
  register(route: WebRoute): () => void
}

/** 请求体读取结果，保持区分以便回复能指出真实失败原因。 */
type BodyRead =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'too-large' }

/**
 * 在内核能力最强的路径上注册 settings RPC channel。
 * 注册是 `ctx` 的一个 effect，因此在任一路径上，channel 的生命周期
 * 都由调用方的 fiber 持有。
 * @param ctx - 携带 `connection` 的 Host context，已组合时也携带 `webServer`。
 * @param channel - 绝对 channel 前缀，例如 `/smooth-stream`。
 * @param handler - 该 channel 上每个 endpoint 的解码后处理函数。
 * @returns 撤回该 channel 的 Disposer。
 */
export function registerSettingsChannel(
  ctx: Context,
  channel: string,
  handler: ConnectionRpcHandler,
): () => void {
  const connection = ctx.get('connection') as ChannelConnection | undefined
  return ctx.effect(() => {
    const viaService = tryServiceChannel(connection, channel, handler)
    if (viaService !== undefined) return viaService
    return mountDirectRoute(ctx, connection, channel, handler)
  }, `dsh-smooth-stream: ${channel} RPC channel`)
}

/**
 * 尝试服务自有的注册方式，这是唯一同时携带内核自身 channel 策略的路径。
 * @returns 成功时返回 Disposer；内核无法挂载时返回 `undefined`。
 */
function tryServiceChannel(
  connection: ChannelConnection | undefined,
  channel: string,
  handler: ConnectionRpcHandler,
): (() => void) | undefined {
  const rpc = connection?.rpc
  if (rpc === undefined || typeof rpc.handle !== 'function') return undefined
  try {
    const release = rpc.handle(channel, handler, { authority: 'loopback' })
    if (typeof release !== 'function') return undefined
    return () => { void (release as () => unknown)() }
  } catch (error) {
    // 无法在服务内解析 `webServer` 的内核会在此抛出；
    // 下面的直接路由让卡片在该内核上仍可访问。
    console.warn(
      `[dsh-smooth-stream] connection.rpc.handle() could not mount ${channel}; `
      + 'falling back to a directly registered route',
      error,
    )
    return undefined
  }
}

/**
 * 把 channel 前缀挂载到 Web 服务器上。
 *
 * 该回退使用与服务自有路由相同的请求栅栏。
 * Index token 交换不会为单独注册的路由做认证。
 * @throws 当 connection 栅栏或 Web 服务器不可用时抛出。
 */
function mountDirectRoute(
  ctx: Context,
  connection: ChannelConnection | undefined,
  channel: string,
  handler: ConnectionRpcHandler,
): () => void {
  const webServer = ctx.get('webServer') as ChannelWebServer | undefined
  const reject = connection?.requestRejection
  if (webServer === undefined || typeof webServer.register !== 'function') {
    throw new Error(`dsh-smooth-stream: webServer is unavailable, so ${channel} cannot be mounted`)
  }
  if (typeof reject !== 'function') {
    throw new Error(
      `dsh-smooth-stream: connection.requestRejection is unavailable, so ${channel} `
      + 'cannot be mounted behind the connection trust fence',
    )
  }
  return webServer.register({
    kind: 'prefix',
    path: channel,
    handler: async (req, res) => {
      const rejection = reject.call(connection, req)
      if (rejection !== undefined) {
        res.writeHead(rejection)
        res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      await answer(req, res, channel, handler)
    },
  })
}

/**
 * 解码一个请求信封、分发并写回解码后的回复。
 * 与 Connection 路由自身的载体规则一致：method 与 endpoint 必须
 * 匹配，body 必须是 JSON；只有 endpoint 失败算结果，传输失败则算状态码。
 */
async function answer(
  req: Parameters<WebRoute['handler']>[0],
  res: Parameters<WebRoute['handler']>[1],
  channel: string,
  handler: ConnectionRpcHandler,
): Promise<void> {
  const endpoint = endpointOf(channel, req.url)
  if (req.method !== 'POST' || endpoint === undefined) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  const mediaType = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') {
    res.writeHead(415)
    res.end('content type must be application/json')
    return
  }
  const body = await readBody(req)
  if (body.kind === 'too-large') {
    res.writeHead(413)
    res.end('request body too large')
    return
  }
  if (body.kind === 'invalid') {
    res.writeHead(400)
    res.end('body is not JSON')
    return
  }
  const envelope = requestEnvelope(body.value)
  if (envelope === undefined) {
    write(res, rpcIdOf(body.value), {
      ok: false,
      error: {
        code: 'gateway/bad-request',
        message: 'invalid client-request message',
        details: { issues: [] },
      },
    })
    return
  }
  if (envelope.method !== endpoint) {
    write(res, envelope.rpcId, {
      ok: false,
      error: {
        code: 'gateway/bad-request',
        message: `method ${JSON.stringify(envelope.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
        details: { issues: [] },
      },
    })
    return
  }
  const controller = new AbortController()
  res.on('close', () => { controller.abort() })
  try {
    write(res, envelope.rpcId, await handler(endpoint, envelope.payload, controller.signal))
  } catch (error) {
    res.writeHead(500)
    res.end(`handler failure: ${String(error)}`)
  }
}

/**
 * 为一个请求路径解析出相对 channel 的 endpoint。
 * @returns endpoint；当路径不在 channel 内，或包含 Connection 路由
 * 会拒绝的段时返回 `undefined`。
 */
function endpointOf(channel: string, rawUrl: string | undefined): string | undefined {
  const pathname = new URL(rawUrl ?? '/', 'http://dsh.internal').pathname
  if (!pathname.startsWith(`${channel}/`)) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  const segments = endpoint.split('/')
  if (segments.some(segment =>
    segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT.test(segment))) {
    return undefined
  }
  return endpoint
}

/** 结构化一个已解码的请求，拒绝任何调用方不可能发出的内容。 */
function requestEnvelope(value: unknown): RequestEnvelope | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.type !== CLIENT_REQUEST) return undefined
  if (typeof record.rpcId !== 'string' || typeof record.method !== 'string') return undefined
  return { rpcId: record.rpcId, method: record.method, payload: record.payload }
}

/** 取回格式错误信封中的关联 id，以便调用方匹配。 */
function rpcIdOf(value: unknown): string {
  const raw = (value as { rpcId?: unknown } | null)?.rpcId
  return typeof raw === 'string' ? raw : 'invalid-request'
}

/** 按浏览器调用方解析的信封格式写回一个已解码的回复。 */
function write(
  res: Parameters<WebRoute['handler']>[1],
  rpcId: string,
  result: unknown,
): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: SERVER_RESPONSE, rpcId, result }))
}

/** 缓冲一个请求体，同时拒绝格式错误的 JSON 与无上限的输入。 */
async function readBody(req: Parameters<WebRoute['handler']>[0]): Promise<BodyRead> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    bytes += buffer.length
    if (bytes > MAX_REQUEST_BYTES) return { kind: 'too-large' }
    chunks.push(buffer)
  }
  try {
    return { kind: 'value', value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { kind: 'invalid' }
  }
}
