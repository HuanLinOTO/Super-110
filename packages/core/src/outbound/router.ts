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

import type { ThreadRef } from '../domain/model.ts'
import { threadOwner } from '../domain/model.ts'
import type { DeliverReceipt, OutboundMessage, Source } from '../source/contract.ts'

export class SourceRouter {
  private readonly hosts = new Map<string, Source>()

  /**
   * Bind one source instance's host.
   *
   * @param kind - source kind.
   * @param instance - configured instance name.
   * @param host - the pipe back into that source.
   * @returns a disposer that unbinds exactly this host.
   */
  bind(kind: string, instance: string, host: Source): () => void {
    const key = `${kind}/${instance}`
    if (this.hosts.has(key)) throw new Error(`super110: source "${key}" is already bound`)
    this.hosts.set(key, host)
    return () => {
      if (this.hosts.get(key) === host) this.hosts.delete(key)
    }
  }

  /** Owner keys with a live host, sorted so diagnostics are stable. */
  list(): string[] {
    return [...this.hosts.keys()].sort()
  }

  /**
   * Deliver one message to the thread's own source.
   *
   * @param thread - the destination, carrying its owning source.
   * @param message - what to say.
   * @throws when that source is not currently bound.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    const key = threadOwner(thread)
    const host = this.hosts.get(key)
    if (!host) throw new Error(`super110: no live source for "${key}"`)
    return host.deliver(thread, message)
  }
}
