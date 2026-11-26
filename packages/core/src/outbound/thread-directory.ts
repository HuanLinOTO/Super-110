/**
 * Every conversation a Bot may address, and how a model's hint resolves to one.
 *
 * @module @super110/core/outbound/thread-directory
 */

import type { Config } from '../index.ts'
import { parseListSpec } from '../domain/list-spec.ts'
import { replyAddress, threadKey, threadLabel, threadOwner, type ThreadRef } from '../domain/model.ts'

export interface ThreadDirectoryOptions {
  /** Set on a named Bot, so its listen-list threads carry its id. */
  readonly botId?: string
  readonly config: () => Pick<Config, 'listen' | 'listenMode'>
  /** The source instances this Bot is bound to; undefined when every source is its own. */
  readonly boundSources: () => ReadonlyMap<string, unknown> | undefined
  /** Threads waiting on a reply to one specific message. */
  readonly awaitingReply: () => Iterable<ThreadRef>
}

export class ThreadDirectory {
  /** Threads this Bot has been spoken to in, keyed by thread key. */
  readonly threads = new Map<string, ThreadRef>()

  constructor(private readonly options: ThreadDirectoryOptions) {}

  /**
   * Every conversation this deployment may address.
   *
   * Two sources and no third: the threads this process has actually heard from,
   * and the listening list in the config. The listening list is the deployment's
   * own statement of where the bot belongs, so a conversation on it is
   * addressable before anyone has spoken there — without that fallback "tell the
   * owner" is impossible on a fresh boot, because nobody has messaged this
   * process yet, and a model told "unknown target" has no way to fix it.
   *
   * A bare id in the list contributes nothing here: it does not say which
   * instance or which kind of conversation, and the guess that used to fill those
   * in ("whatever spoke last") is how a QQ group number became a Telegram chat.
   * A conversation someone has written in is already in the map above; one that
   * nobody has written in has to be named in full to be addressable.
   *
   * One list feeds both the resolver and the refusal message, so the model is
   * never told "not allowed" and "available" about the same id.
   *
   * @returns the addressable threads, seen ones first.
   */
  addressable(): ThreadRef[] {
    const out = new Map<string, ThreadRef>()
    const bound = this.options.boundSources()
    for (const thread of this.threads.values()) {
      if (bound === undefined || bound.has(threadOwner(thread))) out.set(threadKey(thread), thread)
    }
    // A denylist names conversations the bot must stay out of, so folding it into
    // the addressable set would hand the model a target it may not speak in.
    if ((this.options.config().listenMode ?? 'allowlist') === 'denylist') return [...out.values()]
    for (const raw of this.options.config().listen ?? []) {
      const parsed = parseListSpec(raw)
      if (parsed?.source === undefined || parsed.instance === undefined || parsed.channel === undefined) continue
      const thread: ThreadRef = {
        ...(this.options.botId === undefined ? {} : { botId: this.options.botId }),
        source: parsed.source,
        instance: parsed.instance,
        channel: parsed.channel,
        channelId: parsed.channelId,
      }
      if (bound !== undefined && !bound.has(threadOwner(thread))) continue
      const key = threadKey(thread)
      if (!out.has(key)) out.set(key, thread)
    }
    return [...out.values()]
  }

  /**
   * Resolve a model-supplied hint: the full address, or a short one it copied
   * from somewhere older.
   *
   * The short forms (`group:100`, a bare `100`) are only an address when they
   * point at exactly one conversation. A channel id is unique within a platform
   * and nowhere else — a QQ group number is a number a Telegram private chat
   * can also be — so two matches mean the hint names no room at all, and the
   * honest answer is "unknown target, here is the list" rather than the room
   * that happened to be remembered first.
   */
  find(hint: string): ThreadRef | undefined {
    const trimmed = hint.trim()
    if (trimmed === '') return undefined
    const short: ThreadRef[] = []
    for (const thread of this.addressable()) {
      if (threadLabel(thread) === trimmed || threadKey(thread) === trimmed) return thread
      if (`${thread.channel}:${thread.channelId}` === trimmed || thread.channelId === trimmed) short.push(thread)
    }
    return short.length === 1 ? short[0] : undefined
  }

  replyTargets(): ThreadRef[] {
    const addressable = this.addressable()
    const bound = new Set(addressable.map(threadKey))
    return [
      ...addressable.filter((thread) => thread.replyToMessageId === undefined),
      ...[...this.options.awaitingReply()].filter((thread) => thread.replyToMessageId !== undefined && bound.has(threadKey(thread))),
    ]
  }

  findReplyTarget(hint: string): ThreadRef | undefined {
    const targets = this.replyTargets()
    const exact = targets.find((thread) => replyAddress(thread) === hint.trim())
    if (exact !== undefined) return exact
    const thread = this.find(hint)
    if (thread?.replyToMessageId === undefined) return thread
    const pending = targets.filter((target) => threadKey(target) === threadKey(thread))
    return pending.length === 1 ? pending[0] : undefined
  }
}
