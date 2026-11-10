/**
 * The receiving half: one Stream socket, its acks, and the reconnect behind it.
 *
 * DingTalk pushes instead of answering questions, so there is no poll loop here —
 * the adapter asks the gateway for a single-use ticket, dials the socket it names,
 * and answers every frame. Three things about that are easy to get wrong and are
 * the whole of this file:
 *
 * - the ticket lasts 90 seconds and works for exactly one connection, so it is
 *   fetched per dial and never cached;
 * - a frame must be acked with the `messageId` it arrived with, or the platform
 *   spends the connection re-pushing it;
 * - `SYSTEM/ping` expects its own `opaque` value back, and `SYSTEM/disconnect` is
 *   the platform announcing that it is about to hang up.
 *
 * The socket URL carries the ticket, which is a credential. Nothing in this file
 * puts that URL into a message, a log line or an error.
 *
 * @module @super110/adaptor-dingtalk/stream
 */

import type { DingtalkApi } from './api.ts'
import type { DingtalkAck, DingtalkFrame } from './wire.ts'

/** Reported to the gateway so the platform can tell what is dialing it. */
const USER_AGENT = 'super110-adaptor-dingtalk/0.1.0'

/**
 * The part of a WebSocket this adapter uses.
 *
 * Declared structurally rather than taking the DOM lib: the same code runs under
 * Node, where the global may be absent, and a test supplies its own stand-in.
 */
export interface DingtalkSocket {
  onopen: (() => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  send(data: string): void
  close(): void
}

/** Builds one socket. Injected so tests never open a real connection. */
export type DingtalkSocketFactory = (url: string) => DingtalkSocket

/** The runtime's own WebSocket, or a clear complaint when there is none. */
export function defaultSocketFactory(url: string): DingtalkSocket {
  const ctor = (globalThis as { WebSocket?: new (address: string) => DingtalkSocket }).WebSocket
  if (ctor === undefined) {
    throw new Error('this runtime has no WebSocket; supply one through socketFactory')
  }
  return new ctor(url)
}

export interface DingtalkStreamOptions {
  readonly api: DingtalkApi
  readonly reconnectDelayMs: number
  readonly socketFactory: DingtalkSocketFactory
  /** Handed one callback frame at a time, after it has been acked. */
  readonly onFrame: (frame: DingtalkFrame) => Promise<void>
  readonly onError: (error: unknown) => void
  /** Told when the link goes up or comes back down, so health tells the truth. */
  readonly onLink: (up: boolean) => void
}

/** Read the `opaque` value a ping frame wants echoed. */
function opaqueOf(data: string | undefined): string {
  try {
    const parsed = JSON.parse(data ?? '{}') as { opaque?: unknown }
    return typeof parsed.opaque === 'string' ? parsed.opaque : ''
  } catch {
    return ''
  }
}

export class DingtalkStream {
  private socket: DingtalkSocket | undefined
  private running = false
  private retry: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: DingtalkStreamOptions) {}

  /**
   * Dial once and hand the result to the reconnect loop.
   *
   * The first attempt is awaited so that a caller which started the source has a
   * link state instead of hope. A failed attempt is not fatal: a refused
   * credential and a flapping network look the same from here, and coming back on
   * its own is what a bot is expected to do.
   */
  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    await this.dial()
  }

  /** Hang up and stop coming back. Idempotent. */
  async stop(): Promise<void> {
    this.running = false
    if (this.retry !== undefined) {
      clearTimeout(this.retry)
      this.retry = undefined
    }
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

  private async dial(): Promise<void> {
    if (!this.running) return
    let credentials: { endpoint: string; ticket: string }
    try {
      credentials = await this.options.api.openStream(USER_AGENT)
    } catch (error) {
      this.options.onError(error)
      this.scheduleRetry()
      return
    }
    const url = credentials.endpoint + (credentials.endpoint.includes('?') ? '&' : '?')
      + 'ticket=' + encodeURIComponent(credentials.ticket)
    let socket: DingtalkSocket
    try {
      socket = this.options.socketFactory(url)
    } catch (error) {
      this.options.onError(error)
      this.scheduleRetry()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      if (!this.running) return
      this.options.onLink(true)
    }
    socket.onmessage = (event) => {
      void this.handleFrame(String(event.data))
    }
    socket.onclose = () => {
      this.options.onLink(false)
      this.socket = undefined
      this.scheduleRetry()
    }
    socket.onerror = () => {
      // The socket reports a failure and then closes; the close handler is where
      // the reconnect decision lives, so this only records that it happened.
      this.options.onError(new Error('the dingtalk stream socket reported an error'))
    }
  }

  private scheduleRetry(): void {
    if (!this.running || this.retry !== undefined) return
    this.retry = setTimeout(() => {
      this.retry = undefined
      void this.dial()
    }, this.options.reconnectDelayMs)
  }

  private async handleFrame(raw: string): Promise<void> {
    let frame: DingtalkFrame
    try {
      frame = JSON.parse(raw) as DingtalkFrame
    } catch {
      this.options.onError(new Error('the dingtalk stream sent a frame that is not JSON'))
      return
    }
    const messageId = typeof frame.headers?.messageId === 'string' ? frame.headers.messageId : ''
    const topic = typeof frame.headers?.topic === 'string' ? frame.headers.topic : ''
    // Without a message id there is nothing to ack against, so the frame cannot be
    // answered at all; dropping it is the only honest response.
    if (messageId === '') return

    if (frame.type === 'SYSTEM') {
      if (topic === 'ping') {
        this.ack(messageId, JSON.stringify({ opaque: opaqueOf(frame.data) }))
        return
      }
      if (topic === 'disconnect') {
        // The platform says it is about to hang up and then waits ten seconds for
        // silence. Closing now is the same outcome, ten seconds earlier.
        this.socket?.close()
        return
      }
      this.ack(messageId, '{"response":null}')
      return
    }

    // Acked before the callback is handed over: an ack is a delivery signal, and
    // letting an ingest (or a slow worker behind it) decide when to send it would
    // delay the one part of this path that must stay cheap.
    this.ack(messageId, '{"response":null}')
    try {
      await this.options.onFrame(frame)
    } catch (error) {
      this.options.onError(error)
    }
  }

  private ack(messageId: string, data: string): void {
    const ack: DingtalkAck = {
      code: 200,
      message: 'OK',
      headers: { messageId, contentType: 'application/json' },
      data,
    }
    try {
      this.socket?.send(JSON.stringify(ack))
    } catch {
      // The socket died between the frame and the answer; the platform will push
      // again on the next connection, and the core de-duplicates by event id.
    }
  }
}
