/**
 * Source kind registry: kinds register, instances are created and stopped here.
 *
 * Registration is an effect, so a package that unmounts takes its kind with it
 * and a hot-reloaded source cannot leave a zombie listener behind.
 *
 * @module @super110/core/source/registry
 */

import type { Source, SourceFactory, SourceHost, SourceInfo } from './contract.ts'

/** Registry entry: the factory plus its live instances. */
interface Entry {
  factory: SourceFactory
  instances: Map<string, Source>
}

export class SourceRegistry {
  private readonly entries = new Map<string, Entry>()

  /**
   * Register one kind.
   *
   * @param factory - the kind's factory.
   * @returns a disposer that stops every instance and forgets the kind.
   * @throws when the kind is already registered — two packages claiming
   *   `onebot` would make trigger attribution ambiguous.
   */
  register(factory: SourceFactory): () => Promise<void> {
    const kind = factory.kind
    if (this.entries.has(kind)) throw new Error(`super110: source kind "${kind}" is already registered`)
    const entry: Entry = { factory, instances: new Map() }
    this.entries.set(kind, entry)

    return async () => {
      for (const [, source] of entry.instances) {
        try {
          await source.stop()
        } catch {
          // A stop failure must not keep the kind registered.
        }
      }
      entry.instances.clear()
      this.entries.delete(kind)
    }
  }

  /**
   * Create and start one instance of a registered kind.
   *
   * @param kind - registered kind name.
   * @param instance - instance name from configuration.
   * @param config - the instance's own configuration.
   * @param host - the pipe back into Super-110.
   * @throws when the kind is unknown or `start()` rejects — a half-started
   *   source is never left in the table.
   */
  /**
   * Build one instance without starting it.
   *
   * Split from {@link activate} so the caller can route replies before the
   * source begins delivering: a source that ingests on `start()` must not be
   * able to outrun its own route.
   */
  async create(kind: string, instance: string, config: unknown, host: SourceHost): Promise<Source> {
    const entry = this.entries.get(kind)
    if (!entry) throw new Error(`super110: source kind "${kind}" is not registered`)
    if (entry.instances.has(instance)) throw new Error(`super110: source "${kind}/${instance}" is already running`)
    return entry.factory.create(instance, config, host)
  }

  /**
   * Start and record an instance built by {@link create}.
   *
   * @throws when `start()` rejects; the instance is stopped and never recorded,
   *   so a half-started source cannot linger in the table.
   */
  async activate(source: Source): Promise<void> {
    const entry = this.entries.get(source.kind)
    if (!entry) throw new Error(`super110: source kind "${source.kind}" is not registered`)
    try {
      await source.start()
    } catch (error) {
      try {
        await source.stop()
      } catch {
        // Preserve the start failure.
      }
      throw error
    }
    entry.instances.set(source.instance, source)
  }

  /**
   * The live instance that owns a thread, if it is running.
   *
   * Used by the read side (resolving a quote) rather than the write side:
   * `deliver` goes through {@link SourceRouter}, which is a different table
   * with a different failure mode.
   *
   * @param kind - registered kind name.
   * @param instance - instance name from configuration.
   * @returns the running source, or undefined when it is not live.
   */
  get(kind: string, instance: string): Source | undefined {
    return this.entries.get(kind)?.instances.get(instance)
  }

  /** Stop one instance without forgetting its kind. */
  async stop(kind: string, instance: string): Promise<void> {
    const entry = this.entries.get(kind)
    const source = entry?.instances.get(instance)
    if (!entry || !source) return
    entry.instances.delete(instance)
    await source.stop()
  }

  /**
   * Every live instance, for read-only reporting.
   *
   * @returns the running sources, in registration then instance-name order.
   */
  live(): readonly Source[] {
    return [...this.entries.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([, entry]) => [...entry.instances.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, source]) => source))
  }

  /** Registered kinds with their live instance names, sorted for a stable panel. */
  list(): SourceInfo[] {
    return [...this.entries.entries()]
      .map(([kind, entry]) => ({ kind, instances: [...entry.instances.keys()].sort() }))
      .sort((a, b) => a.kind.localeCompare(b.kind))
  }
}
