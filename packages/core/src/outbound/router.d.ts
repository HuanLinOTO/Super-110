/**
 * Routes an outbound message back to the source instance that owns the thread.
 *
 * A thread carries its source, so routing is a lookup, not a guess. Binding is
 * an effect owned by whoever starts the source: a source that stops takes its
 * routes with it, and a reply to a stopped source fails loudly instead of
 * silently going nowhere.
 *
 * @module @super110/core/outbound/router
 */
import type { ThreadRef } from '../domain/model.ts';
import type { DeliverReceipt, OutboundMessage, Source } from '../source/contract.ts';
export declare class SourceRouter {
    private readonly hosts;
    /**
     * Bind one source instance's host.
     *
     * @param kind - source kind.
     * @param instance - configured instance name.
     * @param host - the pipe back into that source.
     * @returns a disposer that unbinds exactly this host.
     */
    bind(kind: string, instance: string, host: Source): () => void;
    /** Owner keys with a live host, sorted so diagnostics are stable. */
    list(): string[];
    /**
     * Deliver one message to the thread's own source.
     *
     * @param thread - the destination, carrying its owning source.
     * @param message - what to say.
     * @throws when that source is not currently bound.
     */
    deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt>;
}
//# sourceMappingURL=router.d.ts.map