/**
 * The Slack source: one configured bot, seen through the core contract.
 *
 * It owns three pieces of platform state and nothing else: the Socket Mode
 * connection, who it is (needed both to tell whether a sentence is calling it and
 * to avoid treating its own messages as new questions), and the outbound throttle
 * chain.
 *
 * @module @super110/adaptor-slack/source
 */

import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { RecentTraffic } from '@super110/core'
import type {
  DeliverReceipt,
  HistoryEntry,
  InboundEvent,
  OutboundAttachmentRef,
  OutboundMessage,
  Source,
  SourceHost,
  SourceStatus,
  ThreadRef,
  Trigger,
} from '@super110/core'
import { SlackApi } from './api.ts'
import { historyEntryOf, isNewMessage, normalizeEvent, SLACK_KIND, type SlackSelf } from './normalize.ts'
import { SlackSocketClient, type SocketFactory } from './socket.ts'
import type { SlackEventsApi, SlackMessageEvent } from './wire.ts'

/**
 * Characters per message.
 *
 * Slack's documented ceiling is far higher, but clients start folding a message
 * around four thousand characters. The split below is a safety net for the
 * platform's own rendering, not a ceiling this bot puts on what anybody says.
 */
const MAX_TEXT_CHARS = 4000
/** Send gap when unconfigured: Slack rate-limits per channel at roughly one per second. */
const DEFAULT_MIN_SEND_INTERVAL = 1000
/** Most messages one history read returns; 100 is Slack's own ceiling. */
const MAX_HISTORY = 100
/**
 * How many outbound stamps are kept to recognize a thread reply.
 *
 * Bounded because a bot that runs for months posts without limit, and an
 * unbounded set of ts values is a slow leak in a process that never restarts.
 */
const MAX_REMEMBERED_SENT = 512

export interface SlackSourceOptions {
  readonly instance: string
  /** xoxb- token: sending, history and uploads all use it. */
  readonly botToken: string
  /** xapp- token: used only to trade for the Socket Mode wss address. */
  readonly appToken: string
  readonly apiBaseUrl: string
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injection point: a fake Web API for tests. */
  readonly fetch?: typeof globalThis.fetch
  /** Injection point: a fake socket for tests. */
  readonly socketFactory?: SocketFactory
}

export class SlackSource implements Source {
  readonly kind = SLACK_KIND
  readonly instance: string
  /** The layer for the Web API (bot token). */
  private readonly api: SlackApi
  private readonly socket: SlackSocketClient
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private self: SlackSelf = { id: '', botId: '', name: '' }
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  /**
   * Stamps of messages this process posted, newest last.
   *
   * The only evidence that a thread reply is answering the bot rather than the
   * person who opened the thread: Slack hands a reply its root's `ts` and
   * nothing about who wrote it.
   */
  private readonly sent = new Set<string>()
  /** Outbound serialization: Slack rate-limits per channel, two at once is a rejected send. */
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: SlackSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    const shared = {
      baseUrl: options.apiBaseUrl,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    }
    this.api = new SlackApi({ token: options.botToken, ...shared })
    this.socket = new SlackSocketClient({
      // Trading for the wss address needs the app token: that is Socket Mode's own
      // credential, and the bot token cannot buy it.
      api: new SlackApi({ token: options.appToken, ...shared }),
      reconnectDelayMs: options.reconnectDelayMs,
      onEvent: (envelope) => this.handleEnvelope(envelope),
      onError: (error) => {
        this.detail = error instanceof Error ? error.message : 'socket failed'
        this.host.log('warn', 'socket mode failed', error)
      },
      onLink: (link) => {
        this.link = link
        if (link === 'up') this.detail = undefined
      },
      ...(options.socketFactory === undefined ? {} : { socketFactory: options.socketFactory }),
    })
  }

  /**
   * Where this source stands right now.
   *
   * `self` stays absent until `auth.test` answers: a card claiming an identity it
   * has not confirmed is a card that lies exactly when something is wrong. The
   * endpoint reports `socket-mode` rather than the wss address, because that
   * address is a one-shot credential and writing it to a panel would be leaking it.
   */
  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.self.id === '' ? {} : { self: { id: this.self.id, name: this.self.name } }),
      endpoint: 'socket-mode',
    }
  }

  async start(): Promise<void> {
    await this.loadSelf()
    this.detail = undefined
    await this.socket.start()
    this.link = this.socket.isConnected ? 'up' : 'connecting'
    this.host.log('info', 'socket mode up as ' + this.self.name)
  }

  async stop(): Promise<void> {
    await this.socket.stop()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Deliver one message into one of this source's threads.
   *
   * @throws when the thread belongs to another source — a cross-platform reply must
   *   fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(`slack/${this.instance}: refusing to deliver to a "${thread.source}/${thread.instance}" thread`)
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    const chunks = text.trim() === '' ? [] : splitText(text)
    if (chunks.length === 0 && attachments.length === 0) {
      throw new Error('slack: refusing to deliver an empty message')
    }

    let firstId: string | undefined
    // Text first, files after: the reader sees the sentence before the picture it
    // refers to.
    for (const chunk of chunks) {
      const posted = await this.throttle(() => this.api.postMessage({ channel: thread.channelId, text: chunk }))
      firstId ??= posted.ts
      this.rememberSent(posted.ts)
      this.outbound.hit()
    }
    for (const attachment of attachments) {
      const posted = await this.throttle(() => this.sendAttachment(thread.channelId, attachment))
      firstId ??= posted
      this.rememberSent(posted)
      this.outbound.hit()
    }
    return { thread, ...(firstId === undefined ? {} : { messageId: firstId }) }
  }

  /**
   * Whether this message is calling the bot.
   *
   * Slack gives a thread reply the root's `ts` and nothing else about who wrote
   * that root, so "somebody answered the bot" is decidable only against what this
   * process posted — state that does not exist while normalizing. That is the
   * whole reason the question lives on the source instead of in the core.
   *
   * @param trigger - the admitted event.
   * @returns whether a person is talking to the bot.
   */
  admits(trigger: Trigger): boolean {
    if (trigger.addressed) return true
    const parent = trigger.replyTo
    return parent !== undefined && this.sent.has(parent)
  }

  /** Remember one outbound stamp, evicting the oldest once the bound is reached. */
  private rememberSent(ts: string | undefined): void {
    if (ts === undefined || ts === '') return
    this.sent.add(ts)
    while (this.sent.size > MAX_REMEMBERED_SENT) {
      const oldest = this.sent.values().next()
      if (oldest.done === true) break
      this.sent.delete(oldest.value)
    }
  }

  /**
   * Read one message back by id.
   *
   * Slack keeps history indexed by channel, but `latest`/`oldest` pin one exact ts,
   * so a single message really is readable — unlike Telegram, which only has the
   * copy saved when the quote arrived.
   *
   * @param thread - the conversation the message belongs to.
   * @param messageId - the message's ts.
   * @returns the message, or undefined when it cannot be read.
   */
  async message(thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined> {
    if (!this.owns(thread)) return undefined
    try {
      const result = await this.api.history({
        channel: thread.channelId,
        latest: messageId,
        oldest: messageId,
        inclusive: true,
        limit: 1,
      })
      const found = (result.messages ?? []).find((entry) => entry.ts === messageId)
      return found === undefined ? undefined : historyEntryOf(found)
    } catch (error) {
      // Failing to read is not a fault: it may be a missing scope, or a message that
      // was deleted. Answering "cannot read" beats throwing.
      this.host.log('info', 'could not read message ' + messageId, error)
      return undefined
    }
  }

  /**
   * Read the last few messages of one conversation.
   *
   * People ask in the middle of a conversation: "this one" only means something
   * next to the previous sentence. Ambient traffic is dropped before it reaches the
   * model, so that lead-up can only be fetched once somebody actually speaks.
   *
   * @param thread - the conversation to read.
   * @param limit - the most messages to return.
   * @returns messages oldest first; empty when the platform will not say.
   */
  async history(thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]> {
    if (!this.owns(thread)) return []
    const want = Math.max(1, Math.min(Math.floor(limit), MAX_HISTORY))
    try {
      const result = await this.api.history({ channel: thread.channelId, limit: want })
      // Slack answers newest first; the contract wants oldest first.
      return (result.messages ?? [])
        .filter((entry) => isNewMessage(entry))
        .map((entry) => historyEntryOf(entry))
        .reverse()
    } catch (error) {
      this.host.log('info', 'could not read history of ' + thread.channelId, error)
      return []
    }
  }

  /** Whether this thread belongs to this source. */
  private owns(thread: ThreadRef): boolean {
    return thread.source === this.kind && thread.instance === this.instance
  }

  /** Ask Slack who we are. When it will not say, stay nameless rather than guess. */
  private async loadSelf(): Promise<void> {
    try {
      const me = await this.api.identity()
      if (me.user_id === undefined || me.user_id === '') {
        this.host.log('warn', 'auth.test answered without a user id; an @-mention will not be recognized')
        return
      }
      const username = me.user ?? ''
      this.self = {
        id: me.user_id,
        botId: me.bot_id ?? '',
        name: username === '' ? me.user_id : '@' + username,
      }
    } catch (error) {
      this.host.log('warn', 'auth.test failed; an @-mention will not be recognized until it succeeds', error)
    }
  }

  /** One event frame: count it, normalize it, report it. */
  private async handleEnvelope(envelope: SlackEventsApi): Promise<void> {
    const event: SlackMessageEvent | undefined = envelope.payload?.event
    if (event === undefined) return
    // Counted before normalizing: this records what the link actually carried, not
    // what was worth answering.
    this.inbound.hit()
    const normalized: InboundEvent | undefined = normalizeEvent(event, {
      instance: this.instance,
      self: this.self,
    })
    if (normalized === undefined) return
    await this.host.ingest(normalized)
  }

  /**
   * Send one attachment.
   *
   * A local path goes through Slack's current three-step upload (ask for an address
   * → POST the bytes → attach it to the channel). A URL is simply posted as a
   * message and left for Slack to unfurl: `chat.postMessage` has no "attach by
   * address", and faking one would only make people believe a file went out.
   *
   * @returns the ts of the message this attachment became (the upload API returns
   *   none, so it is undefined).
   */
  private async sendAttachment(channelId: string, attachment: OutboundAttachmentRef): Promise<string | undefined> {
    const resolved = typeof attachment === 'string' ? { kind: 'image' as const, path: attachment } : attachment
    if (/^https?:\/\//i.test(resolved.path)) {
      const posted = await this.api.postMessage({ channel: channelId, text: resolved.path })
      return posted.ts
    }
    const bytes = await readFile(resolved.path)
    const name = resolved.name ?? basename(resolved.path)
    const ticket = await this.api.uploadTicket(name, bytes.byteLength)
    if (ticket.upload_url === undefined || ticket.file_id === undefined) {
      throw new Error('slack: files.getUploadURLExternal answered without an upload url')
    }
    await this.api.upload(ticket.upload_url, new Uint8Array(bytes))
    await this.api.completeUpload(ticket.file_id, channelId, undefined)
    return undefined
  }

  /** Serialize sends, keeping at least minSendIntervalMs between two of them. */
  private throttle<T>(run: () => Promise<T>): Promise<T> {
    const minInterval = this.options.minSendIntervalMs ?? DEFAULT_MIN_SEND_INTERVAL
    const result = this.sendChain.then(async () => {
      const wait = this.lastSendAt + minInterval - Date.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      try {
        return await run()
      } finally {
        this.lastSendAt = Date.now()
      }
    })
    this.sendChain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

/**
 * Cut a long reply into pieces Slack will accept.
 *
 * Truncating is worse than two messages: the reader loses the end, and the
 * conclusion is at the end. Breaks land on a paragraph boundary when there is one
 * nearby, because that is the only place a reader tolerates one.
 *
 * @param text - the whole reply.
 * @returns the chunks, in order.
 */
export function splitText(text: string): string[] {
  if (text === '') return []
  if (text.length <= MAX_TEXT_CHARS) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > MAX_TEXT_CHARS) {
    const window = rest.slice(0, MAX_TEXT_CHARS)
    const newline = window.lastIndexOf('\n')
    const at = newline > MAX_TEXT_CHARS / 2 ? newline : MAX_TEXT_CHARS
    out.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\n+/, '')
  }
  if (rest !== '') out.push(rest)
  return out
}
