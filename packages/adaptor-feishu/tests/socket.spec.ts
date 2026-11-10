import { describe, expect, it } from 'vitest'
import type { InboundEvent, SourceHost, ThreadRef } from '@super110/core'
import { FeishuSource } from '../src/source.ts'
import type {
  LongConnection,
  LongConnectionFactory,
  LongConnectionParams,
  LongConnectionState,
} from '../src/socket.ts'
import type { FeishuEventPayload, FeishuMessageEvent } from '../src/wire.ts'
import { FakeListener, MockFeishu } from '../src/testing/mock-feishu.ts'

const GROUP: ThreadRef = { source: 'feishu', instance: 'default', channel: 'group', channelId: 'oc_group_0001' }

/** Let the inbound path's follow-up work run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/**
 * A connection a test drives by hand.
 *
 * Nothing here opens a socket or loads the vendor SDK: the point of the factory
 * seam is that the source cannot tell this apart from the real thing.
 */
class FakeConnection implements LongConnection {
  started = false
  stopped = false
  /** When set, `start` refuses with it — a handshake that never completes. */
  startError: Error | undefined
  private params: LongConnectionParams | undefined

  attach(params: LongConnectionParams): void {
    this.params = params
  }

  async start(): Promise<void> {
    this.started = true
    if (this.startError !== undefined) throw this.startError
  }

  async stop(): Promise<void> {
    this.stopped = true
  }

  /** Deliver one event the way the SDK's dispatcher would. */
  async emit(event: FeishuMessageEvent): Promise<void> {
    await this.params?.onEvent(event)
  }

  /** Move the link the way the SDK's own callbacks would. */
  state(state: LongConnectionState, detail?: string): void {
    this.params?.onState(state, detail)
  }
}

function websocketSourceFor(mock: MockFeishu, connection: FakeConnection) {
  const events: InboundEvent[] = []
  const logs: string[] = []
  const host: SourceHost = {
    ingest: async (event) => {
      events.push(event)
    },
    log: (level, message) => {
      logs.push(level + ': ' + message)
    },
  }
  const factory: LongConnectionFactory = {
    create: (params) => {
      connection.attach(params)
      return connection
    },
  }
  const source = new FeishuSource(
    {
      instance: 'default',
      mode: 'websocket',
      appId: 'cli_test',
      appSecret: 'secret',
      apiBaseUrl: 'https://open.feishu.cn',
      listenHost: '127.0.0.1',
      listenPort: 0,
      callbackPath: '/feishu/events',
      requestTimeoutMs: 2000,
      minSendIntervalMs: 0,
      fetch: mock.fetch,
      connectionFactory: factory,
    },
    host,
  )
  return { source, events, logs }
}

/** The event body alone, the way the SDK dispatches it. */
function bodyOf(payload: FeishuEventPayload): FeishuMessageEvent {
  const event = payload.event
  if (event === undefined) throw new Error('the fixture produced no event body')
  return event
}

describe('the long connection', () => {
  it('turns a dispatched event into an inbound event', async () => {
    const mock = new MockFeishu()
    const connection = new FakeConnection()
    const { source, events } = websocketSourceFor(mock, connection)
    await source.start()
    expect(connection.started).toBe(true)
    connection.state('up')
    const body = bodyOf(mock.buildMessage({
      chatType: 'group',
      chatId: GROUP.channelId,
      text: '@_user_1 这个页面白屏了',
      mentions: [{ key: '@_user_1', id: { open_id: mock.selfOpenId }, name: '十一灵' }],
    }))
    await connection.emit(body)
    await flush()
    expect(events).toHaveLength(1)
    expect(events[0]?.thread).toEqual(GROUP)
    expect(events[0]?.text).toBe('@十一灵 这个页面白屏了')
    expect(events[0]?.addressed).toBe(true)
    expect(events[0]?.origin).toBe('person')
    await source.stop()
  })

  it('produces the same event as the callback transport does, from the same message', async () => {
    // The whole reason both transports share one inbound path: one message must
    // not depend on which end received it.
    const mock = new MockFeishu()
    const payload = mock.buildMessage({ chatType: 'group', chatId: 'oc_shared', text: '在吗' })

    const connection = new FakeConnection()
    const overSocket = websocketSourceFor(mock, connection)
    await overSocket.source.start()
    connection.state('up')
    await connection.emit(bodyOf(payload))
    await flush()

    const listener = new FakeListener()
    const overHttp: InboundEvent[] = []
    const httpSource = new FeishuSource(
      {
        instance: 'default',
        mode: 'callback',
        appId: 'cli_test',
        appSecret: 'secret',
        apiBaseUrl: 'https://open.feishu.cn',
        listenHost: '127.0.0.1',
        listenPort: 0,
        callbackPath: '/feishu/events',
        requestTimeoutMs: 2000,
        minSendIntervalMs: 0,
        fetch: mock.fetch,
        listener,
      },
      { ingest: async (event) => { overHttp.push(event) }, log: () => {} },
    )
    await httpSource.start()
    await listener.deliverJson(payload)
    await flush()

    expect(overSocket.events[0]).toEqual(overHttp[0])
    await overSocket.source.stop()
    await httpSource.stop()
  })

  it('reports the link the connection reports', async () => {
    const mock = new MockFeishu()
    const connection = new FakeConnection()
    const { source } = websocketSourceFor(mock, connection)
    expect(source.status().link).toBe('down')
    await source.start()
    connection.state('connecting')
    expect(source.status().link).toBe('connecting')
    connection.state('up')
    expect(source.status().link).toBe('up')
    connection.state('down', 'the platform closed the socket')
    expect(source.status().link).toBe('down')
    expect(source.status().detail).toBe('the platform closed the socket')
    await source.stop()
  })

  it('names the bot it is connected as, once the platform has said who it is', async () => {
    const mock = new MockFeishu({ botOpenId: 'ou_4242', botName: '十一灵机器人' })
    const connection = new FakeConnection()
    const { source } = websocketSourceFor(mock, connection)
    await source.start()
    expect(source.status().self).toEqual({ id: 'ou_4242', name: '十一灵机器人' })
    await source.stop()
  })

  it('carries no endpoint, because the platform negotiates the address', async () => {
    const mock = new MockFeishu()
    const connection = new FakeConnection()
    const { source } = websocketSourceFor(mock, connection)
    await source.start()
    expect(source.status().endpoint).toBeUndefined()
    await source.stop()
  })

  it('stops delivering once it is stopped', async () => {
    const mock = new MockFeishu()
    const connection = new FakeConnection()
    const { source, events } = websocketSourceFor(mock, connection)
    await source.start()
    connection.state('up')
    const body = bodyOf(mock.buildMessage({ chatType: 'group', chatId: GROUP.channelId, text: '在吗' }))
    await connection.emit(body)
    await flush()
    expect(events).toHaveLength(1)
    await source.stop()
    expect(connection.stopped).toBe(true)
    expect(source.status().link).toBe('down')
    // A frame that arrives after the stop must not reach the core: the source
    // said it was done, and a late delivery would be a message from a bot the
    // operator believes is off.
    await connection.emit(bodyOf(mock.buildMessage({ chatType: 'group', chatId: GROUP.channelId, text: '还在吗' })))
    await flush()
    expect(events).toHaveLength(1)
  })

  it('keeps the source alive when the connection refuses to start', async () => {
    const mock = new MockFeishu()
    const connection = new FakeConnection()
    connection.startError = new Error('handshake refused: invalid app secret')
    const { source, logs } = websocketSourceFor(mock, connection)
    // Not a rejection: a refused handshake and a flapping network look identical
    // here, and the SDK keeps retrying. Rejecting would tell the core there is
    // nothing left to restart.
    await expect(source.start()).resolves.toBeUndefined()
    expect(source.status().link).toBe('down')
    expect(source.status().detail).toContain('invalid app secret')
    expect(logs.join('\n')).toContain('could not be started')
    await source.stop()
  })

  it('leaves an event it cannot answer out of the core, without failing the link', async () => {
    const mock = new MockFeishu()
    const connection = new FakeConnection()
    const { source, events } = websocketSourceFor(mock, connection)
    await source.start()
    connection.state('up')
    await connection.emit(bodyOf(mock.buildMessage({ messageType: 'system', content: {} })))
    await flush()
    expect(events).toHaveLength(0)
    expect(source.status().link).toBe('up')
    await source.stop()
  })
})
