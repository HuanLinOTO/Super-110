/**
 * Reads around one inbound message through the source that owns its thread:
 * the quoted message, the lead-up, history, merged forwards and landed images.
 *
 * @module @super110/core/source/reader
 */

import { join } from 'node:path'
import { threadLabel, type AttachmentRef, type ThreadRef, type Trigger } from '../domain/model.ts'
import { errorMessage } from '../error.ts'
import { landImages } from '../inbound/land.ts'
import type { ContextMessage, QuotedMessage } from '../prompt/persona.ts'
import type { HistoryEntry, Source } from './contract.ts'
import type { SourceRegistry } from './registry.ts'

export interface SourceReaderOptions {
  readonly sources: SourceRegistry
  readonly stateDir: string
  /** How many earlier messages to show before each wake; read per call so config edits apply. */
  readonly leadUpCount: () => number | undefined
  readonly log: (level: 'warn', message: string) => void
}

/** Every optional read Orchestrator makes through a source, each failing soft. */
export class SourceReader {
  constructor(private readonly options: SourceReaderOptions) {}

  /**
   * Everything that surrounds one admitted message: its pictures, the message
   * it quotes, and the lead-up before it.
   *
   * @param trigger - the admitted event; its thread names the source.
   * @param eventId - platform id of the trigger itself, excluded from the lead-up.
   * @returns landed attachments, the resolved quote, and the earlier messages.
   */
  async around(trigger: Trigger, eventId: string): Promise<{
    readonly attachments: readonly AttachmentRef[]
    readonly quoted: QuotedMessage | 'unavailable' | undefined
    readonly context: readonly ContextMessage[]
  }> {
    // Pictures are stored before anyone sees them: the model is the only one
    // that can read one, and it reads them by path.
    const attachments = await this.land(trigger.attachments)
    // A quote is a pointer; resolving it is the only way its words arrive.
    const quoted = await this.resolveQuote(trigger)
    // The lead-up is fetched rather than remembered: only the messages that
    // get here are worth the round trip, and ambient traffic never does.
    const context = await this.readLeadUp(trigger, eventId)
    return { attachments, quoted, context }
  }

  /**
   * Land every picture of one message on disk, in one place.
   *
   * Two callers need it — the message being answered and the message it quotes —
   * and they must agree on the directory: the model reads both by path, in the
   * same turn.
   *
   * @param attachments - what the source delivered.
   * @returns one entry per input; anything that could not be fetched is unchanged.
   */
  private async land(attachments: readonly AttachmentRef[]): Promise<readonly AttachmentRef[]> {
    if (attachments.length === 0) return []
    return landImages(attachments, { dir: join(this.options.stateDir, 'inbox') })
  }

  /**
   * Resolve the message a trigger quotes, if it quotes one.
   *
   * A failure becomes `'unavailable'` rather than an error: a quote the
   * deployment cannot read must not stop a person's message from reaching the
   * model, and it must not be silently dropped either — the model has to know
   * the difference between "no quote" and "a quote I cannot see".
   *
   * @param trigger - the inbound event; its thread names the source.
   * @returns the quoted message, `'unavailable'`, or undefined for no quote.
   */
  private async resolveQuote(trigger: Trigger): Promise<QuotedMessage | 'unavailable' | undefined> {
    if (trigger.replyTo === undefined) return undefined
    const source = this.options.sources.get(trigger.thread.source, trigger.thread.instance)
    if (source?.message === undefined) return 'unavailable'
    try {
      const entry = await source.message(trigger.thread, trigger.replyTo)
      if (entry === undefined) return 'unavailable'
      // The quoted message's pictures are landed beside the words: quoting a
      // screenshot is how a person points at one, and a quote that carries only
      // 「[图片]」 leaves the model saying it cannot see what it was asked about.
      const attachments = await this.land(entry.attachments)
      return { sender: entry.sender, text: entry.text, at: entry.at, attachments }
    } catch (error: unknown) {
      this.options.log('warn', 'quote lookup failed on ' + trigger.thread.source + '/' + trigger.thread.instance + ': ' + errorMessage(error))
      return 'unavailable'
    }
  }

  /**
   * Read back what was said in this conversation just before a message.
   *
   * Bounded by configuration and by `clip` at render time: a window that grows
   * with the group's chatter is a prompt that grows with it.
   *
   * @param trigger - the inbound event; its thread names the conversation.
   * @param eventId - platform id of the trigger itself, excluded from the answer.
   * @returns earlier messages, oldest first; empty when nothing is available.
   */
  private async readLeadUp(trigger: Trigger, eventId: string): Promise<readonly ContextMessage[]> {
    const window = this.options.leadUpCount() ?? 0
    if (window <= 0) return []
    // One row more than the window, so this message can be recognized and dropped.
    const recent = await this.readHistory(trigger.thread, window + 1)
    if (recent === 'unreadable') return []
    return recent.filter((entry) => entry.id !== eventId).slice(-window)
  }

  /**
   * Read one conversation's recent messages from whichever source owns it.
   *
   * `'unreadable'` rather than a throw, because two callers want different
   * things from that fact: the lead-up quietly omits itself, and the history
   * tool says so out loud so the model stops pretending it remembers.
   *
   * @param thread - the conversation to read.
   * @param count - the most rows to return.
   * @returns messages oldest first, or `'unreadable'`.
   */
  async readHistory(thread: ThreadRef, count: number): Promise<readonly HistoryEntry[] | 'unreadable'> {
    return this.readSource(thread, 'history', (source) => source.history?.(thread, count))
  }

  /**
   * Expand one merged-forward chat record through the source that owns it.
   *
   * @param thread - the conversation the record was posted in.
   * @param forwardId - id carried by the forward element.
   * @returns the contained messages, or `'unreadable'`.
   */
  async readForward(thread: ThreadRef, forwardId: string): Promise<readonly HistoryEntry[] | 'unreadable'> {
    return this.readSource(thread, 'forward', (source) => source.forward?.(thread, forwardId))
  }

  /** One optional read through the source that owns a thread; a missing method or a throw is `'unreadable'`. */
  private async readSource(
    thread: ThreadRef,
    what: string,
    read: (source: Source) => Promise<readonly HistoryEntry[]> | undefined,
  ): Promise<readonly HistoryEntry[] | 'unreadable'> {
    const source = this.options.sources.get(thread.source, thread.instance)
    const pending = source === undefined ? undefined : read(source)
    if (pending === undefined) return 'unreadable'
    try {
      return await pending
    } catch (error: unknown) {
      this.options.log('warn', what + ' read failed on ' + threadLabel(thread) + ': ' + errorMessage(error))
      return 'unreadable'
    }
  }
}
