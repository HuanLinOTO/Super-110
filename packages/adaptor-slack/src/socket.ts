/**
 * The receiving half over Socket Mode.
 *
 * Unlike Telegram, Slack does not let the bot ask; it pushes instead — but over
 * an *outbound* WebSocket, so no public address is needed and a process behind
 * NAT can still receive messages. The price is that Slack actively rolls this
 * connection over (a `disconnect` envelope), which makes reconnecting the normal
 * path rather than the exceptional one.
 *
 * Every `events_api` needs an acknowledgement carrying only its `envelope_id`,
 * and Slack waits three seconds: so the ack goes out *first* and the event is
 * handed over afterwards. Missing the deadline gets the envelope redelivered —
 * and that redelivery is precisely why eventId has to be idempotent.
 *
 * @module @super110/adaptor-slack/socket
 */

import { SlackApiError, type SlackApi } from './api.ts'
import type { SlackEnvelope, SlackEventsApi } from './wire.ts'

/**
 * A WebSocket connection, as small as it can usefully be.
 *
 * The shape is exactly the browser/undici `WebSocket`, so the default factory can
 * be `new WebSocket(url)` and a test double needs five members and nothing else.
 */
export interface SocketLike {
  send(data: string): void
  close(): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
}

/** The dialler. Injection point: tests put a fake server in place of a real socket. */
export type SocketFactory = (url: string) => SocketLike

/** The default dialler: Node 22+ ships WebSocket, so no extra dependency is needed. */
export const defaultSocketFactory: SocketFactory = (url) =>
  new WebSocket(url) as unknown as SocketLike

export interface SlackSocketOptions {
  /** The API layer configured with the app token, used only to trade for a wss address. */
  readonly api: SlackApi
  /** How long to wait before trading for a new address and redialling after a drop. */
  readonly reconnectDelayMs: number
  /** One business event, handed over for processing. */
  readonly onEvent: (envelope: SlackEventsApi) => Promise<void>
  /** Connection-level trouble (a refused address, a broken socket), for the caller to log. */
  readonly onError: (error: unknown) => void
  /** Link state changes, fired only when the state really changed. */
  readonly onLink: (link: 'up' | 'connecting' | 'down') => void
  /** Injection point: a fake socket for tests. */
  readonly socketFactory?: SocketFactory
}

/**
 * Whether this frame is a business event.
 *
 * A type guard rather than `'envelope_id' in envelope`: the union's "unknown type"
 * branch also carries an optional envelope_id, so testing for it directly would
 * treat an unknown frame as an event.
 *
 * @param envelope - one frame.
 * @returns true for an events_api frame.
 */
function isEventsApi(envelope: SlackEnvelope): envelope is SlackEventsApi {
  return envelope.type === 'events_api' && typeof (envelope as SlackEventsApi).envelope_id === 'string'
}

export class SlackSocketClient {
  private socket: SocketLike | undefined
  private readonly aborted = new AbortController()
  private loop: Promise<void> | undefined
  private connected = false

  constructor(private readonly options: SlackSocketOptions) {}

  /**
   * Dial, and return once a socket is open.
   *
   * Not waiting for `hello`: `onopen` already says the link is up, and hanging
   * startup on a greeting the platform might forget to send would make a
   * successful connection look like a failure. `hello` only earns a log line.
   */
  async start(): Promise<void> {
    if (this.loop !== undefined) return
    await this.connect()
    if (this.aborted.signal.aborted) return
    this.loop = this.run()
  }

  /** Ask the loop to end and wait for it. Safe to call repeatedly. */
  async stop(): Promise<void> {
    this.aborted.abort()
    this.closeSocket()
    await this.loop?.catch(() => undefined)
    this.loop = undefined
    this.setConnected(false)
  }

  /** Whether the link is up right now, for status(). */
  get isConnected(): boolean {
    return this.connected
  }

  private async run(): Promise<void> {
    // One Socket Mode connection does not outlive Slack's rolling restart, so
    // "dropped, dial again" is the normal case rather than error handling: this
    // loop only exits on stop().
    while (!this.aborted.signal.aborted) {
      await this.wait(this.options.reconnectDelayMs)
      if (this.aborted.signal.aborted) return
      if (this.connected) continue
      try {
        await this.connect()
      } catch (error) {
        if (this.aborted.signal.aborted) return
        this.options.onError(error)
      }
    }
  }

  /**
   * Trade for a wss address and dial it.
   *
   * `apps.connections.open` hands out a fresh address every time and the old one
   * is single-use: reconnecting has to trade again, never redial a cached address.
   */
  private async connect(): Promise<void> {
    this.options.onLink('connecting')
    const connection = await this.options.api.connectionsOpen()
    const url = connection.url
    if (url === undefined || url === '') {
      // An empty address means Slack accepted the credential but cannot give out a
      // connection, usually because Socket Mode is off for the app.
      throw new SlackApiError('apps.connections.open', 'no url in the answer', 200)
    }
    const socket = (this.options.socketFactory ?? defaultSocketFactory)(url)
    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      let settled = false
      // Being told to stop mid-dial still has to settle this promise: closeSocket()
      // has already detached the socket's callbacks, and waiting on those alone
      // would leave stop() waiting forever.
      const signal = this.aborted.signal
      const settle = (error?: unknown): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (error === undefined) resolve()
        else reject(error)
      }
      const onAbort = (): void => settle(undefined)
      if (signal.aborted) {
        settle(undefined)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      socket.onopen = () => {
        this.setConnected(true)
        settle()
      }
      socket.onerror = () => {
        // An error while dialling is this connection attempt failing; the loop takes it.
        const wasConnected = this.connected
        this.setConnected(false)
        settle(new SlackApiError('socket', 'socket error', 0))
        // An error after the link was up is a warning an operator wants to see,
        // not a startup failure.
        if (wasConnected) this.options.onError(new SlackApiError('socket', 'link dropped', 0))
      }
      socket.onclose = () => {
        const wasConnected = this.connected
        this.setConnected(false)
        // Closing before opening means this dial failed; afterwards it is the
        // loop's business to reconnect.
        settle(new SlackApiError('socket', 'closed before open', 0))
        if (wasConnected) this.options.onError(new SlackApiError('socket', 'link closed', 0))
      }
      socket.onmessage = (event) => {
        void this.handleMessage(event.data)
      }
    })
  }

  /** One incoming frame: acknowledge what needs it, hand over what needs it, drop the rest. */
  private async handleMessage(raw: unknown): Promise<void> {
    let envelope: SlackEnvelope
    try {
      envelope = JSON.parse(typeof raw === 'string' ? raw : String(raw)) as SlackEnvelope
    } catch {
      // A frame that is not JSON can only be something outside the protocol; a log
      // line is safer than an exception.
      this.options.onError(new SlackApiError('socket', 'frame was not JSON', 0))
      return
    }

    if (isEventsApi(envelope)) {
      // Acknowledge before processing: Slack waits three seconds, and ingest can be
      // slow because it has to wake the model. A late ack gets the envelope
      // redelivered — the redelivery cannot wake anything twice (eventId is
      // idempotent), it just wastes a round trip.
      this.ack(envelope.envelope_id)
      try {
        await this.options.onEvent(envelope)
      } catch (error) {
        this.options.onError(error)
      }
      return
    }

    if (envelope.type === 'disconnect') {
      // Slack wants a new connection (rolling restart): close this one, and the
      // reconnect loop trades for a fresh address.
      this.closeSocket()
      this.setConnected(false)
      return
    }

    // hello is only a greeting and an unknown type is something Slack added; neither
    // affects receiving messages.
  }

  private ack(envelopeId: string): void {
    try {
      this.socket?.send(JSON.stringify({ envelope_id: envelopeId }))
    } catch (error) {
      // If the ack cannot go out the socket is already broken, and the reconnect
      // loop takes over.
      this.options.onError(error)
    }
  }

  private closeSocket(): void {
    const socket = this.socket
    this.socket = undefined
    if (socket === undefined) return
    // Detach the callbacks before closing: closing fires onclose, and by then this
    // connection is no longer interesting.
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
    try {
      socket.close()
    } catch {
      // Closing an already closed socket throws; there is nothing else to do here.
    }
  }

  private setConnected(connected: boolean): void {
    if (this.connected === connected) return
    this.connected = connected
    this.options.onLink(connected ? 'up' : 'down')
  }

  /** Sleep, but wake immediately when told to stop. */
  private wait(ms: number): Promise<void> {
    if (this.aborted.signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const signal = this.aborted.signal
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}
