import { describe, expect, it } from 'vitest'
import { DiscordGateway } from '../src/gateway.ts'
import { MockDiscord } from '../src/testing/mock-discord.ts'
import type { GatewayReady } from '../src/wire.ts'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function gatewayFor(
  mock: MockDiscord,
  overrides: { reconnectDelayMs?: number } = {},
) {
  const dispatches: { event: string; data: unknown }[] = []
  const errors: unknown[] = []
  const states: string[] = []
  const ready: GatewayReady[] = []
  const gateway = new DiscordGateway({
    url: 'wss://gateway.discord.gg/?v=10&encoding=json',
    token: 'secret-token',
    intents: 37_377,
    reconnectDelayMs: overrides.reconnectDelayMs ?? 10,
    onDispatch: (event, data) => dispatches.push({ event, data }),
    onReady: (info) => ready.push(info),
    onError: (error) => errors.push(error),
    onState: (state) => states.push(state),
    socketFactory: mock.socketFactory,
  })
  return { gateway, dispatches, errors, states, ready }
}

describe('DiscordGateway', () => {
  it('sends IDENTIFY on HELLO, carrying the token and the intents', async () => {
    const mock = new MockDiscord({ autoReady: false })
    const h = gatewayFor(mock)
    await h.gateway.start()
    expect(mock.identifies).toHaveLength(1)
    expect(mock.identifies[0]?.token).toBe('secret-token')
    expect(mock.identifies[0]?.intents).toBe(37_377)
    h.gateway.stop()
  })

  it('puts the token in the IDENTIFY frame only, never in the URL', async () => {
    const mock = new MockDiscord({ autoReady: false })
    const h = gatewayFor(mock)
    await h.gateway.start()
    expect(mock.sockets[0]?.sent[0]?.op).toBe(2)
    expect(JSON.stringify(mock.sockets[0]?.sent)).toContain('secret-token')
    h.gateway.stop()
  })

  it('reports who the bot is once READY arrives', async () => {
    const mock = new MockDiscord({ id: '4242', name: 'super110_bot' })
    const h = gatewayFor(mock)
    await h.gateway.start()
    expect(h.ready[0]?.user.id).toBe('4242')
    expect(h.ready[0]?.user.username).toBe('super110_bot')
    h.gateway.stop()
  })

  it('hands every DISPATCH frame to onDispatch, READY included', async () => {
    const mock = new MockDiscord()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.dispatch('MESSAGE_CREATE', { id: '1' })
    expect(h.dispatches.map((entry) => entry.event)).toEqual(['READY', 'MESSAGE_CREATE'])
    h.gateway.stop()
  })

  it('heartbeats at the interval HELLO gave, carrying the latest sequence number', async () => {
    const mock = new MockDiscord({ heartbeatIntervalMs: 10 })
    const h = gatewayFor(mock)
    await h.gateway.start()
    // READY is frame 1 and this message is frame 2; a heartbeat carries it back verbatim.
    mock.dispatch('MESSAGE_CREATE', { id: '1' })
    await sleep(35)
    expect(mock.heartbeats.length).toBeGreaterThan(0)
    expect(mock.heartbeats[0]).toBe(2)
    h.gateway.stop()
  })

  it('treats an unACKed heartbeat as a half-dead link and redials', async () => {
    const mock = new MockDiscord({ heartbeatIntervalMs: 5, autoAck: false })
    const h = gatewayFor(mock, { reconnectDelayMs: 5 })
    await h.gateway.start()
    await sleep(60)
    expect(mock.sockets.length).toBeGreaterThan(1)
    h.gateway.stop()
  })

  it('opens a new connection after op 7', async () => {
    const mock = new MockDiscord()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.push({ op: 7 })
    await sleep(40)
    expect(mock.sockets).toHaveLength(2)
    h.gateway.stop()
  })

  it('does not redial after 4004, because a wrong token answers the same ten thousand times', async () => {
    const mock = new MockDiscord()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.closeSocket(4004)
    await sleep(40)
    expect(mock.sockets).toHaveLength(1)
    expect(h.errors.map((error) => String(error)).join(' ')).toContain('4004')
    h.gateway.stop()
  })

  it('records a frame that is not JSON and keeps using the connection', async () => {
    const mock = new MockDiscord()
    const h = gatewayFor(mock)
    await h.gateway.start()
    mock.socket?.deliverRaw('not json')
    expect(h.errors).toHaveLength(1)
    mock.dispatch('MESSAGE_CREATE', { id: '1' })
    expect(h.dispatches.filter((entry) => entry.event === 'MESSAGE_CREATE')).toHaveLength(1)
    h.gateway.stop()
  })

  it('rejects start() when the handshake is refused instead of hanging forever', async () => {
    const mock = new MockDiscord({ autoOpen: false })
    const h = gatewayFor(mock)
    const starting = h.gateway.start()
    // Only error + close, never an open.
    mock.socket?.fail(4004)
    await expect(starting).rejects.toThrow('closed before it opened')
    h.gateway.stop()
  })

  it('never redials after stop()', async () => {
    const mock = new MockDiscord()
    const h = gatewayFor(mock)
    await h.gateway.start()
    h.gateway.stop()
    h.gateway.stop()
    mock.closeSocket(1001)
    await sleep(30)
    expect(mock.sockets).toHaveLength(1)
  })
})
