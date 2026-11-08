/**
 * Source kind registry: kinds register, instances are created and stopped here.
 *
 * Registration is an effect, so a package that unmounts takes its kind with it
 * and a hot-reloaded source cannot leave a zombie listener behind.
 *
 * @module @super110/core/source/registry
 */
export class SourceRegistry {
    entries = new Map();
    /**
     * Register one kind.
     *
     * @param factory - the kind's factory.
     * @returns a disposer that stops every instance and forgets the kind.
     * @throws when the kind is already registered — two packages claiming
     *   `onebot` would make trigger attribution ambiguous.
     */
    register(factory) {
        const kind = factory.kind;
        if (this.entries.has(kind))
            throw new Error(`super110: source kind "${kind}" is already registered`);
        const entry = { factory, instances: new Map() };
        this.entries.set(kind, entry);
        return async () => {
            for (const [, source] of entry.instances) {
                try {
                    await source.stop();
                }
                catch {
                    // A stop failure must not keep the kind registered.
                }
            }
            entry.instances.clear();
            this.entries.delete(kind);
        };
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
    async create(kind, instance, config, host) {
        const entry = this.entries.get(kind);
        if (!entry)
            throw new Error(`super110: source kind "${kind}" is not registered`);
        if (entry.instances.has(instance))
            throw new Error(`super110: source "${kind}/${instance}" is already running`);
        return entry.factory.create(instance, config, host);
    }
    /**
     * Start and record an instance built by {@link create}.
     *
     * @throws when `start()` rejects; the instance is stopped and never recorded,
     *   so a half-started source cannot linger in the table.
     */
    async activate(source) {
        const entry = this.entries.get(source.kind);
        if (!entry)
            throw new Error(`super110: source kind "${source.kind}" is not registered`);
        try {
            await source.start();
        }
        catch (error) {
            try {
                await source.stop();
            }
            catch {
                // Preserve the start failure.
            }
            throw error;
        }
        entry.instances.set(source.instance, source);
    }
    /** Stop one instance without forgetting its kind. */
    async stop(kind, instance) {
        const entry = this.entries.get(kind);
        const source = entry?.instances.get(instance);
        if (!entry || !source)
            return;
        entry.instances.delete(instance);
        await source.stop();
    }
    /** Registered kinds with their live instance names, sorted for a stable panel. */
    list() {
        return [...this.entries.entries()]
            .map(([kind, entry]) => ({ kind, instances: [...entry.instances.keys()].sort() }))
            .sort((a, b) => a.kind.localeCompare(b.kind));
    }
}
//# sourceMappingURL=registry.js.map