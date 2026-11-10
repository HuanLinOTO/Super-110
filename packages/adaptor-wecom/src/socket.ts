/**
 * The long connection: one socket, its subscribe frame, its heartbeat, and the
 * reconnect behind it.
 *
 * WeCom pushes instead of answering questions, so there is no poll loop here.
 * The client dials, subscribes with the bot credentials, and from then on the
 * same socket carries messages in and answers out. Four things about that are
 * easy to get wrong and are the whole of this file:
 *
 * - the subscribe frame must be acknowledged before anything else is sent, and
 *   its answer is the only proof the credentials were accepted;
 * - every frame the client sends is paired with its answer by `req_id`, so a
 *   refused send is a fact rather than a timeout;
 * - an idle connection hibernates, so the heartbeat is load-bearing: two missed
 *   acks in a row are the signal to treat the link as dead and dial again;
 * - WeCom allows one live connection per bot. A second subscriber gets the first
 *   one kicked with a `disconnected_event` rather than a socket error, which is
 *   a reconnect request in a different costume.
 *
 * The subscribe body carries the bot secret. Nothing in this file puts a frame
 * body into an error, a log line or a thrown message.
 *
 * @module @super110/adaptor-wecom/socket
 */

import {
  EVENT_DISCONNECTED,
  type WecomEventCallbackBody,
  type WecomFrame,
  type WecomMsgCallbackBody,
  type WecomSubscribeBody,
} from './wire.ts'

/**
 * The part of a WebSocket this adapter uses.
 *
 * Declared structurally rather than reaching for the DOM lib: the same code runs
 * under Node, where the global may be absent, and a test supplies its own
 * stand-in.
 */
export interface WecomSocket {
  onopen: (() => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  send(data: string): void
  close(): void
}

/** Builds one socket. Injected so tests never open a real connection. */
export type WecomSocketFactory = (url: string) => WecomSocket

/** The runtime's own WebSocket, or a clear complaint when there is none. */
export function defaultSocketFactory(url: string): WecomSocket {
  const ctor = (globalThis as { WebSocket?: new (address: string) => WecomSocket }).WebSocket
  if (ctor === undefined) {
    throw new Error('this runtime has no WebSocket; supply one through socketFactory')
  }
  return new ctor(url)
}

/** How many heartbeats in a row may go unanswered before the link is called dead. */
const MAX_MISSED_ACKS = 2

export interface WecomConnectionOptions {
  /** Socket address, e.g. `wss://openws.work.weixin.qq.com`. */
  readonly endpoint: string
  readonly botId: string
  /** Spent once per connection in the subscribe frame. */
  readonly botSecret: string
  /** How long to wait before dialing again after the socket drops. */
  readonly reconnectDelayMs: number
  /** Heartbeat period. */
  readonly pingIntervalMs: number
  /** How long to wait for the answer to one frame. */
  readonly ackTimeoutMs: number
  readonly socketFactory: WecomSocketFactory
  /** Handed one person's message at a time, in the order the platform pushed them. */
  readonly onMessage: (body: WecomMsgCallbackBody) => Promise<void>
  readonly onError: (error: unknown) => void
  /** Told when the link goes up or comes back down, so health tells the truth. */
  readonly onLink: (up: boolean) => void
}

/** One frame waiting for its answer. */
interface PendingAck {
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export class WecomConnection {
  private socket: WecomSocket | undefined
  private running = false
  private retry: ReturnType<typeof setTimeout> | undefined
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private missed = 0
  private seq = 0
  private readonly pending = new Map<string, PendingAck>()

  constructor(private readonly options: WecomConnectionOptions) {}

  /**
   * Dial, subscribe, and start reading.
   *
   * The first attempt is awaited so a caller that started the source has a real
   * link state instead of hope. A failed attempt is not fatal: a refused
   * credential and a flapping network look identical from here, and coming back
   * on its own is what a bot is expected to do.
   */
  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    await this.dial()
  }

  /** Hang up and stop coming back. Idempotent. */
  async stop(): Promise<void> {
    this.running = false
    this.clearTimers()
    this.rejectPending('the connection was closed')
    const socket = this.socket
    this.socket = undefined
    // Handlers first: a close triggered by this call must not schedule a reconnect.
    if (socket !== undefined) {
      socket.onclose = null
      socket.onerror = null
      socket.onmessage = null
      socket.onopen = null
      try {
        socket.close()
      } catch {
        // A socket already gone is the outcome that was wanted.
      }
    }
    this.options.onLink(false)
  }

  /**
   * Send one frame and wait for the platform to accept it.
   *
   * @param cmd - frame command.
   * @param body - its body, or undefined for a frame that carries none.
   * @throws when the link is down, when the platform answers with a non-zero
   *   code, or when no answer arrives. An unanswered send is reported as a
   *   failure on purpose: the ack is the only delivery signal this transport
   *   has, so treating silence as success would make a real failure disappear.
   */
  async send(cmd: string, body: unknown): Promise<void> {
    const socket = this.socket
    if (socket === undefined) throw new Error('wecom: the long connection is not open')
    const reqId = cmd + '_' + String(++this.seq)
    const frame = { cmd, headers: { req_id: reqId }, ...(body === undefined ? {} : { body }) }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error('wecom: no answer to ' + cmd + ' within ' + this.options.ackTimeoutMs + 'ms'))
      }, this.options.ackTimeoutMs)
      this.pending.set(reqId, { resolve, reject, timer })
      try {
        socket.send(JSON.stringify(frame))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(reqId)
        reject(error instanceof Error ? error : new Error('wecom: the socket refused the frame'))
      }
    })
  }

  private async dial(): Promise<void> {
    if (!this.running) return
    let socket: WecomSocket
    try {
      socket = this.options.socketFactory(this.options.endpoint)
    } catch (error) {
      this.options.onError(error)
      this.scheduleRetry()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      if (!this.running) return
      // Subscribed, not merely opened: an open socket with a refused credential
      // is a link that will never carry a message, and reporting it as up would
      // put a healthy dot on a dead bot.
      void this.subscribe().catch((error: unknown) => {
        this.options.onError(error)
        this.dropSocket()
      })
    }
    socket.onmessage = (event) => {
      void this.handleFrame(String(event.data))
    }
    socket.onclose = () => {
      this.options.onLink(false)
      this.clearTimers()
      this.rejectPending('the connection dropped')
      this.socket = undefined
      this.scheduleRetry()
    }
    socket.onerror = () => {
      // The socket reports a failure and then closes; the close handler owns the
      // reconnect decision, so this only records that it happened.
      this.options.onError(new Error('the wecom socket reported an error'))
    }
  }

  /** Prove the credentials and start the heartbeat. */
  private async subscribe(): Promise<void> {
    const body: WecomSubscribeBody = { bot_id: this.options.botId, secret: this.options.botSecret }
    await this.send('aibot_subscribe', body)
    if (!this.running) return
    this.missed = 0
    this.options.onLink(true)
    this.startHeartbeat()
  }

  private startHeartbeat(): void {
    this.clearHeartbeat()
    this.heartbeat = setInterval(() => {
      if (!this.running) return
      if (this.missed >= MAX_MISSED_ACKS) {
        // An idle WeCom connection hibernates; a socket that stops answering is
        // gone even when it has not said so, and waiting for the close event can
        // mean waiting for the operating system's timeout.
        this.options.onError(new Error('wecom: no heartbeat answer in ' + String(this.missed) + ' consecutive pings'))
        this.dropSocket()
        return
      }
      this.missed += 1
      void this.send('ping', undefined)
        .then(() => {
          this.missed = 0
        })
        .catch(() => {
          // Counted by the next tick; a heartbeat that must not raise an alarm of
          // its own is what MAX_MISSED_ACKS is for.
        })
    }, this.options.pingIntervalMs)
  }

  private async handleFrame(raw: string): Promise<void> {
    let frame: WecomFrame
    try {
      frame = JSON.parse(raw) as WecomFrame
    } catch {
      this.options.onError(new Error('the wecom socket sent a frame that is not JSON'))
      return
    }
    const cmd = frame.cmd ?? ''
    const reqId = typeof frame.headers?.req_id === 'string' ? frame.headers.req_id : ''

    // An answer carries no cmd; it correlates by req_id and reports by errcode.
    if (cmd === '') {
      if (reqId === '') return
      this.settle(reqId, frame)
      return
    }

    if (cmd === 'ping') {
      // The platform may probe the client as well. Answering costs one frame and
      // is the difference between "quiet" and "gone" on their side.
      try {
        this.socket?.send(JSON.stringify({ cmd: 'pong', headers: { req_id: reqId } }))
      } catch {
        // The socket died between the probe and the answer; the close handler
        // will dial again.
      }
      return
    }
    if (cmd === 'pong') {
      this.missed = 0
      return
    }

    if (cmd === 'aibot_event_callback') {
      const body = frame.body as WecomEventCallbackBody | undefined
      if (body?.event?.eventtype === EVENT_DISCONNECTED) {
        // A second connection subscribed to the same bot. Reconnecting is what
        // this event asks for, and the retry delay is what keeps two processes
        // from kicking each other in a tight loop.
        this.options.onError(new Error('wecom: the platform disconnected this bot, likely a second connection'))
        this.dropSocket()
      }
      return
    }

    if (cmd === 'aibot_msg_callback') {
      const body = (frame.body ?? {}) as WecomMsgCallbackBody
      try {
        await this.options.onMessage(body)
      } catch (error) {
        this.options.onError(error)
      }
      return
    }

    // Any other cmd is a business frame this adapter does not subscribe to. It
    // is dropped quietly: an error per frame would fill the log with the
    // platform's own chatter.
  }

  /** Settle the request this answer belongs to. */
  private settle(reqId: string, frame: WecomFrame): void {
    const waiting = this.pending.get(reqId)
    if (waiting === undefined) return
    this.pending.delete(reqId)
    clearTimeout(waiting.timer)
    const code = typeof frame.errcode === 'number' ? frame.errcode : 0
    if (code === 0) {
      waiting.resolve()
      return
    }
    const detail = typeof frame.errmsg === 'string' && frame.errmsg !== '' ? frame.errmsg : 'no description'
    waiting.reject(new Error('wecom: errcode ' + String(code) + ': ' + this.scrub(detail)))
  }

  /**
   * Take the bot secret out of a platform sentence on its way into an error.
   *
   * A platform that echoes back what it did not like is common enough that this
   * cannot be left to its good behaviour: the sentence ends up in a log, and the
   * secret in it owns the bot. Guarded on length because `String.replace` with an
   * empty needle would splice `***` between every character.
   *
   * @param text - the platform's words.
   * @returns the same words with the secret removed.
   */
  private scrub(text: string): string {
    const secret = this.options.botSecret
    if (secret.length < 6) return text
    return text.split(secret).join('***')
  }

  private rejectPending(reason: string): void {
    for (const [reqId, waiting] of this.pending) {
      clearTimeout(waiting.timer)
      waiting.reject(new Error('wecom: ' + reason))
      this.pending.delete(reqId)
    }
  }

  /** Close the current socket and let the close handler dial again. */
  private dropSocket(): void {
    const socket = this.socket
    if (socket === undefined) return
    try {
      socket.close()
    } catch {
      // Closing an already-dead socket either closes it or is a no-op; both are
      // the outcome wanted here.
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat()
    if (this.retry !== undefined) {
      clearTimeout(this.retry)
      this.retry = undefined
    }
  }

  private scheduleRetry(): void {
    if (!this.running || this.retry !== undefined) return
    this.retry = setTimeout(() => {
      this.retry = undefined
      void this.dial()
    }, this.options.reconnectDelayMs)
  }
}
