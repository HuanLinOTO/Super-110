/**
 * The receiving end: one gateway session, plus the redial behind it.
 *
 * It sits where telegram's poller sits, but the shape is nothing like it: QQ
 * pushes into the connection instead of being asked, so there is no offset here.
 * Heartbeats take its place — the peer uses them to see the connection is alive,
 * and we use them to notice it has died.
 *
 * Unlike Discord, QQ *does* offer a resume: after a drop the platform replays the
 * events that landed while the link was down, which is strictly better than a
 * fresh identify for a bot that is supposed to answer people. It is still safe,
 * because every event carries the same message id it carried the first time and
 * the core drops the repeat. So a redial resumes when there is a session to resume
 * and identifies when there is not — and op 9 (invalid session) is how the
 * platform says "that resume was not valid", so it throws the session away.
 *
 * The access token expires in about two hours; a redial an hour from now needs a
 * new one. That is why the token is a provider, not a string: this file never
 * holds a credential it might be about to outlive.
 *
 * @module @super110/adaptor-qqbot/gateway
 */

import { GatewayOp, type GatewayHello, type GatewayIdentify, type GatewayPayload, type GatewayReady, type GatewayResume } from './wire.ts'

/** The smallest slice of the WebSocket API a gateway connection uses. */
export interface SocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'close' | 'error' | 'message', handler: (event: unknown) => void): void
}

/** The dial function. Tests inject a fake; production uses the global WebSocket. */
export type SocketFactory = (url: string) => SocketLike

export const nodeSocketFactory: SocketFactory = (url) => {
  const Ctor = (globalThis as unknown as { WebSocket: new (url: string) => SocketLike }).WebSocket
  return new Ctor(url)
}

/**
 * Close codes that mean do not dial again.
 *
 * 4004 is a token the platform will not accept, 4010-4014 are a parameter or
 * intent mistake. Redialling ten thousand times returns the same answer each
 * time and turns one readable error into a screenful. Everything else (1000,
 * 1001, 1006, 4000) is a dropped link, and a dropped link gets redialled.
 */
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])

/** Used when the platform's hello carries no usable interval. */
const DEFAULT_HEARTBEAT_MS = 30_000

export interface QqbotGatewayOptions {
  /** Gateway address, e.g. `wss://api.sgroup.qq.com/websocket/`. */
  readonly url: string
  /** Produces the access token a fresh identify or resume needs. */
  readonly tokenProvider: () => Promise<string>
  /** The intents bitmask. Its default lives in the config in index.ts. */
  readonly intents: number
  /** How long to wait before dialling again after a drop. */
  readonly reconnectDelayMs: number
  /** Called with the event name and payload of every DISPATCH frame. */
  readonly onDispatch: (event: string, data: unknown) => void
  /** READY arrived: who this connection is signed in as. */
  readonly onReady?: (ready: GatewayReady) => void
  readonly onError: (error: unknown) => void
  /** Connection state changes; this is the row the panel draws. */
  readonly onState?: (state: 'connecting' | 'open' | 'closed') => void
  /** Injected dialling; defaults to the global WebSocket. */
  readonly socketFactory?: SocketFactory
}

export class QqbotGateway {
  private socket: SocketLike | undefined
  private readonly dial: SocketFactory
  /** The caller asked to stop: no later close may trigger a redial. */
  private stopped = true
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  /** Sequence number of the latest DISPATCH; a heartbeat carries it back. */
  private seq: number | null = null
  /** Whether the last heartbeat was ACKed. If not, the connection is half dead. */
  private acked = true
  /** The session a redial resumes. Dropped on op 9, which is what op 9 means. */
  private session: string | undefined
  /**
   * Still waiting for the socket to open.
   *
   * Closing before it opens is a special failure: start() rejects because of it, so
   * no redial may be scheduled here — otherwise one failed start leaves a redial
   * loop running that nobody is waiting for.
   */
  private dialing = false

  constructor(private readonly options: QqbotGatewayOptions) {
    this.dial = options.socketFactory ?? nodeSocketFactory
  }

  /**
   * Dial, and return once the socket is open.
   *
   * The return deliberately comes before READY: start() means the source has begun
   * listening, while READY needs a full round trip that never comes when the token
   * is wrong. A rejected credential is reported through onError plus no redial, and
   * it does not block startup.
   */
  async start(): Promise<void> {
    this.stopped = false
    await this.connect()
  }

  /** Stop: disconnect and clear every timer. Safe to repeat. */
  stop(): void {
    this.stopped = true
    this.clearTimers()
    const socket = this.socket
    this.socket = undefined
    if (socket === undefined) return
    try {
      // 1000 is a normal close. Any other code gets this process treated as a
      // dropped connection on the next tick.
      socket.close(1000)
    } catch {
      // A socket that is already gone throws target-state-already-reached.
    }
    this.options.onState?.('closed')
  }

  /** The session id currently held, for diagnostics. */
  get sessionId(): string | undefined {
    return this.session
  }

  private async connect(): Promise<void> {
    this.options.onState?.('connecting')
    const socket = this.dial(this.options.url)
    this.socket = socket
    this.dialing = true
    socket.addEventListener('message', (event) => this.onFrame(event))
    socket.addEventListener('close', (event) => this.onClose(event))
    socket.addEventListener('error', () => {
      // An error is always followed by a close, so redialling lives in the close
      // handler only; otherwise one drop dials twice.
      this.options.onError(new Error('qqbot gateway socket error'))
    })
    try {
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve())
        // A refused handshake produces error plus close and never an open. Waiting
        // on open alone would leave start() pending forever, and a start that never
        // returns is the hardest kind of breakage to diagnose.
        socket.addEventListener('close', (event) =>
          reject(new Error('qqbot gateway closed before it opened (close code ' + String(closeCodeOf(event) ?? 'unknown') + ')')),
        )
      })
    } finally {
      this.dialing = false
    }
    this.options.onState?.('open')
  }

  /** Handle one frame. A frame that will not parse is recorded, never fatal to the link. */
  private onFrame(event: unknown): void {
    const raw = payloadOf(event)
    if (raw === undefined) return
    let frame: GatewayPayload
    try {
      frame = JSON.parse(raw) as GatewayPayload
    } catch {
      this.options.onError(new Error('qqbot gateway sent a frame that is not JSON'))
      return
    }
    switch (frame.op) {
      case GatewayOp.HELLO: {
        const interval = (frame.d as GatewayHello | undefined)?.heartbeat_interval
        void this.authenticate()
        this.startHeartbeat(typeof interval === 'number' && interval > 0 ? interval : DEFAULT_HEARTBEAT_MS)
        return
      }
      case GatewayOp.HEARTBEAT: {
        // The server may ask for a heartbeat at any time, to probe the connection.
        this.heartbeat()
        return
      }
      case GatewayOp.HEARTBEAT_ACK: {
        this.acked = true
        return
      }
      case GatewayOp.DISPATCH: {
        if (typeof frame.s === 'number') this.seq = frame.s
        const name = frame.t
        if (typeof name !== 'string') return
        if (name === 'READY') {
          const ready = frame.d as GatewayReady
          if (typeof ready.session_id === 'string' && ready.session_id !== '') this.session = ready.session_id
          this.options.onReady?.(ready)
        }
        this.options.onDispatch(name, frame.d)
        return
      }
      case GatewayOp.RECONNECT: {
        // The peer wants a different connection. Drop this one; the close handles
        // the redial, and the session survives so the redial resumes.
        this.drop()
        return
      }
      case GatewayOp.INVALID_SESSION: {
        // Whatever was just sent was not acceptable — an identify with an intent
        // this bot lacks, or a resume of a session that is gone. Forgetting the
        // session is what makes the next dial identify instead of resume into the
        // same refusal.
        this.session = undefined
        this.options.onError(new Error('qqbot gateway rejected the session (op 9)'))
        this.drop()
        return
      }
      default:
        // Unknown opcodes are ignored: the platform has added some (12, 13) and
        // ignoring is better than crashing.
        return
    }
  }

  /** Identify on a fresh link, resume on a redial. */
  private async authenticate(): Promise<void> {
    let token: string
    try {
      token = await this.options.tokenProvider()
    } catch (error) {
      // Without a token there is nothing to send, and staying connected to a socket
      // that cannot identify only burns the heartbeat budget.
      this.options.onError(error)
      this.drop()
      return
    }
    const bearer = 'QQBot ' + token
    const session = this.session
    if (session !== undefined) {
      const resume: GatewayResume = { token: bearer, session_id: session, seq: this.seq }
      this.send({ op: GatewayOp.RESUME, d: resume })
      return
    }
    const identify: GatewayIdentify = {
      token: bearer,
      intents: this.options.intents,
      shard: [0, 1],
      properties: { $os: process.platform, $browser: 'super110', $device: 'super110' },
    }
    this.send({ op: GatewayOp.IDENTIFY, d: identify })
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer)
    this.acked = true
    const schedule = (): void => {
      this.heartbeatTimer = setTimeout(() => {
        if (this.stopped) return
        // The previous heartbeat was never ACKed: the connection is half dead.
        if (!this.acked) {
          this.drop()
          return
        }
        this.acked = false
        this.heartbeat()
        schedule()
      }, intervalMs)
    }
    schedule()
  }

  private heartbeat(): void {
    this.send({ op: GatewayOp.HEARTBEAT, d: this.seq })
  }

  private send(frame: GatewayPayload): void {
    const socket = this.socket
    if (socket === undefined || socket.readyState !== 1) return
    try {
      socket.send(JSON.stringify(frame))
    } catch (error: unknown) {
      this.options.onError(error)
    }
  }

  /** Drop the current socket; the close handler owns redialling for every drop. */
  private drop(): void {
    this.clearTimers()
    const socket = this.socket
    this.socket = undefined
    if (socket === undefined) {
      this.scheduleReconnect()
      return
    }
    try {
      socket.close(4000)
    } catch {
      // As above: an already dead socket needs nothing.
    }
  }

  private onClose(event: unknown): void {
    this.clearTimers()
    this.socket = undefined
    this.options.onState?.('closed')
    if (this.stopped) return
    // A failure while dialling is expressed by start() rejecting, so no redial here.
    if (this.dialing) return
    const code = closeCodeOf(event)
    if (code !== undefined && FATAL_CLOSE_CODES.has(code)) {
      // No redial: this is a configuration error, and redialling only fills the log.
      this.options.onError(new Error('qqbot gateway refused the connection (close code ' + String(code) + ')'))
      return
    }
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.stopped) return
      void this.connect().catch((error: unknown) => {
        // A failed dial is one more kind of drop: report it, then try again. No
        // exponential backoff — this dials one known address, and backing off only
        // makes recovery slower.
        this.options.onError(error)
        this.scheduleReconnect()
      })
    }, this.options.reconnectDelayMs)
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }
}

/** Pull the string payload out of a message event. A text frame is a string; anything else is nothing. */
function payloadOf(event: unknown): string | undefined {
  if (typeof event === 'string') return event
  if (typeof event === 'object' && event !== null && 'data' in event) {
    const data = (event as { data?: unknown }).data
    if (typeof data === 'string') return data
  }
  return undefined
}

/** Pull the close code out of a close event. */
function closeCodeOf(event: unknown): number | undefined {
  if (typeof event === 'object' && event !== null && 'code' in event) {
    const code = (event as { code?: unknown }).code
    if (typeof code === 'number') return code
  }
  return undefined
}
