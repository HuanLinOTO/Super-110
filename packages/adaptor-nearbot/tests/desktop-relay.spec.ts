import { createServer, type Socket } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { DesktopRelay, type RelaySocket } from '../src/desktop-relay.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

/** Stands in for Control's end of the relay WebSocket. */
class ControlSide implements RelaySocket {
  binaryType = 'blob'
  readyState = 0
  readonly sent: { op: number; channel: number; payload: string }[] = []
  private readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>()

  constructor(readonly url: string, readonly headers: Record<string, string>) {}

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  private emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }

  open(): void {
    this.readyState = 1
    this.emit('open')
  }

  deliver(op: number, channel: number, payload = ''): void {
    const frame = Buffer.alloc(5 + Buffer.byteLength(payload))
    frame[0] = op
    frame.writeUInt32BE(channel, 1)
    frame.write(payload, 5)
    this.emit('message', frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.length))
  }

  send(data: Uint8Array): void {
    const frame = Buffer.from(data)
    this.sent.push({ op: frame[0]!, channel: frame.readUInt32BE(1), payload: frame.subarray(5).toString() })
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function vncServer() {
  const clients: Socket[] = []
  const received: string[] = []
  const server = createServer((socket) => {
    clients.push(socket)
    socket.write('RFB 003.008\n')
    socket.on('data', (chunk) => received.push(chunk.toString()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => {
    for (const client of clients) client.destroy()
    server.close(() => resolve())
  }))
  return { port: (server.address() as { port: number }).port, clients, received }
}

it('relays each Control channel to its own VNC connection', async () => {
  const vnc = await vncServer()
  const sockets: ControlSide[] = []
  const warnings: string[] = []
  const relay = new DesktopRelay({
    origin: 'https://nearbot.example', token: 't'.repeat(64), sessionId: 'session-1', vncPort: vnc.port,
    warn: (message) => warnings.push(message),
    open: (url, headers) => {
      const socket = new ControlSide(url, headers)
      sockets.push(socket)
      return socket
    },
  })
  void relay.start()
  cleanup.push(() => relay.stop())
  await until(() => sockets.length === 1)
  const control = sockets[0]!
  expect(control.url).toBe('wss://nearbot.example/api/bridge/desktop')
  expect(control.headers).toEqual({ Authorization: 'Bearer ' + 't'.repeat(64), 'X-NearBot-Session': 'session-1' })
  expect(control.binaryType).toBe('arraybuffer')
  control.open()

  control.deliver(1, 7)
  control.deliver(1, 8)
  await until(() => control.sent.filter(({ op }) => op === 2).length === 2)
  expect(control.sent.map(({ channel }) => channel).sort()).toEqual([7, 8])
  expect(control.sent.every(({ payload }) => payload === 'RFB 003.008\n')).toBe(true)

  control.deliver(2, 7, 'RFB 003.008\n')
  await until(() => vnc.received.length === 1)
  expect(vnc.received).toEqual(['RFB 003.008\n'])

  control.deliver(3, 7)
  await until(() => vnc.clients.filter((client) => client.destroyed || client.readableEnded).length === 1)
  expect(control.sent.some(({ op, channel }) => op === 3 && channel === 7)).toBe(false)

  vnc.clients.find((client) => !client.readableEnded && !client.destroyed)!.destroy()
  await until(() => control.sent.some(({ op, channel }) => op === 3 && channel === 8))
  expect(warnings).toEqual([])
})

it('reconnects after the upstream drops and closes its VNC connections', async () => {
  const vnc = await vncServer()
  const sockets: ControlSide[] = []
  const relay = new DesktopRelay({
    origin: 'http://127.0.0.1:8080', token: 't'.repeat(64), sessionId: 'session-1', vncPort: vnc.port,
    warn: () => {},
    open: (url, headers) => {
      const socket = new ControlSide(url, headers)
      sockets.push(socket)
      return socket
    },
  })
  void relay.start()
  cleanup.push(() => relay.stop())
  await until(() => sockets.length === 1)
  const first = sockets[0]!
  expect(first.url).toBe('ws://127.0.0.1:8080/api/bridge/desktop')
  first.open()
  first.deliver(1, 1)
  await until(() => first.sent.length === 1)
  first.close()
  await until(() => vnc.clients[0]!.readableEnded || vnc.clients[0]!.destroyed)
  await until(() => sockets.length === 2)

  await relay.stop()
  expect(sockets[1]!.readyState).toBe(3)
})
