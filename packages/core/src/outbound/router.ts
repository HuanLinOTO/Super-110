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
import { errorMessage } from '../error.ts'

/**
 * One delivery attempt, as an observer sees it.
 *
 * Reported for failures as well as successes: "she answered and nothing left"
 * and "she answered and the socket refused it" look identical from the outside,
 * and only one of them is the bot's fault.
 */
export interface DeliveryEvent {
  /** Epoch milliseconds. */
  readonly at: number
  /** Where it went. Carries the receipt's thread on success, because a source may redirect. */
  readonly thread: ThreadRef
  readonly message: OutboundMessage
  readonly ok: boolean
  /** Platform message id, when the source returned one. */
  readonly messageId?: string
  /** Why it did not leave, on failure. */
  readonly error?: string
}

export class SourceRouter {
  private readonly hosts = new Map<string, Source>()
  private readonly observers = new Set<(event: DeliveryEvent) => void>()

  constructor(private readonly botId?: string) {}

  /**
   * Watch every delivery attempt.
   *
   * An observer cannot change the outcome — it runs after the attempt — and one
   * that throws costs only its own recording, never the message.
   *
   * @param handler - called once per attempt.
   * @returns a disposer.
   */
  observe(handler: (event: DeliveryEvent) => void): () => void {
    this.observers.add(handler)
    return () => {
      this.observers.delete(handler)
    }
  }

  private tell(event: DeliveryEvent): void {
    for (const handler of this.observers) {
      try {
        handler(event)
      } catch {
        // A guest here, like the ingest observers: recording must not be able
        // to break the thing it was watching.
      }
    }
  }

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
    if (thread.botId !== this.botId && !(this.botId === 'default' && thread.botId === undefined)) {
      throw new Error('super110: destination belongs to another Bot')
    }
    const key = threadOwner(thread)
    const host = this.hosts.get(key)
    if (!host) {
      this.tell({ at: Date.now(), thread, message, ok: false, error: `no live source for "${key}"` })
      throw new Error(`super110: no live source for "${key}"`)
    }
    let receipt: DeliverReceipt
    try {
      receipt = await host.deliver(thread, message)
      if (this.botId !== undefined) {
        receipt = { ...receipt, thread: { ...receipt.thread, botId: this.botId, source: thread.source, instance: thread.instance } }
      }
    } catch (error: unknown) {
      this.tell({
        at: Date.now(),
        thread,
        message,
        ok: false,
        error: errorMessage(error),
      })
      throw error
    }
    this.tell({
      at: Date.now(),
      // The receipt's thread, not the requested one: a source may redirect, and
      // the ledger has to name where the message actually landed.
      thread: receipt.thread,
      message,
      ok: true,
      ...(receipt.messageId === undefined ? {} : { messageId: receipt.messageId }),
    })
    return receipt
  }
}
