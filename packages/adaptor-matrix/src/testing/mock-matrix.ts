/**
 * A Matrix homeserver stand-in, for tests and for local dry runs.
 *
 * It stands in at the `fetch` boundary rather than the network boundary: instead
 * of listening on a port it answers the same Client-Server API envelopes, so
 * every code path in the source — login, whoami, m.direct, the `/sync` long
 * poll, sends, uploads, history — runs with no port, no dependency and no
 * flakiness from a real socket. The URL the source builds is still parsed, so a
 * wrong endpoint or a token in the wrong place shows up as a failure rather than
 * passing silently.
 *
 * @module @super110/adaptor-matrix/testing/mock-matrix
 */

import type { MatrixDirectMap, MatrixEvent } from '../wire.ts'

/** One request the source made, as this fake received it. */
export interface MockCall {
  /** What the adapter was doing: `sync`, `send`, `upload`, `whoami` … */
  readonly op: string
  /** Path and query, without the homeserver origin. Never contains the token. */
  readonly path: string
  /** The bearer token the request carried, '' when it carried none. */
  readonly token: string
  /** JSON body, or an upload's size and name. */
  readonly body: Record<string, unknown>
}

export interface MockMatrixOptions {
  /** The account's user id, as `whoami` reports it. */
  readonly userId?: string
  readonly displayName?: string
  /** The only token this homeserver accepts. */
  readonly accessToken?: string
  /** The only password `/login` accepts. */
  readonly password?: string
  /** Room names reported by `m.room.name` state. */
  readonly roomNames?: Record<string, string>
  /** The account's `m.direct` data: which user owns which direct rooms. */
  readonly directRooms?: MatrixDirectMap
  /** Force an error on outbound sends, to test failure handling. */
  readonly sendError?: { readonly status: number; readonly errcode: string; readonly error: string; readonly retryAfterMs?: number }
}

/** How long a fake long poll waits before answering with nothing new. */
const POLL_SLICE_MS = 120

/** One injected event, plus what this fake still owes the client. */
interface Queued {
  readonly event: MatrixEvent
  /** Room it belongs to, for grouping a sync answer. */
  readonly roomId: string
  /** State events go under `state`, timeline events under `timeline`. */
  readonly state: boolean
  delivered: boolean
}

export class MockMatrix {
  /** Every request the source made, in order. */
  readonly calls: MockCall[] = []
  private readonly queue: Queued[] = []
  private readonly waiters = new Set<() => void>()
  private readonly userId: string
  private readonly displayName: string
  private readonly accessToken: string
  private readonly password: string
  private readonly roomNames: Record<string, string>
  private readonly directRooms: MatrixDirectMap | undefined
  private readonly sendError: MockMatrixOptions['sendError']
  private batch = 0
  private nextEvent = 1

  constructor(options: MockMatrixOptions = {}) {
    this.userId = options.userId ?? '@super110:mock.server'
    this.displayName = options.displayName ?? 'Super'
    this.accessToken = options.accessToken ?? 'mock-token'
    this.password = options.password ?? 'mock-password'
    this.roomNames = options.roomNames ?? {}
    this.directRooms = options.directRooms
    this.sendError = options.sendError
    // Room names are state the homeserver always has, so they belong in the
    // initial sync even when a test never injects them.
    for (const [roomId, name] of Object.entries(this.roomNames)) {
      this.queue.push({
        event: { type: 'm.room.name', state_key: '', event_id: this.eventIdOf(), room_id: roomId, sender: this.userId, content: { name } },
        roomId,
        state: true,
        delivered: false,
      })
    }
  }

  /** The account's own user id, as a thread spells it. */
  get selfId(): string {
    return this.userId
  }

  /** The token this fake accepts, for assertions about where it may show up. */
  get token(): string {
    return this.accessToken
  }

  /** Hand this to `MatrixSource` as its `fetch`. */
  get fetch(): typeof globalThis.fetch {
    return ((input: string | URL | Request, init?: RequestInit) => this.handle(String(input), init)) as typeof globalThis.fetch
  }

  /** The most recent call with this op, if the source made one. */
  lastCall(op: string): MockCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const entry = this.calls[i]
      if (entry !== undefined && entry.op === op) return entry
    }
    return undefined
  }

  /** Every call with this op. */
  allCalls(op: string): MockCall[] {
    return this.calls.filter((entry) => entry.op === op)
  }

  /**
   * Queue one message as if a person had just sent it.
   *
   * @returns the event that was queued, for assertions.
   */
  injectMessage(input: {
    roomId: string
    sender: string
    body?: string
    msgtype?: string
    eventId?: string
    /** Puts the event under `m.relates_to.m.in_reply_to`. */
    replyTo?: string
    /** Puts these user ids under `m.mentions.user_ids`. */
    mentions?: readonly string[]
    /** Marks the event as an edit of another one. */
    replaces?: string
    /** Media messages: the mxc the event refers to. */
    media?: { url: string; filename?: string; mimetype?: string; size?: number }
    timestamp?: number
  }): MatrixEvent {
    const content: Record<string, unknown> = {
      msgtype: input.msgtype ?? 'm.text',
      body: input.body ?? '',
    }
    if (input.media !== undefined) {
      content['url'] = input.media.url
      if (input.media.filename !== undefined) content['filename'] = input.media.filename
      content['info'] = {
        ...(input.media.mimetype === undefined ? {} : { mimetype: input.media.mimetype }),
        ...(input.media.size === undefined ? {} : { size: input.media.size }),
      }
    }
    if (input.mentions !== undefined) content['m.mentions'] = { user_ids: [...input.mentions] }
    if (input.replyTo !== undefined) content['m.relates_to'] = { 'm.in_reply_to': { event_id: input.replyTo } }
    if (input.replaces !== undefined) content['m.relates_to'] = { rel_type: 'm.replace', event_id: input.replaces }
    const event: MatrixEvent = {
      type: 'm.room.message',
      event_id: input.eventId ?? this.eventIdOf(),
      room_id: input.roomId,
      sender: input.sender,
      origin_server_ts: input.timestamp ?? Date.now(),
      content,
    }
    this.queue.push({ event, roomId: input.roomId, state: false, delivered: false })
    this.notify()
    return event
  }

  /** Queue a state event — a membership, a rename, a topic. */
  injectState(input: {
    roomId: string
    type: string
    stateKey?: string
    content: Record<string, unknown>
    eventId?: string
  }): MatrixEvent {
    const event: MatrixEvent = {
      type: input.type,
      state_key: input.stateKey ?? '',
      event_id: input.eventId ?? this.eventIdOf(),
      room_id: input.roomId,
      sender: this.userId,
      origin_server_ts: Date.now(),
      content: input.content,
    }
    this.queue.push({ event, roomId: input.roomId, state: true, delivered: false })
    this.notify()
    return event
  }

  /** Every message this fake currently holds for one room, newest first. */
  roomEvents(roomId: string): MatrixEvent[] {
    return this.queue
      .filter((entry) => !entry.state && entry.roomId === roomId)
      .map((entry) => entry.event)
      .reverse()
  }

  private async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const token = bearerOf(init)
    // An http(s) attachment is not the homeserver: the adapter downloads it
    // itself, because Matrix makes no provision for the server to fetch it.
    if (parsed.origin !== 'http://mock.server') return this.handleDownload(parsed, token)
    const path = parsed.pathname
    const op = opOf(method, path)
    const body = await readBody(init)
    this.calls.push({ op, path: path + parsed.search, token, body })

    if (op === 'login') {
      const supplied = String(body['password'] ?? '')
      if (supplied !== this.password) return json({ errcode: 'M_FORBIDDEN', error: 'Invalid password' }, 403)
      return json({ user_id: this.userId, access_token: this.accessToken, device_id: 'MOCKDEVICE' })
    }
    if (token !== 'Bearer ' + this.accessToken) {
      return json({ errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token passed.' }, 401)
    }
    if (op === 'whoami') return json({ user_id: this.userId, device_id: 'MOCKDEVICE' })
    if (op === 'profile') return json({ displayname: this.displayName, avatar_url: 'mxc://mock.server/avatar' })
    if (op === 'direct') {
      if (this.directRooms === undefined) return json({ errcode: 'M_NOT_FOUND', error: 'Account data not found' }, 404)
      return json(this.directRooms)
    }
    if (op === 'sync') return this.sync(parsed)
    if (op === 'send') {
      if (this.sendError !== undefined) {
        return json(
          {
            errcode: this.sendError.errcode,
            error: this.sendError.error,
            ...(this.sendError.retryAfterMs === undefined ? {} : { retry_after_ms: this.sendError.retryAfterMs }),
          },
          this.sendError.status,
        )
      }
      return json({ event_id: '$sent' + String(++this.nextEvent) })
    }
    if (op === 'upload') {
      return json({ content_uri: 'mxc://mock.server/upload' + String(++this.nextEvent) })
    }
    if (op === 'messages') {
      const roomId = decodeURIComponent(path.split('/')[5] ?? '')
      const limit = Number(parsed.searchParams.get('limit') ?? '10')
      return json({ chunk: this.roomEvents(roomId).slice(0, limit) })
    }
    if (op === 'event') {
      const roomId = decodeURIComponent(path.split('/')[5] ?? '')
      const eventId = decodeURIComponent(path.split('/')[7] ?? '')
      const found = this.queue.find((entry) => entry.event.event_id === eventId && entry.roomId === roomId)
      if (found === undefined) return json({ errcode: 'M_NOT_FOUND', error: 'Event not found.' }, 404)
      return json(found.event)
    }
    return json({ errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' }, 404)
  }

  /** Answer one `/sync`, holding the call open the way a homeserver would. */
  private async sync(parsed: URL): Promise<Response> {
    const since = parsed.searchParams.get('since')
    const timeoutMs = Number(parsed.searchParams.get('timeout') ?? '0')
    const due = (): Queued[] => this.queue.filter((entry) => !entry.delivered)
    // No `since` asks for a snapshot: every room with whatever it holds, and a
    // fresh position. That is the answer the adapter uses to step over the
    // backlog, so those events must come back on it exactly once.
    if (since === null) {
      const pending = due()
      for (const entry of pending) entry.delivered = true
      return json(this.envelope(pending))
    }
    if (due().length === 0 && timeoutMs > 0) await this.waitForPush(Math.min(timeoutMs, POLL_SLICE_MS))
    const pending = due()
    for (const entry of pending) entry.delivered = true
    return json(this.envelope(pending))
  }

  /** Build a sync body grouping the given events by room. */
  private envelope(pending: readonly Queued[]): unknown {
    const join: Record<string, { timeline: { events: MatrixEvent[] }; state: { events: MatrixEvent[] } }> = {}
    for (const entry of pending) {
      const room = (join[entry.roomId] ??= { timeline: { events: [] }, state: { events: [] } })
      if (entry.state) room.state.events.push(entry.event)
      else room.timeline.events.push(entry.event)
    }
    return { next_batch: 's' + String(++this.batch), rooms: { join }, account_data: { events: [] } }
  }

  private async handleDownload(parsed: URL, token: string): Promise<Response> {
    this.calls.push({ op: 'download', path: parsed.pathname + parsed.search, token, body: {} })
    return new Response(new Uint8Array([1, 2, 3, 4]).buffer, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    })
  }

  private waitForPush(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter()
  }

  private eventIdOf(): string {
    return '$mock' + String(++this.nextEvent)
  }
}

/** Which operation a request is, from its method and path. */
function opOf(method: string, path: string): string {
  if (path === '/_matrix/client/v3/login') return 'login'
  if (path === '/_matrix/client/v3/account/whoami') return 'whoami'
  if (path.startsWith('/_matrix/client/v3/profile/')) return 'profile'
  if (path === '/_matrix/client/v3/sync') return 'sync'
  if (path.startsWith('/_matrix/media/v3/upload')) return 'upload'
  if (path.startsWith('/_matrix/client/v3/user/') && path.endsWith('/account_data/m.direct')) return 'direct'
  if (path.includes('/send/m.room.message/')) return 'send'
  if (path.endsWith('/messages')) return 'messages'
  if (path.includes('/event/')) return 'event'
  return method.toLowerCase() + ' ' + path
}

/** The bearer token a request carried, if any. */
function bearerOf(init: RequestInit | undefined): string {
  const headers = init?.headers as Record<string, string> | undefined
  if (headers === undefined) return ''
  const found = headers['authorization'] ?? headers['Authorization'] ?? ''
  return found
}

/** Read a request body into a plain record, summarizing an upload. */
async function readBody(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = init?.body
  if (body === undefined || body === null) return {}
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as Record<string, unknown>
    } catch {
      return { raw: body }
    }
  }
  if (body instanceof Uint8Array) return { size: body.length }
  return {}
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}
