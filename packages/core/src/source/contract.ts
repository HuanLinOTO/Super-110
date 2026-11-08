/**
 * The source contract — the only way a platform reaches Super-110.
 *
 * A source does two things and knows nothing else: it turns its platform's
 * events into {@link Trigger}s, and it puts an outbound message into one of its
 * own threads. It never decides whether to answer, never talks to an agent, and
 * never learns what a ticket is. Everything else lives above this line, which is
 * what lets a second platform arrive as one more package instead of a rewrite.
 *
 * @module @super110/core/source/contract
 */

import type { ThreadRef, Trigger } from '../domain/model.ts'

/**
 * One attachment as the core hands it to a source.
 *
 * `kind` is decided here rather than by the platform: whether a path is a
 * picture or a document is a property of the file, and every source would
 * otherwise have to guess with the same extension list.
 */
export interface OutboundAttachment {
  readonly kind: 'image' | 'file'
  /** Local path or URL. */
  readonly path: string
  /** Display name for a document; ignored for pictures. */
  readonly name?: string
}

/**
 * An attachment may still be a bare string — that is the original "attach this
 * picture" form, and every source already accepts it.
 */
export type OutboundAttachmentRef = string | OutboundAttachment

/** One chunk of a reply on the way out. */
export interface OutboundMessage {
  /** Prose for people. Empty when the reply is attachments only. */
  text?: string
  /** Pictures and documents the source should attach, in order. */
  attachments?: readonly OutboundAttachmentRef[]
}

/** What the source reports back after trying to deliver. */
export interface DeliverReceipt {
  /** Source-defined id of the accepted message, when the platform returns one. */
  messageId?: string
  /** Thread the message actually landed in — a source may redirect (e.g. to a DM). */
  thread: ThreadRef
}

/**
 * One inbound event as a source sees it.
 *
 * `eventId` is the platform's own message identity, required so the core can
 * make redelivery idempotent: a reconnect that replays the last message must not
 * produce a second wake, and a synthesized counter cannot promise that.
 */
export type InboundEvent = Omit<Trigger, 'id' | 'receivedAt'> & {
  /** Platform message id, unchanged and unique within its source instance. */
  readonly eventId: string
}

/**
 * The callback a source uses to report upward.
 *
 * It deliberately carries no delivery method: sending is the source's own
 * capability (see {@link Source.deliver}), not something the core does through
 * the source. One direction each, so a reply cannot loop back into the router
 * that dispatched it.
 */
export interface SourceHost {
  /** Report one inbound event. Always resolves: admission is the core's decision. */
  ingest(event: InboundEvent): Promise<void>
  /** Source-scoped logging; the source never reaches for a logger itself. */
  log(level: 'info' | 'warn' | 'error', message: string, detail?: unknown): void
}

/** A running source instance. */
export interface Source {
  readonly kind: string
  readonly instance: string
  /** Begin listening. Rejecting here must leave no listener behind. */
  start(): Promise<void>
  /** Stop listening and release resources. Idempotent. */
  stop(): Promise<void>
  /**
   * Put one message into one of this source's own threads.
   *
   * @param thread - destination; the source is entitled to reject a thread it
   *   does not own, which is what keeps a cross-platform reply from silently
   *   landing in the wrong place.
   * @param message - what to say.
   */
  deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt>
}

/**
 * A source kind's factory. `config` is the kind's own configuration; the core
 * treats it as opaque, which is why adding a platform needs no core change.
 */
export interface SourceFactory {
  /** Stable kind name — `onebot` today. */
  readonly kind: string
  /**
   * Build one instance. Called once per configured instance at startup, and
   * again after a config change.
   *
   * @param instance - the configured instance name, used in trigger attribution.
   * @param config - the instance's own configuration, unvalidated by core.
   * @param host - the pipe back into Super-110.
   */
  create(instance: string, config: unknown, host: SourceHost): Source | Promise<Source>
}

/** A registered kind plus how many instances are live, for the panel. */
export interface SourceInfo {
  kind: string
  instances: string[]
}
