/**
 * The wire pieces both OneBot transports share.
 *
 * OneBot v11 runs over a single full-duplex WebSocket: events arrive
 * unsolicited, and actions are requests paired with responses by `echo`. Who
 * dialed the socket is a deployment decision — forward means we dial the
 * implementation, reverse means it dials us — but the envelopes are identical,
 * so they are parsed here once and each transport only supplies the socket.
 *
 * @module @super110/adaptor-onebot/transport
 */

/** The subset of the WebSocket API a OneBot transport uses. */
export interface SocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'close' | 'error' | 'message', handler: (event: unknown) => void): void
}

export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike

/** The global `WebSocket` (undici), wrapped so tests can substitute it. */
export const nodeSocketFactory: SocketFactory = (url, headers) => {
  const Ctor = (globalThis as unknown as { WebSocket: new (url: string, options: { headers: Record<string, string> }) => SocketLike }).WebSocket
  return new Ctor(url, { headers })
}

/** A OneBot action response envelope. */
export interface OneBotResponse {
  status: string
  retcode: number
  data?: unknown
  /** Human-readable failure text; implementations disagree on the field name. */
  wording?: string
  /** The same sentence under the name NapCat and go-cqhttp use. */
  message?: string
  echo?: unknown
}

/**
 * What the source needs from a connection, whichever side dialed it.
 *
 * The source is written against this and never against a socket, which is what
 * keeps "forward" and "reverse" from becoming two versions of {@link
 * OneBotSource}.
 */
export interface OneBotTransport {
  /** Dial or bind. Rejecting must leave no socket and no listener behind. */
  connect(): Promise<void>
  /** Whether an action can be sent right now. */
  readonly connected: boolean
  /** The local port actually bound, for transports that listen; undefined otherwise. */
  readonly port: number | undefined
  /**
   * Send one action and await its response.
   *
   * @returns the response envelope; a non-zero `retcode` is returned rather
   *   than thrown, because "the group does not exist" is an answer, not a fault.
   */
  call(action: string, params?: Record<string, unknown>): Promise<OneBotResponse>
  /** Release the socket, and the listener when there is one. Idempotent. */
  close(): void | Promise<void>
}

/** One pending action response. */
interface Pending {
  resolve(value: OneBotResponse): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export interface ActionChannelOptions {
  readonly requestTimeoutMs: number
  /** Called for every unsolicited event frame. */
  readonly onEvent: (event: Record<string, unknown>) => void
  /** Injected for tests; defaults to the platform timer. */
  readonly schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
}

/**
 * The `echo` bookkeeping of one connection.
 *
 * Responses are matched to actions by `echo` alone, so nothing here knows or
 * cares which side of the socket the peer is.
 */
export class ActionChannel {
  private echo = 0
  private readonly pending = new Map<number, Pending>()

  constructor(private readonly options: ActionChannelOptions) {}

  /** Send one action through `send` and await its response. */
  call(send: (text: string) => void, action: string, params: Record<string, unknown> = {}): Promise<OneBotResponse> {
    const echo = ++this.echo
    const schedule = this.options.schedule ?? setTimeout
    const promise = new Promise<OneBotResponse>((resolve, reject) => {
      const timer = schedule(() => {
        this.pending.delete(echo)
        reject(new Error(`onebot: action "${action}" timed out after ${this.options.requestTimeoutMs}ms`))
      }, this.options.requestTimeoutMs)
      this.pending.set(echo, { resolve, reject, timer })
    })
    send(JSON.stringify({ action, params, echo }))
    return promise
  }

  /** Feed one raw frame: an event goes up, a response settles its action. */
  receive(raw: unknown): void {
    const text = typeof raw === 'string' ? raw : ''
    if (text === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null) return
    const record = parsed as Record<string, unknown>
    if (record['post_type'] !== undefined) {
      this.options.onEvent(record)
      return
    }
    const echo = record['echo']
    if (typeof echo !== 'number') return
    const pending = this.pending.get(echo)
    if (!pending) return
    this.pending.delete(echo)
    clearTimeout(pending.timer)
    pending.resolve(record as unknown as OneBotResponse)
  }

  /** Fail every action still waiting, e.g. because the connection went away. */
  rejectAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }
}
