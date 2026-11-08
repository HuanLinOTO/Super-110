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
import { threadKey } from "../domain/model.js";
/**
 * Bounded memory of recently seen trigger ids.
 *
 * Bounded because an unbounded set of every message ever is a slow leak in a
 * process that never restarts. Insertion order is the eviction order.
 */
export class SeenTriggers {
    limit;
    ids = new Set();
    constructor(limit = 4096) {
        this.limit = limit;
    }
    has(id) {
        return this.ids.has(id);
    }
    /** Record an id, evicting the oldest once the bound is reached. */
    add(id) {
        if (this.ids.has(id))
            return;
        this.ids.add(id);
        if (this.ids.size > this.limit) {
            const oldest = this.ids.values().next();
            if (oldest.done !== true)
                this.ids.delete(oldest.value);
        }
    }
    get size() {
        return this.ids.size;
    }
}
/** Whether the thread is on the configured list at all. */
export function isListenedThread(thread, policy) {
    if (thread.channel === 'group')
        return policy.allowGroups.includes(thread.channelId);
    if (thread.channel === 'private')
        return policy.allowPrivate.includes(thread.channelId);
    // Unknown channel kinds are not silently admitted: a new platform must say how
    // its threads are authorized before it can wake the bot.
    return false;
}
/**
 * Decide what to do with one inbound trigger.
 *
 * @param input - the trigger, the listening policy, and what is being followed.
 * @returns whether to wake the model, or why not.
 */
export function decideIngest(input) {
    const { trigger, policy, seen } = input;
    if (trigger.origin === 'bot')
        return { action: 'drop', reason: 'self' };
    if (seen.has(trigger.id))
        return { action: 'drop', reason: 'duplicate' };
    if (!isListenedThread(trigger.thread, policy))
        return { action: 'drop', reason: 'not-listening' };
    // A ticket already working this thread gets the message whether or not the bot
    // was addressed: the worker asked for it, so it belongs to the worker.
    if (input.followedThreads?.has(threadKey(trigger.thread)) === true)
        return { action: 'wake' };
    // Ambient traffic in a listened group is not a request. Later phases keep it
    // in a recent-messages ring so a worker can be given the lead-up; it never
    // wakes the model on its own.
    if (!trigger.addressed)
        return { action: 'drop', reason: 'ambient' };
    return { action: 'wake' };
}
//# sourceMappingURL=gate.js.map