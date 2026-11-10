import { describe, expect, it } from 'vitest'
import { apply, type Config } from '../src/index.ts'

/** The row's own defaults, so a test only states what it is about. */
const BASE: Config = {
  token: 'ghp_x',
  oauthClientId: '',
  apiBaseUrl: 'https://api.github.com',
  repos: [],
  mention: '',
  pollIntervalMs: 60000,
  reconnectDelayMs: 15000,
  requestTimeoutMs: 15000,
}

/**
 * A cordis context reduced to what this plugin's `apply` touches.
 *
 * `effect` runs its callback on the spot and keeps the disposer, which is the
 * part under test: a registration that is not handed back through it is one the
 * plugin cannot take with it when it unmounts.
 */
function fakeContext() {
  const effects: (() => unknown)[] = []
  const registered: string[] = []
  const unregistered: string[] = []
  const started: string[] = []
  const ctx = {
    effect(callback: () => () => unknown) {
      const off = callback()
      effects.push(off)
      return off
    },
    inject(_deps: string[], callback: (scope: unknown) => void) {
      callback({ get: () => undefined, effect: (fn: () => unknown) => fn() })
    },
    get: () => undefined,
    tools: { register: () => () => {} },
    super110: {
      registerSource(factory: { kind: string }) {
        registered.push(factory.kind)
        return async () => {
          unregistered.push(factory.kind)
        }
      },
      async startSource(kind: string) {
        started.push(kind)
      },
      async stopSource() {},
    },
  }
  return { ctx, effects, registered, unregistered, started }
}

/** Let the async half of `apply` run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('apply', () => {
  it('starts the source through the core once it has a credential', async () => {
    const h = fakeContext()
    apply(h.ctx as never, BASE)
    await settle()
    expect(h.registered).toEqual(['github'])
    expect(h.started).toEqual(['github'])
  })

  it('gives its kind back when it unmounts', async () => {
    const h = fakeContext()
    apply(h.ctx as never, BASE)
    await settle()
    for (const off of h.effects) await off()
    // The registry refuses a second registration of the same kind, so a factory
    // left behind does not merely leak: it makes the reloaded plugin throw on its
    // first line and die, while the dead kind stays listed as if something were
    // serving it. That is exactly the shape of "GitHub disappeared from settings
    // but is still in the kinds list".
    expect(h.unregistered).toEqual(['github'])
  })

  it('starts nothing when there is no credential and no OAuth App to ask', async () => {
    const h = fakeContext()
    apply(h.ctx as never, { ...BASE, token: '' })
    await settle()
    // Registering is still right — that is how the settings page finds the row
    // that needs filling in. Starting is not.
    expect(h.registered).toEqual(['github'])
    expect(h.started).toEqual([])
  })
})
