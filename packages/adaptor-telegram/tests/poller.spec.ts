import { describe, expect, it } from 'vitest'
import { TelegramApi } from '../src/api.ts'
import { TelegramPoller } from '../src/poller.ts'
import { MockTelegram } from '../src/testing/mock-telegram.ts'
import type { TelegramUpdate } from '../src/wire.ts'

/** Poll until the condition holds, so a test never depends on a fixed sleep. */
async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function apiWith(mock: MockTelegram, fetch?: typeof globalThis.fetch): TelegramApi {
  return new TelegramApi({
    token: 'secret-token',
    baseUrl: 'https://api.telegram.org',
    requestTimeoutMs: 2000,
    fetch: fetch ?? mock.fetch,
  })
}

function pollerFor(api: TelegramApi, events: TelegramUpdate[], options: { onError?: (error: unknown) => void } = {}) {
  return new TelegramPoller({
    api,
    pollTimeoutSec: 1,
    reconnectDelayMs: 20,
    requestTimeoutMs: 1000,
    onUpdate: async (update) => {
      events.push(update)
    },
    onError: options.onError ?? (() => {}),
  })
}

describe('TelegramPoller', () => {
  it('hands over each update in order and advances the offset past it', async () => {
    const mock = new MockTelegram()
    const events: TelegramUpdate[] = []
    const poller = pollerFor(apiWith(mock), events)
    await poller.start()
    const first = mock.injectMessage({ chatId: 1, fromId: 2, text: '一' })
    const second = mock.injectMessage({ chatId: 1, fromId: 2, text: '二' })
    await until(() => events.length === 2)
    expect(events.map((entry) => entry.update_id)).toEqual([first.update_id, second.update_id])
    expect(poller.nextOffset).toBe(second.update_id + 1)
    await poller.stop()
  })

  it('steps over what queued while nothing was listening', async () => {
    const mock = new MockTelegram()
    const stale = mock.injectMessage({ chatId: 1, fromId: 2, text: '停着的时候说的' })
    const events: TelegramUpdate[] = []
    const poller = pollerFor(apiWith(mock), events)
    await poller.start()
    const fresh = mock.injectMessage({ chatId: 1, fromId: 2, text: '刚说的' })
    await until(() => events.length === 1)
    expect(events[0]?.update_id).toBe(fresh.update_id)
    expect(events[0]?.update_id).not.toBe(stale.update_id)
    await poller.stop()
  })

  it('reports a polling failure and keeps asking instead of giving up', async () => {
    const mock = new MockTelegram()
    const events: TelegramUpdate[] = []
    const errors: unknown[] = []
    let failed = false
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!failed && String(input).endsWith('/getUpdates')) {
        failed = true
        throw new Error('network down')
      }
      return mock.fetch(input as never, init)
    }) as typeof globalThis.fetch
    const poller = pollerFor(apiWith(mock, flaky), events, { onError: (error) => errors.push(error) })
    await poller.start()
    mock.injectMessage({ chatId: 1, fromId: 2, text: '回来了' })
    await until(() => events.length === 1)
    expect(errors.length).toBeGreaterThan(0)
    await poller.stop()
  })

  it('ends the loop when told to stop, leaving no request in flight', async () => {
    const mock = new MockTelegram()
    const events: TelegramUpdate[] = []
    const poller = pollerFor(apiWith(mock), events)
    await poller.start()
    await poller.stop()
    mock.injectMessage({ chatId: 1, fromId: 2, text: '停了之后' })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(events).toHaveLength(0)
  })
})
