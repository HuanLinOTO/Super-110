import { afterEach, expect, it, vi } from 'vitest'
import type { PanelBot } from '../src/contract.ts'
import { createBotSelection } from '../src/client/bot-selection.ts'

const alpha = { id: 'alpha', name: 'Alpha' }
const beta = { id: 'beta', name: 'Beta' }
afterEach(() => vi.useRealTimers())

function fixture(initial?: string) {
  const pending: { signal: AbortSignal; resolve: (bots: readonly PanelBot[]) => void }[] = []
  let urlId = initial
  let locationChanged = () => {}
  const store = createBotSelection({
    load: (signal) => new Promise((resolve) => { pending.push({ signal, resolve }) }),
    readSelection: () => urlId,
    writeSelection: (id) => { urlId = id },
    listenLocation: (listener) => { locationChanged = listener; return () => { locationChanged = () => {} } },
    intervalMs: 5000,
  })
  return { pending, store, url: () => urlId, navigate: (id: string) => { urlId = id; locationChanged() } }
}

it('shares a sequenced poll and URL selection between dashboard and Messages', async () => {
  vi.useFakeTimers()
  const f = fixture(beta.id)
  const dashboard = vi.fn()
  const messages = vi.fn()
  const stopDashboard = f.store.subscribe(dashboard)
  const stopMessages = f.store.subscribe(messages)
  expect(f.store.getSnapshot().loading).toBe(true)
  await vi.advanceTimersByTimeAsync(15000)
  expect(f.pending).toHaveLength(1)
  f.pending[0].resolve([alpha, beta])
  await vi.advanceTimersByTimeAsync(0)
  expect(f.store.getSnapshot()).toMatchObject({ selected: beta.id, loading: false })
  f.store.select(alpha.id)
  expect(f.url()).toBe(alpha.id)
  expect(dashboard).toHaveBeenCalledTimes(2)
  expect(messages).toHaveBeenCalledTimes(2)
  f.navigate(beta.id)
  expect(f.store.getSnapshot().selected).toBe(beta.id)
  await vi.advanceTimersByTimeAsync(5000)
  f.pending[1].resolve([alpha])
  await vi.advanceTimersByTimeAsync(0)
  expect(f.store.getSnapshot()).toMatchObject({ selected: alpha.id, unavailable: beta.name })
  expect(f.url()).toBe(alpha.id)
  stopDashboard()
  stopMessages()
})

it('aborts the previous poll on teardown, drops its stale result, and sequences the replacement', async () => {
  vi.useFakeTimers()
  const f = fixture()
  f.store.subscribe(() => {})()
  expect(f.pending[0].signal.aborted).toBe(true)
  const stop = f.store.subscribe(() => {})
  expect(f.pending).toHaveLength(1)
  f.pending[0].resolve([beta])
  await vi.advanceTimersByTimeAsync(0)
  expect(f.pending).toHaveLength(2)
  expect(f.store.getSnapshot()).toMatchObject({ bots: [], loading: true })
  f.pending[1].resolve([])
  await vi.advanceTimersByTimeAsync(0)
  expect(f.store.getSnapshot()).toMatchObject({ bots: [], loading: false, selected: undefined })
  stop()
})
