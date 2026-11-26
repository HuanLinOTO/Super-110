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

import type { AttachmentRef, ThreadRef, Trigger } from '../domain/model.ts'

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
  readonly workerVerification?: 'verified' | 'unverified'
  /** Whether a correlated reply is an update rather than the final answer. */
  progress?: boolean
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
 * One message as a platform reports it, flattened the same way an inbound
 * trigger is.
 *
 * No thread on purpose: a quoted message lives in the thread being answered,
 * and letting a source name a second one would give it a way to point the
 * model at a conversation the core never admitted.
 */
export interface HistoryEntry {
  /** Platform message id. */
  readonly id: string
  /** Epoch milliseconds. */
  readonly at: number
  readonly sender: { readonly id: string; readonly name: string }
  /** Flattened text, non-text elements already placeheld. */
  readonly text: string
  readonly attachments: readonly AttachmentRef[]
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
  /** A conclusion accepted after the original delivery call returned an error. */
  onReplyDelivered?(thread: ThreadRef): void
  /** Source-scoped logging; the source never reaches for a logger itself. */
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, detail?: unknown): void
}

/**
 * What a source knows about itself right now.
 *
 * Read-only and optional: a source that cannot tell the time of day simply does
 * not implement {@link Source.status}, and the panel draws nothing rather than
 * a row of zeros that would read as "connected but idle".
 */
export interface SourceStatus {
  /** Whether the link to the platform is up, coming up, or down. */
  readonly link: 'up' | 'connecting' | 'down'
  /** Why it is not up, when the source can say. */
  readonly detail?: string
  /** Events received in the last minute. */
  readonly inboundPerMinute: number
  /** Messages sent in the last minute. */
  readonly outboundPerMinute: number
  /** Who the bot is on this platform, once the platform has answered. */
  readonly self?: {
    readonly id: string
    readonly name: string
    /** Avatar URL the platform publishes, when it publishes one. */
    readonly avatar?: string
  }
  /** Where this instance dials or listens, because a deployment may run several. */
  readonly endpoint?: string
}

/** A running source instance. */
export interface Source {
  readonly kind: string
  readonly instance: string
  /**
   * How to speak in this source's conversations, replacing the core's chat or
   * code-review default. For a platform whose replies have rules of their own.
   */
  readonly channelStyle?: string
  readonly replyByteLimit?: number
  /**
   * Whether a person's `/name` message runs the runtime's slash commands and
   * skills, as typing it into DSH would.
   *
   * Only for a source whose every person is the Bot's own operator: a command
   * acts on the resident session itself, so a shared group must never reach
   * one. Absent means the text goes to the model like any other.
   */
  readonly runsCommands?: boolean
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
  /**
   * Preview the conclusion the model is still writing for one thread.
   *
   * Called with the whole text so far, as often as the model streams, until
   * the conclusion itself is delivered. A preview is best-effort: the source
   * paces and drops it as its platform requires, never throws, and never
   * treats it as the answer.
   *
   * Optional because most platforms have no way to show unfinished text.
   *
   * @param thread - the conversation the conclusion will be delivered to.
   * @param text - the conclusion so far.
   */
  draft?(thread: ThreadRef, text: string): void
  /** Worker session explicitly linked by the source to this wake command. */
  linkedWakeWorker?(thread: ThreadRef): string | undefined
  /**
   * Whether this event is calling the bot in its conversation.
   *
   * The core cannot answer this question, and that is why it is a method here
   * rather than a rule above: half the platforms count "somebody replied to the
   * bot's own message" as a summons, and only the source knows which messages it
   * posted. Slack is the live example — a thread reply carries the root's `ts`
   * and nothing else, so the proof is a stamp this process wrote down.
   *
   * Optional because most sources settle it while normalizing. The platform
   * fields that prove it are gone by the time a trigger exists, so they compute
   * `trigger.addressed` there, and the core reads that field when no source
   * answers. A source implements this when the answer needs state it only has at
   * ingest time.
   *
   * @param trigger - the admitted event, as the core sees it.
   * @returns whether a person is talking to the bot.
   */
  admits?(trigger: Trigger): boolean
  /**
   * Read one message back by id.
   *
   * A quote is a pointer: the person answered something, and their answer is
   * only readable if the quoted words come with it. Resolving that is the
   * source's job — it is the only layer that knows how to ask its platform.
   *
   * Optional because a source that cannot read history is still a source that
   * can speak; the core degrades to "quoted something I cannot read" instead
   * of pretending there was no quote at all.
   *
   * @param thread - the conversation the message belongs to.
   * @param messageId - platform id of the message to read.
   * @returns the message, or undefined when the platform will not give it up.
   */
  message?(thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined>
  /**
   * Read back the last few messages of one conversation.
   *
   * People answer in the middle of a conversation: "这个" only means
   * something next to what was said a minute ago. Ambient traffic is dropped
   * before it reaches the model, so that lead-up cannot be remembered — it has
   * to be fetched at the moment somebody finally asks.
   *
   * Optional for the same reason `message` is.
   *
   * @param thread - the conversation to read.
   * @param limit - the most messages to return.
   * @returns the messages, oldest first; empty when the platform will not say.
   */
  history?(thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]>
  /**
   * Expand one merged-forward chat record.
   *
   * A forward arrives as a single opaque element: the platform holds the
   * contents behind an id and hands them over only when asked. Flattened
   * blindly it is one line reading "[合并转发]", which is the same information
   * as nothing at all.
   *
   * Optional for the same reason the other reads are.
   *
   * @param thread - the conversation the record was posted in.
   * @param forwardId - id carried by the forward element.
   * @returns the contained messages, oldest first; empty when unavailable.
   */
  forward?(thread: ThreadRef, forwardId: string): Promise<readonly HistoryEntry[]>
  /**
   * Report this source's own health.
   *
   * Optional because it is a report, not a capability: nothing in the core
   * routes on it, and a platform that cannot measure itself must still be able
   * to speak.
   *
   * @returns the current link state, recent traffic, and who the bot is.
   */
  status?(): SourceStatus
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
