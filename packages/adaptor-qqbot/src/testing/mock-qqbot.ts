/**
 * QQ's stand-in: one fake gateway connection plus one fake open API.
 *
 * It stands in at the boundary rather than at the network: it listens on no port
 * and hands out a socket and a fetch instead, so every real path in the source —
 * token, identify, heartbeat, resume, dispatch fan-out, sending, media upload —
 * runs as written, with no port, no dependency and none of the flakiness a real
 * socket brings.
 *
 * It performs the protocol pleasantries by default (open → hello → identify →
 * READY, and every heartbeat ACKed), because most tests care about what happens
 * after a message arrives, not about the handshake. To test the handshake, switch
 * the matching auto* off and drive the frames yourself.
 *
 * @module @super110/adaptor-qqbot/testing/mock-qqbot
 */

import { TOKEN_URL } from '../api.ts'
import type { SocketFactory, SocketLike } from '../gateway.ts'
import { GatewayOp, type GatewayIdentify, type GatewayPayload, type GatewayResume, type QqbotMessage } from '../wire.ts'

/** One REST call, as this stand-in received it. */
export interface MockCall {
  /** What the adapter was doing: `token`, `send`, `upload`. */
  readonly op: string
  /** Path plus query string, without the host. */
  readonly path: string
  /** The Authorization header, so tests can prove where the credential travels. */
  readonly authorization: string
  /** The JSON body. */
  readonly params: Record<string, unknown>
}

export interface MockQqbotOptions {
  readonly appId?: string
  readonly clientSecret?: string
  /** The only access token this stand-in accepts. */
  readonly accessToken?: string
  /** How long the granted token lasts, in seconds. Short values exercise the refresh. */
  readonly expiresIn?: number
  /** The bot's own id, the one READY reports. */
  readonly botId?: string
  readonly botName?: string
  /** Open the socket automatically once created (on the next tick, like a real dial). */
  readonly autoOpen?: boolean
  /** Send op 10 HELLO automatically after open. */
  readonly autoHello?: boolean
  /** Send READY automatically after IDENTIFY (and RESUMED after RESUME). */
  readonly autoReady?: boolean
  /** ACK every heartbeat automatically. Turning it off simulates a half-dead connection. */
  readonly autoAck?: boolean
  /** The heartbeat interval HELLO reports. Defaults to 30s, slow enough for a short test. */
  readonly heartbeatIntervalMs?: number
  /** Make the token endpoint refuse the credentials. */
  readonly tokenError?: { readonly status: number; readonly code: number; readonly message: string }
  /** Make sending fail, to test how a 4xx and its code are handled. */
  readonly sendError?: { readonly status: number; readonly code: number; readonly message: string }
}

interface SocketHandlers {
  open: ((event: unknown) => void)[]
  close: ((event: unknown) => void)[]
  error: ((event: unknown) => void)[]
  message: ((event: unknown) => void)[]
}

/** One fake socket. Tests drive it directly: open / deliver / close. */
export class MockSocket implements SocketLike {
  readyState = 0
  /** The frames the client sent. */
  readonly sent: GatewayPayload[] = []
  /** The code used to close, so a test can tell whether we dropped it ourselves. */
  closedWith: number | undefined
  private readonly handlers: SocketHandlers = { open: [], close: [], error: [], message: [] }

  constructor(private readonly mock: MockQqbot) {}

  addEventListener(type: 'open' | 'close' | 'error' | 'message', handler: (event: unknown) => void): void {
    this.handlers[type].push(handler)
  }

  send(data: string): void {
    const frame = JSON.parse(data) as GatewayPayload
    this.sent.push(frame)
    this.mock.recordFrame(this, frame)
  }

  close(code = 1000): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.closedWith = code
    this.emit('close', { code })
  }

  /** Test side: turn the connection into an open one. */
  open(): void {
    this.readyState = 1
    this.emit('open', {})
    this.mock.onOpen(this)
  }

  /** Test side: push one frame into the connection. */
  deliver(frame: unknown): void {
    if (this.readyState !== 1) return
    this.emit('message', { data: JSON.stringify(frame) })
  }

  /** Test side: push raw text, to test what happens when the peer sends something that is not JSON. */
  deliverRaw(text: string): void {
    if (this.readyState !== 1) return
    this.emit('message', { data: text })
  }

  /** Test side: drop the connection with a given close code, e.g. 4004 (wrong token). */
  fail(code: number): void {
    this.close(code)
  }

  private emit(type: keyof SocketHandlers, event: unknown): void {
    for (const handler of [...this.handlers[type]]) handler(event)
  }
}

export class MockQqbot {
  /** Every REST call, in order. */
  readonly calls: MockCall[] = []
  /** The socket created by each dial; a reconnect adds one. */
  readonly sockets: MockSocket[] = []
  /** The identify frames received, in order. */
  readonly identifies: GatewayIdentify[] = []
  /** The resume frames received, in order. */
  readonly resumes: GatewayResume[] = []
  /** The heartbeat payloads received (the sequence number, or null), in order. */
  readonly heartbeats: (number | null)[] = []
  private readonly appId: string
  private readonly clientSecret: string
  private readonly accessToken: string
  private readonly expiresIn: number
  private readonly botId: string
  private readonly botName: string
  private seq = 0
  private nextId = 1

  constructor(private readonly options: MockQqbotOptions = {}) {
    this.appId = options.appId ?? '102000000'
    this.clientSecret = options.clientSecret ?? 'mock-secret'
    this.accessToken = options.accessToken ?? 'mock-access-token'
    this.expiresIn = options.expiresIn ?? 7200
    this.botId = options.botId ?? '6158788878435714165'
    this.botName = options.botName ?? 'super110'
  }

  /** The bot's own id, as READY reports it. */
  get selfId(): string {
    return this.botId
  }

  /** The AppID this stand-in expects. */
  get expectedAppId(): string {
    return this.appId
  }

  /** The AppSecret this stand-in expects, for assertions about where it may show up. */
  get secret(): string {
    return this.clientSecret
  }

  /** The access token this stand-in accepts. */
  get token(): string {
    return this.accessToken
  }

  /** Hand this to QqbotSource as its socketFactory. */
  get socketFactory(): SocketFactory {
    return (): SocketLike => {
      const socket = new MockSocket(this)
      this.sockets.push(socket)
      if (this.options.autoOpen !== false) setTimeout(() => socket.open(), 0)
      return socket
    }
  }

  /** The latest connection. */
  get socket(): MockSocket | undefined {
    return this.sockets[this.sockets.length - 1]
  }

  /** Hand this to QqbotSource as its fetch. */
  get fetch(): typeof globalThis.fetch {
    return ((input: string | URL | Request, init?: RequestInit) => this.handle(String(input), init)) as typeof globalThis.fetch
  }

  /** The most recent call whose path includes this fragment. */
  lastCall(pathIncludes: string): MockCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const call = this.calls[i]
      if (call !== undefined && call.path.includes(pathIncludes)) return call
    }
    return undefined
  }

  /** Every call whose path includes this fragment. */
  allCalls(pathIncludes: string): MockCall[] {
    return this.calls.filter((call) => call.path.includes(pathIncludes))
  }

  /**
   * Push one group @-message, as if a member had just sent it.
   *
   * @returns the event body it built, for assertions.
   */
  injectGroupMessage(input: {
    groupOpenid?: string
    memberOpenid: string
    username?: string
    text?: string
    messageId?: string
    /** Set for another bot's message, which the core must refuse to answer. */
    bot?: boolean
    attachments?: readonly { filename: string; contentType?: string; size?: number }[]
  }): QqbotMessage {
    const message = this.messageOf({
      id: input.messageId ?? this.mintMessageId(),
      content: input.text ?? '',
      group_openid: input.groupOpenid ?? 'GROUP_OPENID_1',
      author: {
        id: input.memberOpenid,
        member_openid: input.memberOpenid,
        username: input.username ?? '某甲',
        ...(input.bot === true ? { bot: true } : {}),
      },
      ...(input.attachments === undefined ? {} : { attachments: this.attachmentsOf(input.attachments) }),
    })
    this.dispatch('GROUP_AT_MESSAGE_CREATE', message)
    return message
  }

  /** Push one single-chat message. */
  injectC2CMessage(input: {
    openid: string
    username?: string
    text?: string
    messageId?: string
    bot?: boolean
  }): QqbotMessage {
    const message = this.messageOf({
      id: input.messageId ?? this.mintMessageId(),
      content: input.text ?? '',
      author: {
        id: input.openid,
        user_openid: input.openid,
        username: input.username ?? '某甲',
        ...(input.bot === true ? { bot: true } : {}),
      },
    })
    this.dispatch('C2C_MESSAGE_CREATE', message)
    return message
  }

  /** Push one guild-channel @-message. The id it carries is a channel id, not a group OpenID. */
  injectChannelMessage(input: {
    channelId?: string
    authorId: string
    username?: string
    text?: string
    messageId?: string
  }): QqbotMessage {
    const message = this.messageOf({
      id: input.messageId ?? this.mintMessageId(),
      content: input.text ?? '',
      channel_id: input.channelId ?? 'CHANNEL_1',
      guild_id: 'GUILD_1',
      author: { id: input.authorId, username: input.username ?? '某甲' },
    })
    this.dispatch('AT_MESSAGE_CREATE', message)
    return message
  }

  /** Push any named dispatch event with a message body. */
  pushMessageEvent(event: string, message: QqbotMessage): void {
    this.dispatch(event, message)
  }

  /** Push one DISPATCH frame into the latest connection. */
  dispatch(event: string, data: unknown): void {
    this.seq += 1
    this.socket?.deliver({ op: GatewayOp.DISPATCH, t: event, s: this.seq, d: data, id: 'EVENT_' + String(this.seq) })
  }

  /** Push a frame with an arbitrary opcode. */
  push(frame: GatewayPayload): void {
    this.socket?.deliver(frame)
  }

  /** Drop the latest connection with a given close code. */
  closeSocket(code = 1001): void {
    this.socket?.fail(code)
  }

  /** What to do after an identify / resume / heartbeat arrives; the socket calls this. */
  recordFrame(socket: MockSocket, frame: GatewayPayload): void {
    if (frame.op === GatewayOp.IDENTIFY) {
      const identify = frame.d as GatewayIdentify
      this.identifies.push(identify)
      if (this.options.autoReady === false) return
      this.seq += 1
      socket.deliver({
        op: GatewayOp.DISPATCH,
        t: 'READY',
        s: this.seq,
        d: { version: 1, session_id: 'mock-session', user: { id: this.botId, username: this.botName, bot: true }, shard: [0, 1] },
      })
      return
    }
    if (frame.op === GatewayOp.RESUME) {
      this.resumes.push(frame.d as GatewayResume)
      if (this.options.autoReady === false) return
      this.seq += 1
      socket.deliver({ op: GatewayOp.DISPATCH, t: 'RESUMED', s: this.seq, d: '' })
      return
    }
    if (frame.op === GatewayOp.HEARTBEAT) {
      this.heartbeats.push((frame.d ?? null) as number | null)
      if (this.options.autoAck !== false) socket.deliver({ op: GatewayOp.HEARTBEAT_ACK })
    }
  }

  /** What to do once the socket is open. */
  onOpen(socket: MockSocket): void {
    if (this.options.autoHello === false) return
    socket.deliver({ op: GatewayOp.HELLO, d: { heartbeat_interval: this.options.heartbeatIntervalMs ?? 30_000 } })
  }

  private messageOf(fields: Partial<QqbotMessage>): QqbotMessage {
    return { timestamp: new Date().toISOString(), ...fields } as QqbotMessage
  }

  private attachmentsOf(
    input: readonly { filename: string; contentType?: string; size?: number }[],
  ): NonNullable<QqbotMessage['attachments']> {
    return input.map((attachment, index) => ({
      url: 'https://multimedia.nt.qq.com.cn/' + String(index),
      filename: attachment.filename,
      content_type: attachment.contentType ?? 'file',
      size: attachment.size ?? 1024,
    }))
  }

  private mintMessageId(): string {
    const id = 'MSG_' + String(this.nextId)
    this.nextId += 1
    return id
  }

  private async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url)
    const params = await readParams(init)
    const authorization = headerOf(init, 'authorization')
    // The token endpoint is the portal, not the bot API: it authenticates with the
    // credentials in its own body and carries no bearer token at all.
    if (url === TOKEN_URL) {
      this.calls.push({ op: 'token', path: parsed.pathname, authorization, params })
      const failure = this.options.tokenError
      if (failure !== undefined) {
        return json({ code: failure.code, message: failure.message }, failure.status)
      }
      if (params['appId'] !== this.appId || params['clientSecret'] !== this.clientSecret) {
        return json({ code: 100007, message: 'appid or secret invalid' }, 401)
      }
      return json({ access_token: this.accessToken, expires_in: String(this.expiresIn) }, 200)
    }

    const op = parsed.pathname.endsWith('/files') ? 'upload' : 'send'
    this.calls.push({ op, path: parsed.pathname, authorization, params })
    if (authorization !== 'QQBot ' + this.accessToken) {
      return json({ code: 11244, message: 'invalid access token' }, 401)
    }
    if (op === 'upload') {
      return json({ file_uuid: 'uuid-' + String(this.nextId), file_info: 'FILE_INFO_' + String(this.nextId++), ttl: 0 }, 200)
    }
    const failure = this.options.sendError
    if (failure !== undefined) {
      return json({ code: failure.code, message: failure.message }, failure.status)
    }
    return json({ id: this.mintMessageId(), timestamp: new Date().toISOString() }, 200)
  }
}

/** Read a request body into a plain record. */
async function readParams(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = init?.body
  if (body === undefined || body === null) return {}
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as Record<string, unknown>
    } catch {
      return { raw: body }
    }
  }
  return {}
}

/** Read one request header, case-insensitively. */
function headerOf(init: RequestInit | undefined, name: string): string {
  const headers = init?.headers
  if (headers === undefined) return ''
  if (headers instanceof Headers) return headers.get(name) ?? ''
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) if (key.toLowerCase() === name) return value
    return ''
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (key.toLowerCase() === name) return value
  }
  return ''
}

function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}
