import { connect, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Reverse relay that streams the Worker's desktop to NearBot.
 *
 * Control cannot reach into the sandbox, so the relay dials out: one WebSocket
 * to `/api/bridge/desktop` for the life of the Worker. Control multiplexes its
 * viewers over it; for every channel Control opens, the relay opens one TCP
 * connection to the local VNC server and copies bytes both ways. Every message
 * is one op byte, a big-endian uint32 channel and the payload.
 */

const OPEN = 1
const DATA = 2
const CLOSE = 3
const HEADER = 5
const MAX_BACKOFF_MS = 30_000

/** The part of the WebSocket API the relay uses. */
export interface RelaySocket {
  binaryType: string
  readonly readyState: number
  send(data: Uint8Array): void
  close(): void
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export interface DesktopRelayOptions {
  /** Control origin, e.g. `https://nearbot.example`. */
  readonly origin: string
  readonly token: string
  readonly sessionId: string
  /** Local VNC server port. */
  readonly vncPort: number
  readonly warn: (message: string) => void
  /** Injected in tests. */
  readonly open?: (url: string, headers: Record<string, string>) => RelaySocket
}

function frame(op: number, channel: number, payload?: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(HEADER + (payload?.length ?? 0))
  out[0] = op
  out.writeUInt32BE(channel, 1)
  if (payload !== undefined) out.set(payload, HEADER)
  return out
}

/** Node's WebSocket (undici) accepts request headers; the DOM typing does not. */
const NodeWebSocket = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => RelaySocket

export class DesktopRelay {
  private readonly abort = new AbortController()
  private socket: RelaySocket | undefined
  private loop: Promise<void> | undefined

  constructor(private readonly options: DesktopRelayOptions) {}

  start(): Promise<void> {
    return this.loop ??= this.run()
  }

  async stop(): Promise<void> {
    this.abort.abort()
    this.socket?.close()
    await this.loop
  }

  private async run(): Promise<void> {
    let backoff = 1000
    let reported = false
    while (!this.abort.signal.aborted) {
      const connected = await this.session()
      if (this.abort.signal.aborted) break
      if (connected) {
        backoff = 1000
        reported = false
      } else {
        if (!reported) this.options.warn('Desktop stream is not connected; retrying')
        reported = true
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
      }
      await delay(backoff, undefined, { signal: this.abort.signal }).catch(() => {})
    }
  }

  /** One upstream connection; resolves with whether it was established. */
  private session(): Promise<boolean> {
    const { origin, token, sessionId, vncPort } = this.options
    const url = origin.replace(/^http/u, 'ws') + '/api/bridge/desktop'
    const headers = { Authorization: 'Bearer ' + token, 'X-NearBot-Session': sessionId }
    const open = this.options.open ?? ((target, init) => new NodeWebSocket(target, { headers: init }))
    const socket = open(url, headers)
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    const channels = new Map<number, Socket>()
    const send = (op: number, channel: number, payload?: Uint8Array) => {
      if (socket.readyState === 1) socket.send(frame(op, channel, payload))
    }
    let connected = false
    return new Promise((resolve) => {
      socket.addEventListener('open', () => { connected = true })
      socket.addEventListener('message', ({ data }) => {
        if (!(data instanceof ArrayBuffer) || data.byteLength < HEADER) return
        const bytes = new Uint8Array(data)
        const channel = Buffer.from(data).readUInt32BE(1)
        const payload = bytes.subarray(HEADER)
        if (bytes[0] === OPEN && !channels.has(channel)) {
          const vnc = connect({ host: '127.0.0.1', port: vncPort })
          channels.set(channel, vnc)
          vnc.on('data', (chunk: Buffer) => send(DATA, channel, chunk))
          vnc.on('error', () => {})
          vnc.on('close', () => {
            if (channels.get(channel) !== vnc) return
            channels.delete(channel)
            send(CLOSE, channel)
          })
        } else if (bytes[0] === DATA) {
          channels.get(channel)?.write(payload)
        } else if (bytes[0] === CLOSE) {
          const vnc = channels.get(channel)
          channels.delete(channel)
          vnc?.destroy()
        }
      })
      socket.addEventListener('error', () => {})
      socket.addEventListener('close', () => {
        for (const vnc of channels.values()) vnc.destroy()
        channels.clear()
        if (this.socket === socket) this.socket = undefined
        resolve(connected)
      })
    })
  }
}
