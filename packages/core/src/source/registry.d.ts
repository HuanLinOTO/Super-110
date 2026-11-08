/**
 * Source kind registry: kinds register, instances are created and stopped here.
 *
 * Registration is an effect, so a package that unmounts takes its kind with it
 * and a hot-reloaded source cannot leave a zombie listener behind.
 *
 * @module @super110/core/source/registry
 */
import type { Source, SourceFactory, SourceHost, SourceInfo } from './contract.ts';
export declare class SourceRegistry {
    private readonly entries;
    /**
     * Register one kind.
     *
     * @param factory - the kind's factory.
     * @returns a disposer that stops every instance and forgets the kind.
     * @throws when the kind is already registered — two packages claiming
     *   `onebot` would make trigger attribution ambiguous.
     */
    register(factory: SourceFactory): () => Promise<void>;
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
    create(kind: string, instance: string, config: unknown, host: SourceHost): Promise<Source>;
    /**
     * Start and record an instance built by {@link create}.
     *
     * @throws when `start()` rejects; the instance is stopped and never recorded,
     *   so a half-started source cannot linger in the table.
     */
    activate(source: Source): Promise<void>;
    /** Stop one instance without forgetting its kind. */
    stop(kind: string, instance: string): Promise<void>;
    /** Registered kinds with their live instance names, sorted for a stable panel. */
    list(): SourceInfo[];
}
//# sourceMappingURL=registry.d.ts.map