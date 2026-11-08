import { describe, expect, it, vi } from 'vitest'
import type { DeliverReceipt, OutboundMessage, Source, SourceFactory, SourceHost } from '../src/source/contract.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import { SourceRegistry } from '../src/source/registry.ts'

const host: SourceHost = {
  ingest: async () => {},
  log: () => {},
}
void ({} as OutboundMessage)

interface Fake extends Source {
  started: number
  stopped: number
  failStart: boolean
}

function fakeSource(kind: string, instance: string, options: { failStart?: boolean } = {}): Fake {
  const source: Fake = {
    kind,
    instance,
    started: 0,
    stopped: 0,
    failStart: options.failStart === true,
    async start() {
      if (source.failStart) throw new Error('start exploded')
      source.started += 1
    },
    async stop() {
      source.stopped += 1
    },
    async deliver(thread: ThreadRef): Promise<DeliverReceipt> {
      return { thread }
    },
  }
  return source
}

function factoryOf(created: Fake[]): SourceFactory {
  return {
    kind: 'fake',
    create(instance) {
      const source = fakeSource('fake', instance)
      created.push(source)
      return source
    },
  }
}

async function activate(registry: SourceRegistry, kind: string, instance: string): Promise<void> {
  const source = await registry.create(kind, instance, {}, host)
  await registry.activate(source)
}

describe('SourceRegistry', () => {
  it('lists a registered kind with no instances before anything starts', () => {
    const registry = new SourceRegistry()
    registry.register(factoryOf([]))
    expect(registry.list()).toEqual([{ kind: 'fake', instances: [] }])
  })

  it('refuses two packages claiming the same kind, because attribution would be ambiguous', () => {
    const registry = new SourceRegistry()
    registry.register(factoryOf([]))
    expect(() => registry.register(factoryOf([]))).toThrow(/already registered/)
  })

  it('refuses to start an unregistered kind', async () => {
    const registry = new SourceRegistry()
    await expect(activate(registry, 'nope', 'default')).rejects.toThrow(/is not registered/)
  })

  it('starts an instance and lists it', async () => {
    const registry = new SourceRegistry()
    const created: Fake[] = []
    registry.register(factoryOf(created))
    await activate(registry, 'fake', 'default')
    expect(created[0]?.started).toBe(1)
    expect(registry.list()).toEqual([{ kind: 'fake', instances: ['default'] }])
  })

  it('refuses to start the same instance twice', async () => {
    const registry = new SourceRegistry()
    registry.register(factoryOf([]))
    await activate(registry, 'fake', 'default')
    await expect(activate(registry, 'fake', 'default')).rejects.toThrow(/already running/)
  })

  it('leaves nothing behind when start rejects, and stops what it half-started', async () => {
    const registry = new SourceRegistry()
    const created: Fake[] = []
    const registryWithFailure: SourceRegistry = registry
    registryWithFailure.register({
      kind: 'fake',
      create(instance) {
        const source = fakeSource('fake', instance, { failStart: true })
        created.push(source)
        return source
      },
    })
    await expect(activate(registry, 'fake', 'default')).rejects.toThrow(/start exploded/)
    expect(created[0]?.stopped).toBe(1)
    expect(registry.list()).toEqual([{ kind: 'fake', instances: [] }])
  })

  it('stops one instance without forgetting its kind', async () => {
    const registry = new SourceRegistry()
    const created: Fake[] = []
    registry.register(factoryOf(created))
    await activate(registry, 'fake', 'a')
    await activate(registry, 'fake', 'b')
    await registry.stop('fake', 'a')
    expect(created[0]?.stopped).toBe(1)
    expect(registry.list()).toEqual([{ kind: 'fake', instances: ['b'] }])
    // Stopping an unknown instance is a no-op, not an error: unload order is not ours to control.
    await expect(registry.stop('fake', 'gone')).resolves.toBeUndefined()
  })

  it('stops every instance and forgets the kind when its owning package unloads', async () => {
    const registry = new SourceRegistry()
    const created: Fake[] = []
    const dispose = registry.register(factoryOf(created))
    await activate(registry, 'fake', 'a')
    await activate(registry, 'fake', 'b')
    await dispose()
    expect(created.map((s) => s.stopped)).toEqual([1, 1])
    expect(registry.list()).toEqual([])
  })

  it('still forgets the kind when one instance refuses to stop', async () => {
    const registry = new SourceRegistry()
    const dispose = registry.register({
      kind: 'fake',
      create: (instance) => ({
        kind: 'fake',
        instance,
        start: async () => {},
        stop: async () => {
          throw new Error('stop exploded')
        },
        deliver: async (thread: ThreadRef) => ({ thread }),
      }),
    })
    await activate(registry, 'fake', 'a')
    await expect(dispose()).resolves.toBeUndefined()
    expect(registry.list()).toEqual([])
  })

  it('sorts instances so the panel order is stable', async () => {
    const registry = new SourceRegistry()
    registry.register(factoryOf([]))
    await activate(registry, 'fake', 'zeta')
    await activate(registry, 'fake', 'alpha')
    expect(registry.list()[0]?.instances).toEqual(['alpha', 'zeta'])
  })

  it('never hands a source the job of deciding anything: create receives only config and the host', async () => {
    const registry = new SourceRegistry()
    const create = vi.fn((instance: string) => fakeSource('fake', instance))
    registry.register({ kind: 'fake', create })
    await activate(registry, 'fake', 'default')
    const call = create.mock.calls[0]
    expect(call?.[0]).toBe('default')
    // The host is a report channel only: no delivery method can loop back.
    expect(Object.keys(call?.[2] ?? {})).toEqual(['ingest', 'log'])
  })
})
