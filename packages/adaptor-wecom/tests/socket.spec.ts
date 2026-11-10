import { describe, expect, it } from 'vitest'
import { WecomConnection, type WecomConnectionOptions } from '../src/socket.ts'
import type { WecomMsgCallbackBody } from '../src/wire.ts'
import { MockWecom, MockSocket } from '../src/testing/mock-wecom.ts'

/** Poll until the condition holds, so a test never depends on a fixed sleep. */
async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function connectionFor(mock: MockWecom, overrides: Partial<WecomConnectionOptions> = {}) {
  const messages: WecomMsgCallbackBody[] = []
  const errors: unknown[] = []
  const links: boolean[] = []
  const connection = new WecomConnection({
    endpoint: 'wss://openws.example/connect',
    botId: mock.selfBotId,
    botSecret: 'bot-secret',
    reconnectDelayMs: 20,
    // Long by default so the heartbeat never interferes with a test that is not
    // about the heartbeat; the tests that are pass their own.
    pingIntervalMs: 60_000,
    ackTimeoutMs: 200,
    socketFactory: mock.socketFactory,
    onMessage: async (body) => {
      messages.push(body)
    },
    onError: (error) => {
      errors.push(error)
    },
    onLink: (up) => {
      links.push(up)
    },
    ...overrides,
  })
  return { connection, messages, errors, links }
}

describe('subscribing', () => {
  it('proves the credentials before it claims the link is up', async () => {
    const mock = new MockWecom()
    const { connection, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.length > 0)
    expect(links).toEqual([true])
    // The subscribe frame came first: nothing else may precede it.
    expect(mock.socket?.sent[0]?.cmd).toBe('aibot_subscribe')
    await connection.stop()
  })

  it('carries the bot credentials in the frame body and never in the address', async () => {
    const mock = new MockWecom()
    const { connection, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.length > 0)
    const subscribe = mock.socket?.lastFrame('aibot_subscribe')
    expect(subscribe?.body).toEqual({ bot_id: 'bot-1', secret: 'bot-secret' })
    expect(subscribe?.headers?.req_id).toContain('aibot_subscribe')
    expect(mock.dialed[0]).not.toContain('bot-secret')
    await connection.stop()
  })

  it('reports a refused credential and dials again instead of pretending to be up', async () => {
    const mock = new MockWecom({ subscribeError: { code: 40001, message: 'invalid bot id' } })
    const { connection, links, errors } = connectionFor(mock)
    await connection.start()
    await until(() => mock.dialed.length >= 2)
    expect(links).not.toContain(true)
    expect(errors.length).toBeGreaterThan(0)
    // The first socket was closed before the second was dialed: a refused link is
    // not left open pretending it might recover.
    expect((mock.sockets[0] as MockSocket | undefined)?.closed).toBe(true)
    await connection.stop()
  })

  it('never puts the bot secret into an error, because that error ends up in a log', async () => {
    // A platform that echoes back what it did not like is common enough to guard.
    const mock = new MockWecom({ subscribeError: { code: 40001, message: 'rejected secret bot-secret' } })
    const { connection, errors } = connectionFor(mock)
    await connection.start()
    await until(() => errors.length > 0)
    const text = errors.map((error) => (error instanceof Error ? error.message : String(error))).join('\n')
    expect(text).toContain('40001')
    expect(text).not.toContain('bot-secret')
    await connection.stop()
  })
})

describe('sending', () => {
  it('refuses to speak while the link is down', async () => {
    const mock = new MockWecom()
    const { connection } = connectionFor(mock)
    await expect(connection.send('aibot_send_msg', {})).rejects.toThrow('not open')
  })

  it('waits for the platform to accept the frame', async () => {
    const mock = new MockWecom()
    const { connection, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.length > 0)
    await connection.send('aibot_send_msg', { chatid: 'c', chat_type: 2, msgtype: 'markdown', markdown: { content: 'x' } })
    const sent = mock.socket?.lastFrame('aibot_send_msg')
    expect(sent?.body).toMatchObject({ chatid: 'c', chat_type: 2 })
    await connection.stop()
  })

  it('reports a refused send instead of pretending it worked', async () => {
    const mock = new MockWecom({ sendError: { code: 93000, message: 'bot is not in this chat' } })
    const { connection, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.length > 0)
    await expect(connection.send('aibot_send_msg', { chatid: 'c' })).rejects.toThrow('bot is not in this chat')
    await connection.stop()
  })

  it('reports a send the platform never answers, because silence is not delivery', async () => {
    const mock = new MockWecom({ silentSend: true })
    const { connection, links } = connectionFor(mock, { ackTimeoutMs: 30 })
    await connection.start()
    await until(() => links.length > 0)
    // The ack is this transport's only delivery signal, so an unanswered frame is
    // a failure: calling it delivered would make a real loss invisible.
    await expect(connection.send('aibot_send_msg', { chatid: 'c' })).rejects.toThrow('no answer')
    await connection.stop()
  })
})

describe('the heartbeat', () => {
  it('pings on its own schedule', async () => {
    const mock = new MockWecom()
    const { connection, links } = connectionFor(mock, { pingIntervalMs: 10 })
    await connection.start()
    await until(() => links.length > 0)
    await until(() => (mock.socket?.framesOf('ping').length ?? 0) > 0)
    await connection.stop()
  })

  it('treats two unanswered heartbeats as a dead link and dials again', async () => {
    const mock = new MockWecom({ silentPing: true })
    const { connection, links, errors } = connectionFor(mock, { pingIntervalMs: 10, ackTimeoutMs: 20 })
    await connection.start()
    await until(() => links.includes(true))
    await until(() => mock.dialed.length >= 2)
    expect(errors.some((error) => error instanceof Error && error.message.includes('heartbeat'))).toBe(true)
    await connection.stop()
  })

  it('answers a platform ping with a pong instead of ignoring it', async () => {
    const mock = new MockWecom()
    const { connection, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.length > 0)
    mock.pushRaw({ cmd: 'ping', headers: { req_id: 'probe-1' } })
    await until(() => (mock.socket?.framesOf('pong').length ?? 0) > 0)
    expect(mock.socket?.lastFrame('pong')?.headers?.req_id).toBe('probe-1')
    await connection.stop()
  })
})

describe('reconnecting', () => {
  it('dials again after the socket drops', async () => {
    const mock = new MockWecom()
    const { connection, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.includes(true))
    mock.socket?.drop()
    await until(() => mock.dialed.length >= 2)
    await until(() => links.filter((up) => up).length >= 2)
    await connection.stop()
  })

  it('takes the platform disconnect event as the reconnect request it is', async () => {
    const mock = new MockWecom()
    const { connection, links, errors } = connectionFor(mock)
    await connection.start()
    await until(() => links.includes(true))
    mock.pushEvent('disconnected_event')
    await until(() => mock.dialed.length >= 2)
    expect(errors.some((error) => error instanceof Error && error.message.includes('second connection'))).toBe(true)
    await connection.stop()
  })

  it('stops dialing once it is told to stop', async () => {
    const mock = new MockWecom()
    const { connection, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.includes(true))
    await connection.stop()
    const dialedAtStop = mock.dialed.length
    mock.socket?.drop()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(mock.dialed).toHaveLength(dialedAtStop)
    expect(links[links.length - 1]).toBe(false)
  })
})

describe('messages', () => {
  it('hands each person message to the callback in the order it arrived', async () => {
    const mock = new MockWecom()
    const { connection, messages, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.length > 0)
    mock.pushMessage({ msgid: 'msg-1', text: { content: '一' } })
    mock.pushMessage({ msgid: 'msg-2', text: { content: '二' } })
    await until(() => messages.length === 2)
    expect(messages.map((body) => body.msgid)).toEqual(['msg-1', 'msg-2'])
    await connection.stop()
  })

  it('keeps reading after a frame that is not JSON', async () => {
    const mock = new MockWecom()
    const { connection, messages, errors, links } = connectionFor(mock)
    await connection.start()
    await until(() => links.length > 0)
    mock.socket?.receiveRaw('<html>')
    await until(() => errors.length > 0)
    // The read loop survived: the next real frame still arrives.
    mock.pushMessage({ msgid: 'msg-after' })
    await until(() => messages.length === 1)
    expect(messages[0]?.msgid).toBe('msg-after')
    await connection.stop()
  })
})
