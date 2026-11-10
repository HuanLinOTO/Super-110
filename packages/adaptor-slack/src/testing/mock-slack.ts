/**
 * A Slack stand-in that replaces both layers: the Web API (fetch) and the one
 * Socket Mode socket.
 *
 * It stands in at the `fetch` and `WebSocket` boundaries rather than the network
 * boundary: instead of listening on a port it answers the same JSON payloads and
 * the same envelopes, so every path in the source — auth.test, trading for a wss
 * address, acknowledging envelopes, sending, uploading, reading history — runs for
 * real with no port, no dependency and no flakiness from a live socket. The URL is
 * still parsed, so a wrong method name or a wrong token shows up as a failure
 * rather than passing silently.
 *
 * @module @super110/adaptor-slack/testing/mock-slack
 */

import type { SocketFactory, SocketLike } from '../socket.ts'
import type { SlackMessageEvent } from '../wire.ts'

/** One request, recorded as this fake server understood it. */
export interface MockCall {
  /** Method name: the Web API's path tail, or `files.upload` for the pre-signed address. */
  readonly method: string
  /** The token this request carried, which is how a test proves which token went where. */
  readonly token: string
  /** Parameters, decoded from form or JSON. */
  readonly params: Record<string, unknown>
}

/** A fake socket: enough for the source, and enough for a test to push frames server-side. */
export class MockSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { readonly data: unknown }) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  /** Every frame the client sent, verbatim. */
  readonly sent: string[] = []
  /** Every frame the server pushed, verbatim. */
  readonly received: string[] = []
  closed = false

  constructor(private readonly onAck: (envelopeId: string) => void) {}

  send(data: string): void {
    this.sent.push(data)
    // The client sends exactly one thing: an envelope acknowledgement. If it does
    // not parse, that is the client's own problem, so it throws here.
    const ack = JSON.parse(data) as { envelope_id?: unknown }
    if (typeof ack.envelope_id === 'string') this.onAck(ack.envelope_id)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.onclose?.({})
  }

  /** Test side: push one frame from the server, the way Slack would. */
  deliver(envelope: unknown): void {
    const text = JSON.stringify(envelope)
    this.received.push(text)
    this.onmessage?.({ data: text })
  }

  /** Test side: have Slack replace this connection (a rolling restart). */
  dropWithDisconnect(): void {
    this.deliver({ type: 'disconnect', reason: 'refresh_requested' })
  }
}

export interface MockSlackOptions {
  /** The bot's own user id (`U…`). */
  readonly userId?: string
  readonly userName?: string
  /** The bot's own id (`B…`). */
  readonly botId?: string
  readonly teamId?: string
  /** Make sending fail, to exercise failure handling. */
  readonly postError?: { readonly error: string }
  /** Make trading for a wss address fail, to exercise a bad credential. */
  readonly connectionError?: { readonly error: string }
}

export class MockSlack {
  /** Every request, in order. */
  readonly calls: MockCall[] = []
  /** Envelope acknowledgements received, in order — the only evidence an ack really went out. */
  readonly acks: string[] = []
  /** Every dial, in order. */
  readonly sockets: MockSocket[] = []
  /** Every wss address that was handed out. */
  readonly openedUrls: string[] = []
  /** The byte count each upload actually carried. */
  readonly uploads: number[] = []
  private readonly history = new Map<string, SlackMessageEvent[]>()
  private nextTs = 1
  private nextEnvelope = 1
  private readonly options: MockSlackOptions

  constructor(options: MockSlackOptions = {}) {
    this.options = options
  }

  get selfId(): string {
    return this.options.userId ?? 'U0BOT'
  }

  get selfName(): string {
    return this.options.userName ?? 'super110'
  }

  get selfBotId(): string {
    return this.options.botId ?? 'B0BOT'
  }

  /** Hand this to `SlackSource` as its `fetch`. */
  get fetch(): typeof globalThis.fetch {
    return ((input: string | URL | Request, init?: RequestInit) => this.handle(String(input), init)) as typeof globalThis.fetch
  }

  /** Hand this to `SlackSource` as its `socketFactory`. */
  get socketFactory(): SocketFactory {
    return (url: string) => {
      this.openedUrls.push(url)
      const socket = new MockSocket((envelopeId) => this.acks.push(envelopeId))
      this.sockets.push(socket)
      // Dialling is asynchronous: a real socket also opens a tick later, and the
      // test has to behave the same way or the code that waits for open never runs.
      setTimeout(() => {
        socket.onopen?.({})
        socket.deliver({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A0MOCK' } })
      }, 0)
      return socket
    }
  }

  /** The current connection; what a test pushes frames through. */
  get socket(): MockSocket | undefined {
    return this.sockets[this.sockets.length - 1]
  }

  /** The most recent request with this method name. */
  lastCall(method: string): MockCall | undefined {
    for (let index = this.calls.length - 1; index >= 0; index--) {
      const call = this.calls[index]
      if (call !== undefined && call.method === method) return call
    }
    return undefined
  }

  /** Every request with this method name. */
  allCalls(method: string): MockCall[] {
    return this.calls.filter((call) => call.method === method)
  }

  /**
   * Push one message from a person, returning the event that was pushed.
   *
   * `asMention` decides whether it goes out as a `message` or an `app_mention`
   * event — the same ts with a different event_id, which is exactly why the
   * idempotency key cannot be the event_id.
   */
  pushMessage(input: {
    readonly channel: string
    readonly channelType?: 'channel' | 'group' | 'im' | 'mpim'
    readonly userId?: string
    readonly botId?: string
    readonly text?: string
    readonly ts?: string
    readonly threadTs?: string
    readonly subtype?: string
    readonly files?: readonly { readonly name?: string; readonly mimetype?: string; readonly size?: number }[]
    /** Push it as an `app_mention` event, which is what Slack uses for an @ mention. */
    readonly asMention?: boolean
  }): SlackMessageEvent {
    const ts = input.ts ?? this.tsOf(++this.nextTs)
    const event: SlackMessageEvent = {
      type: input.asMention === true ? 'app_mention' : 'message',
      channel: input.channel,
      ...(input.channelType === undefined ? {} : { channel_type: input.channelType }),
      ...(input.userId === undefined ? {} : { user: input.userId }),
      ...(input.botId === undefined ? {} : { bot_id: input.botId }),
      ts,
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.threadTs === undefined ? {} : { thread_ts: input.threadTs }),
      ...(input.subtype === undefined ? {} : { subtype: input.subtype }),
      ...(input.files === undefined ? {} : { files: input.files }),
    }
    const list = this.history.get(input.channel) ?? []
    list.push(event)
    this.history.set(input.channel, list)
    this.pushEnvelope(event)
    return event
  }

  /** Push any event at all (for messages that must be ignored). */
  pushEvent(event: SlackMessageEvent): SlackMessageEvent {
    this.pushEnvelope(event)
    return event
  }

  /** Push a raw frame, to prove an unknown type does not break the connection. */
  pushRaw(envelope: unknown): void {
    this.socket?.deliver(envelope)
  }

  /** Replace the current connection the way a Slack rolling restart does. */
  dropConnection(): void {
    this.socket?.dropWithDisconnect()
  }

  /** The ts a pushed fake message gets. */
  private tsOf(n: number): string {
    return '17000000' + String(n).padStart(2, '0') + '.000100'
  }

  private pushEnvelope(event: SlackMessageEvent): void {
    const envelopeId = 'env-' + String(this.nextEnvelope++)
    this.socket?.deliver({
      type: 'events_api',
      envelope_id: envelopeId,
      accepts_response_payload: false,
      payload: { type: 'event_callback', event_id: 'Ev' + String(this.nextEnvelope), event },
    })
  }

  private async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url)
    // The pre-signed upload address is a different host with a different path shape.
    if (!parsed.pathname.startsWith('/api')) {
      const bytes = init?.body
      this.calls.push({ method: 'files.upload', token: '', params: {} })
      if (bytes instanceof Uint8Array) this.uploads.push(bytes.byteLength)
      return json({ ok: true })
    }
    const method = parsed.pathname.slice('/api/'.length)
    const headers = new Headers(init?.headers)
    const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '')
    const params = await readParams(init)
    this.calls.push({ method, token, params })

    if (method === 'apps.connections.open') {
      if (this.options.connectionError !== undefined) {
        return json({ ok: false, error: this.options.connectionError.error })
      }
      return json({ ok: true, url: 'wss://slack.test/link/?ticket=one-time-ticket' })
    }
    if (method === 'auth.test') {
      return json({
        ok: true,
        user_id: this.selfId,
        user: this.selfName,
        bot_id: this.selfBotId,
        team_id: this.options.teamId ?? 'T0MOCK',
      })
    }
    if (method === 'chat.postMessage') {
      if (this.options.postError !== undefined) return json({ ok: false, error: this.options.postError.error })
      const channel = String(params['channel'] ?? '')
      const ts = this.tsOf(++this.nextTs)
      // Really recorded in history: that is what gives the "read it back" and "my
      // own message came back" paths something to read.
      const list = this.history.get(channel) ?? []
      list.push({
        type: 'message',
        channel,
        user: this.selfId,
        bot_id: this.selfBotId,
        ts,
        text: String(params['text'] ?? ''),
      })
      this.history.set(channel, list)
      return json({ ok: true, channel, ts })
    }
    if (method === 'conversations.history') {
      const channel = String(params['channel'] ?? '')
      const limit = Number(params['limit'] ?? 100)
      const latest = params['latest'] === undefined ? Number.POSITIVE_INFINITY : Number(params['latest'])
      const oldest = params['oldest'] === undefined ? Number.NEGATIVE_INFINITY : Number(params['oldest'])
      const inclusive = params['inclusive'] === 'true' || params['inclusive'] === true
      const within = (this.history.get(channel) ?? []).filter((event) => {
        const at = Number(event.ts)
        const above = inclusive ? at >= oldest : at > oldest
        const below = inclusive ? at <= latest : at < latest
        return above && below
      })
      // Slack answers newest first.
      return json({ ok: true, messages: within.slice(-limit).reverse() })
    }
    if (method === 'files.getUploadURLExternal') {
      return json({ ok: true, upload_url: 'https://files.slack.test/upload/ticket', file_id: 'F0MOCK' })
    }
    if (method === 'files.completeUploadExternal') {
      return json({ ok: true, files: [{ id: 'F0MOCK' }] })
    }
    return json({ ok: false, error: 'unknown_method' })
  }
}

/** Flatten a request body into parameters: form or JSON. */
async function readParams(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = init?.body
  if (body === undefined || body === null) return {}
  if (typeof body === 'string') {
    if ((init?.headers as Record<string, string> | undefined)?.['content-type']?.includes('json') === true) {
      return JSON.parse(body) as Record<string, unknown>
    }
    const params: Record<string, unknown> = {}
    for (const [key, value] of new URLSearchParams(body)) params[key] = value
    return params
  }
  return {}
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}
