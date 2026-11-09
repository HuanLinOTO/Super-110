/**
 * The reverse transport: the OneBot implementation dials us.
 *
 * Reverse WS is the shape that survives NAT, container networking, and an
 * implementation whose address is not fixed — the bot listens, the
 * implementation connects out and reconnects on its own. So this module owns a
 * listener instead of a redial loop, and it owns just enough of RFC 6455 to
 * accept one: a handshake, text frames, ping/pong, and close.
 *
 * A handshake is authenticated with `Authorization: Bearer <token>` before the
 * socket is upgraded. Anything else is refused with a status and destroyed, so an
 * unauthenticated peer never reaches the event pipeline.
 *
 * @module @super110/adaptor-onebot/reverse
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { ActionChannel } from './transport.ts'
import type { OneBotResponse, OneBotTransport } from './transport.ts'

/** The RFC 6455 handshake constant. */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** A single frame bigger than this is a bug or an attack, not an OneBot event. */
const MAX_FRAME_BYTES = 8 * 1024 * 1024
/** Frame opcodes, RFC 6455 §5.2. */
const OPCODE_TEXT = 0x1
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

export interface ReverseTransportOptions {
  /** Interface to bind. */
  readonly host: string
  /** Port to bind; 0 asks the operating system for a free one. */
  readonly port: number
  /** URL path an implementation must dial, e.g. `/onebot`. */
  readonly path: string
  /** Bearer token required on the handshake; empty accepts anonymous peers. */
  readonly token: string
  readonly requestTimeoutMs: number
  readonly onEvent: (event: Record<string, unknown>) => void
  readonly onStateChange?: (state: 'connecting' | 'open' | 'closed', detail?: string) => void
}

/**
 * The reverse transport.
 *
 * One listener, any number of connections; actions go out on the newest live
 * one, because that is the implementation that just said hello.
 */
export class ReverseOneBotTransport implements OneBotTransport {
  private server: Server | undefined
  private bound: number | undefined
  private readonly sockets = new Set<AcceptedSocket>()
  private readonly channel: ActionChannel

  constructor(private readonly options: ReverseTransportOptions) {
    this.channel = new ActionChannel({ requestTimeoutMs: options.requestTimeoutMs, onEvent: options.onEvent })
  }

  /** The port actually bound after {@link connect}, which is how port 0 is read back. */
  get port(): number | undefined {
    return this.bound
  }

  /** Reverse mode is usable only while an implementation is connected. */
  get connected(): boolean {
    return this.active() !== undefined
  }

  async connect(): Promise<void> {
    const server = createServer((_request, response) => {
      // Only the upgrade path carries OneBot; a plain HTTP hit is a misconfiguration.
      response.statusCode = 404
      response.end()
    })
    server.on('upgrade', (request, socket) => {
      this.upgrade(request, socket)
    })
    this.options.onStateChange?.('connecting')
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        reject(error)
      }
      server.once('error', onError)
      server.listen(this.options.port, this.options.host, () => {
        server.off('error', onError)
        server.on('error', (error: Error) => {
          this.options.onStateChange?.('closed', String(error))
        })
        resolve()
      })
    })
    const address = server.address()
    this.bound = typeof address === 'object' && address !== null ? address.port : undefined
    this.server = server
  }

  async call(action: string, params: Record<string, unknown> = {}): Promise<OneBotResponse> {
    const socket = this.active()
    if (socket === undefined) throw new Error('onebot: not connected')
    return this.channel.call((text) => socket.send(text), action, params)
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.close()
      // The close frame is already queued; dropping the stream as well is what
      // lets the listener below actually finish closing.
      socket.destroy()
    }
    this.sockets.clear()
    this.channel.rejectAll(new Error('onebot: client closed'))
    const server = this.server
    this.server = undefined
    this.bound = undefined
    if (server === undefined) return
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  }

  /** The newest live connection — the implementation that will answer actions. */
  private active(): AcceptedSocket | undefined {
    let found: AcceptedSocket | undefined
    for (const socket of this.sockets) if (socket.readyState === 1) found = socket
    return found
  }

  private upgrade(request: IncomingMessage, socket: Duplex): void {
    const path = (request.url ?? '/').split('?')[0] ?? '/'
    const wanted = this.options.path === '' ? '/' : this.options.path
    if (path !== wanted) {
      refuse(socket, '404 Not Found')
      return
    }
    if (this.options.token !== '' && request.headers.authorization !== `Bearer ${this.options.token}`) {
      refuse(socket, '401 Unauthorized')
      this.options.onStateChange?.('closed', 'reverse handshake refused: bad token')
      return
    }
    const key = request.headers['sec-websocket-key']
    if (typeof key !== 'string' || key === '') {
      refuse(socket, '400 Bad Request')
      return
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    )
    const accepted = new AcceptedSocket(socket)
    accepted.addEventListener('message', (event) => {
      this.channel.receive((event as { data?: unknown }).data)
    })
    accepted.addEventListener('close', () => {
      this.sockets.delete(accepted)
      this.options.onStateChange?.('closed', 'reverse connection closed')
    })
    this.sockets.add(accepted)
    this.options.onStateChange?.('open')
  }
}

/** Answer a handshake we will not upgrade, then drop the connection. */
function refuse(socket: Duplex, status: string): void {
  try {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    // The peer may already be gone; the destroy below is what matters.
  } finally {
    socket.destroy()
  }
}

type Handler = (event: unknown) => void

/** One frame, decoded. */
interface Frame {
  readonly fin: boolean
  readonly opcode: number
  readonly payload: Buffer
  /** Bytes this frame occupied in the stream. */
  readonly size: number
}

/**
 * Decode one frame from the head of `buffer`.
 *
 * @returns undefined when more bytes are needed to see a whole frame.
 * @throws RangeError when the frame claims to be bigger than {@link MAX_FRAME_BYTES}.
 */
function decodeFrame(buffer: Buffer): Frame | undefined {
  if (buffer.length < 2) return undefined
  const first = buffer.readUInt8(0)
  const second = buffer.readUInt8(1)
  const fin = (first & 0x80) !== 0
  const opcode = first & 0x0f
  const masked = (second & 0x80) !== 0
  let length = second & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return undefined
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return undefined
    const wide = buffer.readBigUInt64BE(2)
    if (wide > BigInt(MAX_FRAME_BYTES)) throw new RangeError('onebot: websocket frame too large')
    length = Number(wide)
    offset = 10
  }
  if (length > MAX_FRAME_BYTES) throw new RangeError('onebot: websocket frame too large')
  const maskAt = offset
  if (masked) offset += 4
  if (buffer.length < offset + length) return undefined
  let payload = buffer.subarray(offset, offset + length)
  if (masked) {
    const unmasked = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i++) unmasked.writeUInt8(payload.readUInt8(i) ^ buffer.readUInt8(maskAt + (i & 3)), i)
    payload = unmasked
  }
  return { fin, opcode, payload, size: offset + length }
}

/** Encode one unmasked server frame. */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const header = payload.length < 126 ? Buffer.alloc(2) : payload.length < 0x1_0000 ? Buffer.alloc(4) : Buffer.alloc(10)
  header.writeUInt8(0x80 | opcode, 0)
  if (header.length === 2) header.writeUInt8(payload.length, 1)
  else if (header.length === 4) {
    header.writeUInt8(126, 1)
    header.writeUInt16BE(payload.length, 2)
  } else {
    header.writeUInt8(127, 1)
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

/**
 * One accepted connection, speaking just enough RFC 6455 for OneBot.
 *
 * Only whole text frames are delivered: OneBot implementations send a message
 * per frame, and guessing at fragments would be more code than it is worth.
 */
class AcceptedSocket {
  private readonly handlers = new Map<string, Handler[]>()
  private buffer: Buffer = Buffer.alloc(0)
  private open = true

  constructor(private readonly socket: Duplex) {
    socket.on('data', (chunk: Buffer) => {
      this.feed(chunk)
    })
    socket.on('error', () => {
      this.finish()
    })
    socket.on('close', () => {
      this.finish()
    })
  }

  /** 1 while open, 3 once closed — the WebSocket readyState vocabulary. */
  get readyState(): number {
    return this.open ? 1 : 3
  }

  addEventListener(type: 'message' | 'close', handler: Handler): void {
    const list = this.handlers.get(type) ?? []
    list.push(handler)
    this.handlers.set(type, list)
  }

  send(text: string): void {
    if (!this.open) return
    this.write(OPCODE_TEXT, Buffer.from(text, 'utf8'))
  }

  close(code = 1000): void {
    if (!this.open) return
    const payload = Buffer.alloc(2)
    payload.writeUInt16BE(code, 0)
    this.write(OPCODE_CLOSE, payload)
    this.socket.end()
    this.finish()
  }

  /** Drop the stream without a close handshake, for shutdown. */
  destroy(): void {
    this.finish()
    this.socket.destroy()
  }

  private write(opcode: number, payload: Buffer): void {
    try {
      this.socket.write(encodeFrame(opcode, payload))
    } catch {
      // A write to a dead socket is reported by the close handler instead.
    }
  }

  private feed(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    try {
      for (;;) {
        const frame = decodeFrame(this.buffer)
        if (frame === undefined) return
        this.buffer = this.buffer.subarray(frame.size)
        if (frame.opcode === OPCODE_CLOSE) {
          this.close()
          return
        }
        if (frame.opcode === OPCODE_PING) {
          this.write(OPCODE_PONG, frame.payload)
          continue
        }
        if (frame.opcode !== OPCODE_TEXT) continue
        if (!frame.fin) continue
        this.emit('message', { data: frame.payload.toString('utf8') })
      }
    } catch {
      // A malformed or oversize frame is not recoverable: drop the connection.
      this.close()
    }
  }

  private finish(): void {
    if (!this.open) return
    this.open = false
    this.emit('close', {})
  }

  private emit(type: string, event: unknown): void {
    for (const handler of this.handlers.get(type) ?? []) handler(event)
  }
}
