/**
 * Discord's stand-in: one fake gateway connection plus one fake REST server.
 *
 * It stands in at the boundary rather than at the network: it listens on no port and
 * hands out a socket and a fetch instead, so every real path in the source — hello,
 * identify, heartbeat, DISPATCH fan-out, sending, reading history — runs as written, with
 * no port, no dependency and none of the flakiness a real socket brings.
 *
 * It performs the protocol pleasantries by default (open → hello → identify → READY, and
 * every heartbeat ACKed), because most tests care about what happens after a message
 * arrives, not about the handshake. To test the handshake, switch the matching auto* off
 * and drive the frames yourself.
 *
 * @module @super110/adaptor-discord/testing/mock-discord
 */

import { GatewayOp, type GatewayFrame, type GatewayIdentify, type DiscordMessage, type DiscordUser } from '../wire.ts'
import type { SocketFactory, SocketLike } from '../gateway.ts'

/** One REST call, as this stand-in received it. */
export interface MockCall {
  /** The HTTP method. */
  readonly method: string
  /** Path plus query string (base address excluded). */
  readonly path: string
  /** What the source put in the Authorization header, so tests can prove the credential only travels there. */
  readonly authorization: string
  /** The JSON body, or the multipart fields (files keep only a name and a size). */
  readonly params: Record<string, unknown>
}

export interface MockDiscordOptions {
  /** The bot's own id, the one READY reports. */
  readonly id?: string
  /** The bot's own display name. */
  readonly name?: string
  /** Open the socket automatically once created (on the next tick, like a real dial). */
  readonly autoOpen?: boolean
  /** Send op 10 HELLO automatically after open. */
  readonly autoHello?: boolean
  /** Send READY automatically after IDENTIFY. */
  readonly autoReady?: boolean
  /** ACK every heartbeat automatically. Turning it off simulates a half-dead connection. */
  readonly autoAck?: boolean
  /** The heartbeat interval HELLO reports. Defaults to 30s, slow enough not to disturb a short test. */
  readonly heartbeatIntervalMs?: number
  /** Make sending fail, to test how 429 / 403 are handled. */
  readonly sendError?: {
    readonly status: number
    readonly code?: number
    readonly message: string
    /** Seconds, the shape Discord uses. */
    readonly retryAfter?: number
  }
}

/** The frames a client sent, kept on the socket in order. */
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
  readonly sent: GatewayFrame[] = []
  /** The code used to close, so a test can tell whether we dropped it ourselves. */
  closedWith: number | undefined
  private readonly handlers: SocketHandlers = { open: [], close: [], error: [], message: [] }

  constructor(private readonly mock: MockDiscord) {}

  addEventListener(type: 'open' | 'close' | 'error' | 'message', handler: (event: unknown) => void): void {
    this.handlers[type].push(handler)
  }

  send(data: string): void {
    const frame = JSON.parse(data) as GatewayFrame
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

  /** Test side: push one frame into the connection. Ignored while it is not open (a real socket receives nothing either). */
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

export class MockDiscord {
  /** Every REST call, in order. */
  readonly calls: MockCall[] = []
  /** The socket created by each dial; a reconnect adds one. */
  readonly sockets: MockSocket[] = []
  /** The heartbeat payloads received (the sequence number, or null), in order. */
  readonly heartbeats: (number | null)[] = []
  /** The IDENTIFY frames received, in order. */
  readonly identifies: GatewayIdentify[] = []
  /** The messages this stand-in remembers; reading one message and reading history both answer from here. */
  readonly stored = new Map<string, DiscordMessage>()
  /** Fake history: channel id to messages, newest first, the order Discord really uses. */
  readonly historyByChannel = new Map<string, DiscordMessage[]>()
  private readonly self: DiscordUser
  private seq = 0
  private nextMessageId = 1

  constructor(private readonly options: MockDiscordOptions = {}) {
    this.self = {
      id: options.id ?? '700000000000000001',
      username: options.name ?? 'super110_bot',
      bot: true,
    }
  }

  /** The bot's own id as a string; threads and assertions both use it. */
  get selfId(): string {
    return this.self.id
  }

  /** The bot's own display name. */
  get selfName(): string {
    return this.self.username
  }

  /** Hand this to DiscordSource as its socketFactory. */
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

  /** Hand this to DiscordSource as its fetch. */
  get fetch(): typeof globalThis.fetch {
    return ((input: string | URL | Request, init?: RequestInit) => this.handle(String(input), init)) as typeof globalThis.fetch
  }

  /** The most recent matching call. */
  lastCall(method: string, pathIncludes = ''): MockCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const call = this.calls[i]
      if (call !== undefined && call.method === method && call.path.includes(pathIncludes)) return call
    }
    return undefined
  }

  /** Every matching call. */
  allCalls(method: string, pathIncludes = ''): MockCall[] {
    return this.calls.filter((call) => call.method === method && call.path.includes(pathIncludes))
  }

  /**
   * Build one MESSAGE_CREATE and push it into the connection, as if somebody just sent it.
   *
   * @returns the message object it built, for assertions.
   */
  injectMessage(input: {
    channelId?: string
    channelType?: number
    channelName?: string
    guildId?: string
    guildName?: string
    authorId: string
    authorName?: string
    authorIsBot?: boolean
    messageId?: string
    text?: string
    type?: number
    mentions?: readonly { readonly id: string; readonly name?: string }[]
    /** A reply: the quoted message comes along in full, which is the normal case on Discord. */
    replyTo?: { readonly messageId: string; readonly authorId: string; readonly authorIsBot?: boolean; readonly text?: string }
    /** Only the reference pointer, no body (the target has been deleted). */
    referenceOnly?: string
    attachments?: readonly { readonly filename: string; readonly contentType?: string; readonly size?: number; readonly url?: string }[]
    stickers?: readonly string[]
    embeds?: readonly { readonly title?: string }[]
    /** A message posted through a webhook. */
    webhook?: boolean
    /**
     * Put channel / guild objects into the message too.
     *
     * Off by default: a real MESSAGE_CREATE carries neither, only channel_id and guild_id.
     * Turning it on can test how the source behaves after it has learned the channel, but
     * making it the default would let tests prove something that never happens in the
     * real world.
     */
    withChannelObject?: boolean
  }): DiscordMessage {
    const channelId = input.channelId ?? '900000000000000111'
    const message: DiscordMessage = {
      id: input.messageId ?? this.mintMessageId(),
      channel_id: channelId,
      author: {
        id: input.authorId,
        username: input.authorName ?? 'mock',
        ...(input.authorIsBot === true ? { bot: true } : {}),
      },
      timestamp: new Date().toISOString(),
      content: input.text ?? '',
      type: input.type ?? 0,
      ...(input.guildId === undefined ? {} : { guild_id: input.guildId }),
      ...(input.withChannelObject !== true
        ? {}
        : {
            channel: {
              id: channelId,
              type: input.channelType ?? 0,
              ...(input.channelName === undefined ? {} : { name: input.channelName }),
              ...(input.guildId === undefined ? {} : { guild_id: input.guildId }),
            },
            ...(input.guildName === undefined ? {} : { guild: { id: input.guildId ?? 'guild-1', name: input.guildName } }),
          }),
      ...(input.mentions === undefined
        ? {}
        : { mentions: input.mentions.map((user) => ({ id: user.id, username: user.name ?? 'mock' })) }),
      ...(input.replyTo === undefined
        ? {}
        : {
            message_reference: { message_id: input.replyTo.messageId, channel_id: channelId },
            referenced_message: {
              id: input.replyTo.messageId,
              channel_id: channelId,
              author: {
                id: input.replyTo.authorId,
                username: 'quoted',
                ...(input.replyTo.authorIsBot === true ? { bot: true } : {}),
              },
              timestamp: new Date().toISOString(),
              content: input.replyTo.text ?? '被引用的那句',
              type: 0,
            },
          }),
      ...(input.referenceOnly === undefined ? {} : { message_reference: { message_id: input.referenceOnly, channel_id: channelId } }),
      ...(input.attachments === undefined
        ? {}
        : {
            attachments: input.attachments.map((attachment, index) => ({
              id: 'att-' + String(index),
              filename: attachment.filename,
              size: attachment.size ?? 1024,
              url: attachment.url ?? 'https://cdn.discordapp.com/attachments/' + String(index),
              ...(attachment.contentType === undefined ? {} : { content_type: attachment.contentType }),
            })),
          }),
      ...(input.stickers === undefined ? {} : { sticker_items: input.stickers.map((name, index) => ({ id: 'sticker-' + String(index), name })) }),
      ...(input.embeds === undefined ? {} : { embeds: input.embeds }),
      ...(input.webhook === true ? { webhook_id: 'webhook-1' } : {}),
    }
    this.stored.set(message.id, message)
    this.dispatch('MESSAGE_CREATE', message)
    return message
  }

  /** Push one CHANNEL_CREATE: a channel's name and type appear nowhere else. */
  injectChannel(input: { readonly id: string; readonly type: number; readonly name?: string; readonly guildId?: string }): void {
    this.dispatch('CHANNEL_CREATE', {
      id: input.id,
      type: input.type,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.guildId === undefined ? {} : { guild_id: input.guildId }),
    })
  }

  /** Push one GUILD_CREATE: the guild name, plus the channels under it. */
  injectGuild(input: {
    readonly id: string
    readonly name: string
    readonly channels?: readonly { readonly id: string; readonly type: number; readonly name: string }[]
  }): void {
    this.dispatch('GUILD_CREATE', {
      id: input.id,
      name: input.name,
      ...(input.channels === undefined ? {} : { channels: input.channels }),
    })
  }

  /** Push one DISPATCH frame into the latest connection. */
  dispatch(event: string, data: unknown): void {
    this.seq += 1
    this.socket?.deliver({ op: GatewayOp.DISPATCH, t: event, s: this.seq, d: data })
  }

  /** Push a frame with an arbitrary opcode. */
  push(frame: GatewayFrame): void {
    this.socket?.deliver(frame)
  }

  /** Drop the latest connection with a given close code. */
  closeSocket(code = 1001): void {
    this.socket?.fail(code)
  }

  /** What to do after an IDENTIFY / heartbeat arrives; the socket calls this. */
  recordFrame(socket: MockSocket, frame: GatewayFrame): void {
    if (frame.op === GatewayOp.IDENTIFY) {
      this.identifies.push(frame.d as GatewayIdentify)
      if (this.options.autoReady !== false) {
        this.seq += 1
        socket.deliver({
          op: GatewayOp.DISPATCH,
          t: 'READY',
          s: this.seq,
          d: { user: this.self, session_id: 'mock-session' },
        })
      }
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

  private mintMessageId(): string {
    const id = 'sent-' + String(this.nextMessageId)
    this.nextMessageId += 1
    return id
  }

  private async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const params = await readParams(init)
    this.calls.push({ method, path: parsed.pathname + parsed.search, authorization: headerOf(init, 'authorization'), params })
    const segments = parsed.pathname.split('/').filter((part) => part !== '')
    // The base address carries a prefix (the real one is /api/v10), so channels cannot be
    // assumed to be segment zero.
    const at = segments.indexOf('channels')
    const isMessages = at >= 0 && segments[at + 2] === 'messages'
    if (!isMessages) return json({ code: 404, message: 'Not Found' }, 404)
    const channelId = segments[at + 1] ?? ''
    const messageId = segments[at + 3]
    if (method === 'POST' && messageId === undefined) {
      const failure = this.options.sendError
      if (failure !== undefined) {
        return json(
          {
            ...(failure.code === undefined ? {} : { code: failure.code }),
            message: failure.message,
            ...(failure.retryAfter === undefined ? {} : { retry_after: failure.retryAfter }),
          },
          failure.status,
        )
      }
      const id = this.mintMessageId()
      return json({ id, channel_id: channelId, content: String(params['content'] ?? '') }, 200)
    }
    if (method === 'GET' && messageId === undefined) {
      const limit = Number(parsed.searchParams.get('limit') ?? '50')
      return json((this.historyByChannel.get(channelId) ?? []).slice(0, limit), 200)
    }
    if (method === 'GET' && messageId !== undefined) {
      const found = this.stored.get(messageId)
      return found === undefined ? json({ code: 10008, message: 'Unknown Message' }, 404) : json(found, 200)
    }
    return json({ code: 405, message: 'Method Not Allowed' }, 405)
  }
}

/** Read a request body; a multipart file keeps only a name and a size. */
async function readParams(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = init?.body
  if (body === undefined || body === null) return {}
  if (typeof body === 'string') return JSON.parse(body) as Record<string, unknown>
  if (body instanceof FormData) {
    const out: Record<string, unknown> = {}
    for (const [key, value] of body.entries()) {
      out[key] = typeof value === 'string' ? value : { filename: value.name, size: value.size }
    }
    return out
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
