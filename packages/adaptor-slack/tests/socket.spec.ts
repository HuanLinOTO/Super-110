import { describe, expect, it } from 'vitest'
import { SlackApi } from '../src/api.ts'
import { SlackSocketClient } from '../src/socket.ts'
import { MockSlack } from '../src/testing/mock-slack.ts'

const APP = 'xapp-secret-app-token'

/** Wait for a condition to hold; running out of time is a failure. No fixed sleeps. */
async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function clientFor(mock: MockSlack, hooks: {
  onEvent?: (envelope: { payload?: { event?: unknown } }) => Promise<void>
  order?: string[]
} = {}) {
  const api = new SlackApi({
    token: APP,
    baseUrl: 'https://slack.test/api',
    requestTimeoutMs: 2000,
    fetch: mock.fetch,
  })
  return new SlackSocketClient({
    api,
    reconnectDelayMs: 10,
    onEvent: async (envelope) => {
      hooks.order?.push('ingest:' + String((envelope.payload?.event as { ts?: string } | undefined)?.ts ?? ''))
      await hooks.onEvent?.(envelope)
    },
    onError: () => {},
    onLink: () => {},
    socketFactory: mock.socketFactory,
  })
}

describe('SlackSocketClient', () => {
  it('trades an app token for a wss address and dials it', async () => {
    const mock = new MockSlack()
    const client = clientFor(mock)
    await client.start()
    expect(mock.openedUrls).toEqual(['wss://slack.test/link/?ticket=one-time-ticket'])
    // Trading for the address uses the xapp-, not the xoxb-.
    expect(mock.lastCall('apps.connections.open')?.token).toBe(APP)
    expect(client.isConnected).toBe(true)
    await client.stop()
  })

  it('acknowledges the envelope before handing the event over: Slack waits three seconds', async () => {
    const mock = new MockSlack()
    // One timeline: both the ack and ingest write into the same array, which is what
    // makes their order assertable.
    const order: string[] = []
    const originalPush = mock.acks.push.bind(mock.acks)
    mock.acks.push = (value: string) => {
      order.push('ack')
      return originalPush(value)
    }
    const client = clientFor(mock, { order })
    await client.start()
    mock.pushMessage({ channel: 'C1', channelType: 'channel', userId: 'U1', text: '<@U0BOT> 在吗' })
    await until(() => order.length >= 2)
    expect(order[0]).toBe('ack')
    expect(order[1]?.startsWith('ingest:')).toBe(true)
    await client.stop()
  })

  it('replaces the connection on disconnect: a rolling restart is normal, not a fault', async () => {
    const mock = new MockSlack()
    const client = clientFor(mock)
    await client.start()
    expect(mock.sockets).toHaveLength(1)
    mock.dropConnection()
    await until(() => mock.sockets.length === 2)
    expect(mock.openedUrls).toHaveLength(2)
    // The old address is single-use, so the second connection had to trade again.
    await client.stop()
  })

  it('an unknown frame does not break the connection', async () => {
    const mock = new MockSlack()
    const client = clientFor(mock)
    await client.start()
    mock.pushRaw({ type: 'something_new_from_slack' })
    mock.pushRaw({ type: 'events_api' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.isConnected).toBe(true)
    expect(mock.acks).toHaveLength(0)
    await client.stop()
  })

  it('stop can be called repeatedly, and a stopped client never reconnects', async () => {
    const mock = new MockSlack()
    const client = clientFor(mock)
    await client.start()
    await client.stop()
    await client.stop()
    expect(client.isConnected).toBe(false)
    const opened = mock.openedUrls.length
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(mock.openedUrls).toHaveLength(opened)
  })

  it('says why the address could not be traded, and keeps the token out of it', async () => {
    const mock = new MockSlack({ connectionError: { error: 'invalid_auth' } })
    const client = clientFor(mock)
    const error = await client.start().catch((thrown: unknown) => thrown)
    expect((error as Error).message).toBe('slack apps.connections.open failed: invalid_auth')
    expect((error as Error).message).not.toContain(APP)
    await client.stop()
  })
})
