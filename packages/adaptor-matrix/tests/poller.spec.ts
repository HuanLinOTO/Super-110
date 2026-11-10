import { describe, expect, it } from 'vitest'
import { MatrixApi } from '../src/api.ts'
import { MatrixPoller, type SyncPhase } from '../src/poller.ts'
import { MockMatrix } from '../src/testing/mock-matrix.ts'
import type { MatrixSyncResponse } from '../src/wire.ts'

/** Poll until the condition holds, so a test never depends on a fixed sleep. */
async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function apiWith(mock: MockMatrix, fetch?: typeof globalThis.fetch): MatrixApi {
  return new MatrixApi({
    homeserverUrl: 'http://mock.server',
    accessToken: mock.token,
    requestTimeoutMs: 2000,
    fetch: fetch ?? mock.fetch,
  })
}

interface Seen {
  readonly phase: SyncPhase
  readonly ids: string[]
}

function pollerFor(mock: MockMatrix, seen: Seen[], options: { onError?: (error: unknown) => void; fetch?: typeof globalThis.fetch } = {}) {
  const collect = (response: MatrixSyncResponse, phase: SyncPhase): Promise<void> => {
    const events = response.rooms?.join ?? {}
    const ids: string[] = []
    for (const room of Object.values(events)) {
      for (const event of room.timeline?.events ?? []) ids.push(event.event_id ?? '')
    }
    seen.push({ phase, ids })
    return Promise.resolve()
  }
  return new MatrixPoller({
    api: apiWith(mock, options.fetch),
    pollTimeoutMs: 120,
    reconnectDelayMs: 20,
    onSync: collect,
    onError: options.onError ?? (() => {}),
  })
}

describe('MatrixPoller', () => {
  it('hands over live traffic in the order the homeserver reported it', async () => {
    const mock = new MockMatrix()
    const seen: Seen[] = []
    const poller = pollerFor(mock, seen)
    await poller.start()
    const first = mock.injectMessage({ roomId: '!a:b', sender: '@x:b', body: '一' })
    const second = mock.injectMessage({ roomId: '!a:b', sender: '@x:b', body: '二' })
    await until(() => seen.flatMap((entry) => entry.ids).length === 2)
    const live = seen.filter((entry) => entry.phase === 'live').flatMap((entry) => entry.ids)
    expect(live).toEqual([first.event_id, second.event_id])
    expect(poller.nextBatch).toMatch(/^s/)
    await poller.stop()
  })

  it('does not hand over what was said before it started listening', async () => {
    const mock = new MockMatrix()
    const stale = mock.injectMessage({ roomId: '!a:b', sender: '@x:b', body: '停着的时候说的' })
    const seen: Seen[] = []
    const poller = pollerFor(mock, seen)
    await poller.start()
    const fresh = mock.injectMessage({ roomId: '!a:b', sender: '@x:b', body: '刚说的' })
    await until(() => seen.some((entry) => entry.phase === 'live' && entry.ids.length > 0))
    const live = seen.filter((entry) => entry.phase === 'live').flatMap((entry) => entry.ids)
    expect(live).toEqual([fresh.event_id])
    // The snapshot did carry it — that is what makes "give up the backlog" a
    // decision of this adapter rather than an accident of the fake.
    const initial = seen.filter((entry) => entry.phase === 'initial').flatMap((entry) => entry.ids)
    expect(initial).toContain(stale.event_id)
    await poller.stop()
  })

  it('reports a sync failure and keeps asking instead of giving up', async () => {
    const mock = new MockMatrix()
    const seen: Seen[] = []
    const errors: unknown[] = []
    let syncs = 0
    let failed = false
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/sync')) {
        syncs += 1
        // The backlog probe is the first sync; the loop's first call is the one
        // that fails, so the recovery path is what gets exercised.
        if (syncs === 2 && !failed) {
          failed = true
          throw new Error('network down')
        }
      }
      return mock.fetch(input as never, init)
    }) as typeof globalThis.fetch
    const poller = pollerFor(mock, seen, { onError: (error) => errors.push(error), fetch: flaky })
    await poller.start()
    mock.injectMessage({ roomId: '!a:b', sender: '@x:b', body: '回来了' })
    await until(() => errors.length > 0 && seen.some((entry) => entry.phase === 'live' && entry.ids.length > 0))
    await poller.stop()
  })

  it('ends the loop when told to stop, leaving no request in flight', async () => {
    const mock = new MockMatrix()
    const seen: Seen[] = []
    const poller = pollerFor(mock, seen)
    await poller.start()
    await poller.stop()
    mock.injectMessage({ roomId: '!a:b', sender: '@x:b', body: '停了之后' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(seen.flatMap((entry) => entry.ids)).toHaveLength(0)
  })
})
