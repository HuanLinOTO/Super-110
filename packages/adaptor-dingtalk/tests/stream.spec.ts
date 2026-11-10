import { describe, expect, it } from 'vitest'
import { DingtalkApi } from '../src/api.ts'
import { DingtalkStream } from '../src/stream.ts'
import { MockDingtalk } from '../src/testing/mock-dingtalk.ts'
import type { DingtalkFrame } from '../src/wire.ts'

/** Let the fake socket's open timer and any reconnect timer fire. */
const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Recorder {
  readonly frames: DingtalkFrame[]
  readonly errors: unknown[]
  readonly links: boolean[]
  /** What happened, in order: "ack" or "frame". */
  readonly order: string[]
}

function streamFor(mock: MockDingtalk): { stream: DingtalkStream; seen: Recorder } {
  const seen: Recorder = { frames: [], errors: [], links: [], order: [] }
  const api = new DingtalkApi({
    clientId: 'client-id',
    clientSecret: 'client-secret-value',
    robotCode: 'ding-robot',
    baseUrl: 'https://api.dingtalk.com',
    requestTimeoutMs: 2000,
    fetch: mock.fetch,
  })
  const stream = new DingtalkStream({
    api,
    // Short enough that a reconnect test does not need to sleep for a second.
    reconnectDelayMs: 5,
    socketFactory: mock.socketFactory,
    onFrame: async (frame) => {
      seen.frames.push(frame)
      seen.order.push('frame')
    },
    onError: (error) => {
      seen.errors.push(error)
    },
    onLink: (up) => {
      seen.links.push(up)
    },
  })
  return { stream, seen }
}

describe('acking frames', () => {
  it('answers a callback with the message id it arrived with, before handing it over', async () => {
    const mock = new MockDingtalk()
    const { stream, seen } = streamFor(mock)
    // Recorded from the socket side, so the ordering is what the platform saw.
    const socketSeen: string[] = []
    await stream.start()
    await tick()
    const socket = mock.socket
    if (socket !== undefined) {
      const send = socket.send.bind(socket)
      socket.send = (data: string) => {
        socketSeen.push('ack')
        send(data)
      }
    }
    const frame = mock.pushBotMessage({ msgId: 'msg-1' })
    await tick(5)
    expect(socket?.acks).toHaveLength(1)
    expect(socket?.acks[0]).toEqual({
      code: 200,
      message: 'OK',
      headers: { messageId: frame.headers?.messageId, contentType: 'application/json' },
      data: '{"response":null}',
    })
    expect(seen.frames).toHaveLength(1)
    // The ack leaves first: an ingest that takes a second must not hold it back.
    expect(socketSeen).toEqual(['ack'])
    expect(seen.order).toEqual(['frame'])
    await stream.stop()
  })

  it('echoes the opaque value of a ping, which is the whole health check', async () => {
    const mock = new MockDingtalk()
    const { stream, seen } = streamFor(mock)
    await stream.start()
    await tick()
    mock.pushPing('opaque-123')
    await tick(5)
    const ack = mock.socket?.acks.at(-1)
    expect(JSON.parse(String(ack?.data))).toEqual({ opaque: 'opaque-123' })
    // A ping is not a message: nothing about it reaches the core.
    expect(seen.frames).toHaveLength(0)
    await stream.stop()
  })

  it('hangs up on a disconnect notice instead of waiting out the platform\'s ten seconds', async () => {
    const mock = new MockDingtalk()
    const { stream } = streamFor(mock)
    await stream.start()
    await tick()
    const socket = mock.socket
    mock.pushDisconnect()
    await tick(5)
    expect(socket?.closed).toBe(true)
    // A disconnect is the platform talking, not a message: it is not acked.
    expect(socket?.acks).toHaveLength(0)
    await stream.stop()
  })

  it('ignores a frame with no message id, because there is nothing to ack against', async () => {
    const mock = new MockDingtalk()
    const { stream, seen } = streamFor(mock)
    await stream.start()
    await tick()
    mock.pushRaw({ type: 'CALLBACK', headers: { topic: '/v1.0/im/bot/messages/get' }, data: '{}' })
    await tick(5)
    expect(mock.socket?.acks).toHaveLength(0)
    expect(seen.frames).toHaveLength(0)
    await stream.stop()
  })

  it('reports a frame that is not JSON instead of throwing out of the socket handler', async () => {
    const mock = new MockDingtalk()
    const { stream, seen } = streamFor(mock)
    await stream.start()
    await tick()
    mock.socket?.receiveRaw('not json at all')
    await tick(5)
    expect(seen.errors).toHaveLength(1)
    await stream.stop()
  })
})

describe('reconnecting', () => {
  it('dials again with a fresh ticket after the socket drops', async () => {
    const mock = new MockDingtalk()
    const { stream } = streamFor(mock)
    await stream.start()
    await tick()
    // The ticket works once, so every dial has to fetch a new one.
    expect(mock.allCalls('/v1.0/gateway/connections/open')).toHaveLength(1)
    mock.socket?.drop()
    await tick(30)
    expect(mock.allCalls('/v1.0/gateway/connections/open')).toHaveLength(2)
    expect(mock.sockets).toHaveLength(2)
    expect(mock.dialedUrls[0]).toContain('ticket=mock-ticket')
    await stream.stop()
  })

  it('keeps the single-use ticket out of the error when the socket cannot be built', async () => {
    const mock = new MockDingtalk()
    const seen: Recorder = { frames: [], errors: [], links: [], order: [] }
    const api = new DingtalkApi({
      clientId: 'client-id',
      clientSecret: 'client-secret-value',
      robotCode: 'ding-robot',
      baseUrl: 'https://api.dingtalk.com',
      requestTimeoutMs: 2000,
      fetch: mock.fetch,
    })
    const stream = new DingtalkStream({
      api,
      reconnectDelayMs: 1000,
      socketFactory: () => {
        // The URL carries the ticket; a runtime with no WebSocket must not echo it.
        throw new Error('no WebSocket here')
      },
      onFrame: async (frame) => {
        seen.frames.push(frame)
      },
      onError: (error) => {
        seen.errors.push(error)
      },
      onLink: (up) => {
        seen.links.push(up)
      },
    })
    await stream.start()
    expect(seen.errors).toHaveLength(1)
    expect(String((seen.errors[0] as Error).message)).not.toContain('mock-ticket')
    await stream.stop()
  })

  it('stays down once stopped, even if the socket closes afterwards', async () => {
    const mock = new MockDingtalk()
    const { stream } = streamFor(mock)
    await stream.start()
    await tick()
    const socket = mock.socket
    await stream.stop()
    expect(socket?.closed).toBe(true)
    socket?.drop()
    await tick(30)
    expect(mock.sockets).toHaveLength(1)
  })
})
