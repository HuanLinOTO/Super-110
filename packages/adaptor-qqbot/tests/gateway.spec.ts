import { describe, expect, it } from 'vitest'
import { QqbotGateway } from '../src/gateway.ts'
import { MockQqbot } from '../src/testing/mock-qqbot.ts'
import { Intent, type GatewayReady } from '../src/wire.ts'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function gatewayFor(mock: MockQqbot, overrides: { reconnectDelayMs?: number; intents?: number } = {}) {
  const dispatches: { event: string; data: unknown }[] = []
  const errors: unknown[] = []
  const states: string[] = []
  const ready: GatewayReady[] = []
  const gateway = new QqbotGateway({
    url: 'wss://api.sgroup.qq.com/websocket/',
    tokenProvider: async () => mock.token,
    intents: overrides.intents ?? Intent.GROUP_AND_C2C_EVENT,
    reconnectDelayMs: overrides.reconnectDelayMs ?? 10,
    onDispatch: (event, data) => dispatches.push({ event, data }),
    onReady: (info) => ready.push(info),
    onError: (error) => errors.push(error),
    onState: (state) => states.push(state),
    socketFactory: mock.socketFactory,
  })
  return { gateway, dispatches, errors, states, ready }
}

describe('connecting', () => {
  it('identifies on hello, carrying the QQBot-prefixed token, the intents and a single shard', async () => {
    const mock = new MockQqbot({ autoReady: false })
    const h = gatewayFor(mock, { intents: Intent.GROUP_AND_C2C_EVENT })
    await h.gateway.start()
    expect(mock.identifies).toHaveLength(1)
    expect(mock.identifies[0]?.token).toBe('QQBot ' + mock.token)
    expect(mock.identifies[0]?.intents).toBe(Intent.GROUP_AND_C2C_EVENT)
    expect(mock.identifies[0]?.shard).toEqual([0, 1])
    h.gateway.stop()
  })

  it('keeps the token out of the URL and in the identify frame only', async () => {
    const mock = new MockQqbot({ autoReady: false })
    const h = gatewayFor(mock)
    await h.gateway.start()
    expect(JSON.stringify(mock.sockets[0]?.sent)).toContain('QQBot ' + mock.token)
    expect(h.states).not.toContain('wss://api.sgroup.qq.com/websocket/?token=' + mock.token)
    h.gateway.stop()
  })

  it('reports who the bot is once READY arrives, and remembers the session', async () => {
    const mock = new MockQqbot({ botId: '4242', botName: 'super110' })
    const h = gatewayFor(mock)
    await h.gateway.start()
    expect(h.ready[0]?.user?.id).toBe('4242')
    expect(h.ready[0]?.user?.username).toBe('super110')
    expect(h.gateway.sessionId).toBe('mock-session')
    h.gateway.stop()
  })

  it('hands every dispatch to onDispatch, READY included', async () => {
    const mock = new MockQqbot()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.dispatch('GROUP_AT_MESSAGE_CREATE', { id: 'MSG_1' })
    expect(h.dispatches.map((entry) => entry.event)).toEqual(['READY', 'GROUP_AT_MESSAGE_CREATE'])
    h.gateway.stop()
  })
})

describe('heartbeats', () => {
  it('beats at the interval hello gave, carrying the latest sequence number', async () => {
    const mock = new MockQqbot({ heartbeatIntervalMs: 10 })
    const h = gatewayFor(mock)
    await h.gateway.start()
    // READY was sequence 1 and this message is sequence 2; the heartbeat carries it back.
    mock.dispatch('GROUP_AT_MESSAGE_CREATE', { id: 'MSG_1' })
    await sleep(35)
    expect(mock.heartbeats.length).toBeGreaterThan(0)
    expect(mock.heartbeats[0]).toBe(2)
    h.gateway.stop()
  })

  it('treats an unACKed heartbeat as a half-dead link and redials', async () => {
    const mock = new MockQqbot({ heartbeatIntervalMs: 5, autoAck: false })
    const h = gatewayFor(mock, { reconnectDelayMs: 5 })
    await h.gateway.start()
    await sleep(60)
    expect(mock.sockets.length).toBeGreaterThan(1)
    h.gateway.stop()
  })
})

describe('reconnecting', () => {
  it('redials on op 7 and resumes the session instead of identifying again', async () => {
    const mock = new MockQqbot()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.push({ op: 7 })
    await sleep(40)
    expect(mock.sockets).toHaveLength(2)
    expect(mock.resumes).toHaveLength(1)
    expect(mock.resumes[0]?.session_id).toBe('mock-session')
    expect(mock.identifies).toHaveLength(1)
    h.gateway.stop()
  })

  it('identifies from scratch when there was no session to resume', async () => {
    const mock = new MockQqbot({ autoReady: false })
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.closeSocket(1001)
    await sleep(40)
    expect(mock.sockets).toHaveLength(2)
    expect(mock.identifies).toHaveLength(2)
    expect(mock.resumes).toHaveLength(0)
    h.gateway.stop()
  })

  it('forgets the session on op 9, so the next dial identifies rather than resuming into the same refusal', async () => {
    const mock = new MockQqbot({ autoReady: false })
    const h = gatewayFor(mock)
    await h.gateway.start()
    // A session only exists if READY said so, so make one first.
    mock.push({ op: 0, t: 'READY', s: 1, d: { session_id: 'mock-session', user: { id: '4242', username: 'super110', bot: true } } })
    expect(h.gateway.sessionId).toBe('mock-session')
    mock.push({ op: 9 })
    await sleep(40)
    expect(h.gateway.sessionId).toBeUndefined()
    expect(mock.sockets.length).toBeGreaterThan(1)
    expect(mock.resumes).toHaveLength(0)
    expect(mock.identifies.length).toBeGreaterThan(1)
    h.gateway.stop()
  })

  it('does not redial after a fatal close code, because a wrong token answers the same every time', async () => {
    const mock = new MockQqbot()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.closeSocket(4004)
    await sleep(40)
    expect(mock.sockets).toHaveLength(1)
    expect(h.errors.map((error) => String(error)).join(' ')).toContain('4004')
    h.gateway.stop()
  })

  it('records a frame that is not JSON and keeps using the connection', async () => {
    const mock = new MockQqbot()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.socket?.deliverRaw('not json')
    expect(h.errors).toHaveLength(1)
    mock.dispatch('GROUP_AT_MESSAGE_CREATE', { id: 'MSG_1' })
    expect(h.dispatches.filter((entry) => entry.event === 'GROUP_AT_MESSAGE_CREATE')).toHaveLength(1)
    h.gateway.stop()
  })

  it('asks for a fresh token on every dial, so a link that outlives a token can still reconnect', async () => {
    const mock = new MockQqbot({ autoReady: false })
    let asked = 0
    const gateways = new QqbotGateway({
      url: 'wss://api.sgroup.qq.com/websocket/',
      tokenProvider: async () => {
        asked += 1
        return 'token-' + String(asked)
      },
      intents: Intent.GROUP_AND_C2C_EVENT,
      reconnectDelayMs: 5,
      onDispatch: () => {},
      onError: () => {},
      socketFactory: mock.socketFactory,
    })
    await gateways.start()
    mock.closeSocket(1001)
    await sleep(40)
    expect(asked).toBeGreaterThan(1)
    expect(mock.sockets.length).toBeGreaterThan(1)
    gateways.stop()
  })
})
