/**
 * The fast path: the deterministic filter that decides whether a message is
 * worth waking the model at all.
 *
 * This is code, not prompt. A bot that sits in twenty-one groups and answers
 * every message in all of them is not being helpful — it is spending a team's
 * attention and its operator's money on traffic nobody addressed to it. The
 * order below matters: cheapest and most categorical answers first.
 *
 * @module @super110/core/ingest/gate
 */
import type { ThreadRef, Trigger } from '../domain/model.ts';
/** Which conversations the deployment opened to the bot. */
export interface IngestPolicy {
    readonly allowGroups: readonly string[];
    readonly allowPrivate: readonly string[];
}
/** Why a message did not wake the model. */
export type DropReason = 
/** The bot's own message came back. Answering it is an infinite loop. */
'self'
/** A reconnect replayed something already handled. */
 | 'duplicate'
/** The conversation is not on the configured list. */
 | 'not-listening'
/** Nobody addressed the bot, and no ticket is following this thread. */
 | 'ambient';
export type IngestDecision = {
    readonly action: 'wake';
} | {
    readonly action: 'drop';
    readonly reason: DropReason;
};
/**
 * Bounded memory of recently seen trigger ids.
 *
 * Bounded because an unbounded set of every message ever is a slow leak in a
 * process that never restarts. Insertion order is the eviction order.
 */
export declare class SeenTriggers {
    private readonly limit;
    private readonly ids;
    constructor(limit?: number);
    has(id: string): boolean;
    /** Record an id, evicting the oldest once the bound is reached. */
    add(id: string): void;
    get size(): number;
}
/** Whether the thread is on the configured list at all. */
export declare function isListenedThread(thread: ThreadRef, policy: IngestPolicy): boolean;
export interface IngestGateInput {
    readonly trigger: Trigger;
    readonly policy: IngestPolicy;
    readonly seen: SeenTriggers;
    /** Active ticket keys: a following ticket outranks every filter below it. */
    readonly followedThreads?: ReadonlySet<string>;
}
/**
 * Decide what to do with one inbound trigger.
 *
 * @param input - the trigger, the listening policy, and what is being followed.
 * @returns whether to wake the model, or why not.
 */
export declare function decideIngest(input: IngestGateInput): IngestDecision;
//# sourceMappingURL=gate.d.ts.map