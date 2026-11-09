/**
 * The forward transport: this process dials the OneBot implementation.
 *
 * Forward WS needs no listener of our own, which is what the first deployment
 * used, so it stays the default. A reconnect is normal operation rather than an
 * error — implementations restart, get updated, and drop idle sockets.
 *
 * Everything protocol-shaped lives in {@link ActionChannel}; this module only
 * owns the dialling and the redial loop.
 *
 * @module @super110/adaptor-onebot/client
 */

import { ActionChannel, nodeSocketFactory } from './transport.ts'
import type { OneBotResponse, OneBotTransport, SocketFactory, SocketLike } from './transport.ts'

export * from './transport.ts'

export interface ClientOptions {
  readonly endpoint: string
  readonly token: string
  readonly requestTimeoutMs: number
  readonly reconnectDelayMs: number
  readonly onEvent: (event: Record<string, unknown>) => void
  readonly onStateChange?: (state: 'connecting' | 'open' | 'closed', detail?: string) => void
  readonly socketFactory?: SocketFactory
  /** Injected for tests; defaults to the platform timer. */
  readonly schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
}

export class OneBotClient implements OneBotTransport {
  private socket: SocketLike | undefined
  private closed = false
  private readonly channel: ActionChannel
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: ClientOptions) {
    this.channel = new ActionChannel({
      requestTimeoutMs: options.requestTimeoutMs,
      onEvent: options.onEvent,
      ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
    })
  }

  /** Dial and keep the connection alive until {@link close}. */
  async connect(): Promise<void> {
    this.closed = false
    return this.dial()
  }

  /** Whether the socket is currently usable. */
  get connected(): boolean {
    // 1 === OPEN in the WebSocket readyState vocabulary.
    return this.socket?.readyState === 1
  }

  /** Forward mode dials out, so it binds nothing. */
  get port(): undefined {
    return undefined
  }

  /** Send one action and await its response. */
  async call(action: string, params: Record<string, unknown> = {}): Promise<OneBotResponse> {
    const socket = this.socket
    if (!socket || socket.readyState !== 1) throw new Error('onebot: not connected')
    return this.channel.call((text) => socket.send(text), action, params)
  }

  /** Close the socket and stop reconnecting. */
  close(): void {
    this.closed = true
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.channel.rejectAll(new Error('onebot: client closed'))
    try {
      this.socket?.close()
    } catch {
      // A socket that is already gone is the outcome we wanted.
    }
    this.socket = undefined
  }

  private async dial(): Promise<void> {
    const { endpoint, token } = this.options
    const headers: Record<string, string> = token === '' ? {} : { Authorization: `Bearer ${token}` }
    this.options.onStateChange?.('connecting')
    const factory = this.options.socketFactory ?? nodeSocketFactory
    const socket = factory(endpoint, headers)
    this.socket = socket

    await new Promise<void>((resolve, reject) => {
      let settled = false
      socket.addEventListener('open', () => {
        if (!settled) {
          settled = true
          this.options.onStateChange?.('open')
          resolve()
        }
      })
      socket.addEventListener('error', (event) => {
        const detail = String((event as { message?: string }).message ?? 'socket error')
        if (!settled) {
          settled = true
          reject(new Error(`onebot: connect failed: ${detail}`))
        }
        this.options.onStateChange?.('closed', detail)
      })
      socket.addEventListener('close', (event) => {
        const detail = `closed code=${String((event as { code?: number }).code ?? '?')}`
        this.options.onStateChange?.('closed', detail)
        if (!settled) {
          settled = true
          reject(new Error(`onebot: ${detail}`))
        }
        this.scheduleReconnect()
      })
      socket.addEventListener('message', (event) => {
        this.channel.receive((event as { data?: unknown }).data)
      })
    })
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== undefined) return
    const schedule = this.options.schedule ?? setTimeout
    this.reconnectTimer = schedule(() => {
      this.reconnectTimer = undefined
      if (this.closed) return
      void this.dial().catch(() => {
        // A failed redial is retried by the same path; the delay is the backoff.
      })
    }, this.options.reconnectDelayMs)
  }
}
