/**
 * The Telegram source: one configured bot, seen through the core contract.
 *
 * It owns three pieces of platform state and nothing else: the long-poll loop,
 * who it is (an @ has to be recognized), and the messages people quoted. That
 * last one is not a cache — Telegram offers no way to read a message back by id,
 * so the copy that arrived attached to the reply is the only copy this process
 * will ever have.
 *
 * @module @super110/adaptor-telegram/source
 */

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
} from '@super110/core'
import { TelegramApi, type TelegramUpload } from './api.ts'
import { historyEntryOf, nameOf, normalizeUpdate, TELEGRAM_KIND, type TelegramSelf } from './normalize.ts'
import { TelegramPoller } from './poller.ts'
import type { TelegramMessage, TelegramUpdate, TelegramUser } from './wire.ts'

/** How many quoted messages to remember for a worker that asks what was quoted. */
const QUOTE_MEMORY = 256
/** Dropped when nothing says otherwise: Telegram takes about 20 messages a minute per group. */
const DEFAULT_MIN_SEND_INTERVAL = 1000
/**
 * Characters per message. Telegram's own limit is 4096 and it refuses the whole
 * message over it, so this leaves room for the platform counting differently.
 */
const MAX_TEXT_CHARS = 4000

export interface TelegramSourceOptions {
  readonly instance: string
  /** Bot token. Lives in the request URL and nowhere else. */
  readonly token: string
  readonly apiBaseUrl: string
  readonly pollTimeoutSec: number
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injected so a fake Bot API server can stand in for Telegram in tests. */
  readonly fetch?: typeof globalThis.fetch
}

export class TelegramSource implements Source {
  readonly kind = TELEGRAM_KIND
  readonly instance: string
  private readonly api: TelegramApi
  private readonly poller: TelegramPoller
  /** Keyed by `chat:message`, because Telegram message ids are only unique per chat. */
  private readonly quotes = new Map<string, HistoryEntry>()
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private self: TelegramSelf = { id: '', username: '', name: '' }
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: TelegramSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.api = new TelegramApi({
      token: options.token,
      baseUrl: options.apiBaseUrl,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    this.poller = new TelegramPoller({
      api: this.api,
      pollTimeoutSec: options.pollTimeoutSec,
      reconnectDelayMs: options.reconnectDelayMs,
      requestTimeoutMs: options.requestTimeoutMs,
      onUpdate: (update) => this.handleUpdate(update),
      onError: (error) => {
        this.link = 'down'
        this.detail = error instanceof Error ? error.message : 'polling failed'
        this.host.log('warn', 'polling failed', error)
      },
    })
  }

  /**
   * Where this bot stands, and what has moved through it lately.
   *
   * `self` stays absent until `getMe` answers: a card claiming an id it has not
   * confirmed is a card that lies exactly when something is wrong.
   */
  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.self.id === '' ? {} : { self: { id: this.self.id, name: this.self.name } }),
      endpoint: this.options.apiBaseUrl,
    }
  }

  async start(): Promise<void> {
    await this.loadSelf()
    this.link = 'connecting'
    this.detail = undefined
    await this.poller.start()
    this.link = 'up'
    this.host.log('info', 'polling ' + this.options.apiBaseUrl + ' as ' + this.self.name)
  }

  async stop(): Promise<void> {
    await this.poller.stop()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Deliver one message into one of this source's threads.
   *
   * @throws when the thread belongs to another source — a cross-platform reply
   *   must fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(`telegram/${this.instance}: refusing to deliver to a "${thread.source}/${thread.instance}" thread`)
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    const chunks = text.trim() === '' ? [] : splitText(text)
    if (chunks.length === 0 && attachments.length === 0) {
      throw new Error('telegram: refusing to deliver an empty message')
    }

    const chatId = thread.channelId
    let firstId: string | undefined
    // Text first, then attachments, so a reader sees the sentence before the
    // picture it refers to.
    for (const chunk of chunks) {
      const sent = await this.throttle(() => this.api.call<TelegramMessage>('sendMessage', { chat_id: chatId, text: chunk }))
      firstId ??= String(sent.message_id)
      this.outbound.hit()
    }
    for (const attachment of attachments) {
      const sent = await this.throttle(() => this.sendAttachment(chatId, attachment))
      firstId ??= String(sent.message_id)
      this.outbound.hit()
    }
    return { thread, ...(firstId === undefined ? {} : { messageId: firstId }) }
  }

  /**
   * Read one message back by id.
   *
   * Telegram has no method for this, so the answer comes from what arrived
   * quoted. A quote of something said before this process started is
   * unreadable, and saying so is better than inventing words.
   *
   * @param thread - the conversation the message belongs to.
   * @param messageId - id from the reply the person wrote.
   * @returns the message, or undefined when this process never saw it.
   */
  async message(thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined> {
    return this.quotes.get(thread.channelId + ':' + messageId)
  }

  /** Ask Telegram who we are. A refusal leaves the bot unnamed rather than guessed. */
  private async loadSelf(): Promise<void> {
    try {
      const me = await this.api.call<TelegramUser>('getMe', {})
      const username = me.username ?? ''
      this.self = { id: String(me.id), username, name: username === '' ? nameOf(me) : '@' + username }
    } catch (error) {
      this.host.log('warn', 'getMe failed; an @ by username will not be recognized until it succeeds', error)
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    // Counted before anything can drop it: this is what the link carried, not
    // what was worth answering.
    this.inbound.hit()
    this.link = 'up'
    this.detail = undefined
    // Kept before the admission decision: a quote inside a message that turns out
    // to be ambient is still the only copy of that message there will ever be.
    this.rememberQuote(update.message)
    const normalized: InboundEvent | undefined = normalizeUpdate(update, { instance: this.instance, self: this.self })
    if (normalized === undefined) return
    await this.host.ingest(normalized)
  }

  /** Keep one quoted message readable, evicting the oldest once the bound is reached. */
  private rememberQuote(message: TelegramMessage | undefined): void {
    const quoted = message?.reply_to_message
    if (message === undefined || quoted === undefined) return
    const key = String(message.chat.id) + ':' + String(quoted.message_id)
    if (this.quotes.size >= QUOTE_MEMORY) {
      const oldest = this.quotes.keys().next()
      if (oldest.done !== true) this.quotes.delete(oldest.value)
    }
    this.quotes.set(key, historyEntryOf(quoted))
  }

  /** Send one attachment, uploading the bytes only when there is a local file. */
  private async sendAttachment(chatId: string, attachment: OutboundAttachmentRef): Promise<TelegramMessage> {
    const resolved = typeof attachment === 'string' ? { kind: 'image' as const, path: attachment } : attachment
    const image = resolved.kind === 'image'
    const method = image ? 'sendPhoto' : 'sendDocument'
    const field = image ? 'photo' : 'document'
    // A URL goes in the JSON parameter and Telegram fetches it itself; only a
    // local path needs the bytes to travel with the request.
    if (/^https?:\/\//i.test(resolved.path)) {
      return this.api.call<TelegramMessage>(method, { chat_id: chatId, [field]: resolved.path })
    }
    const file: TelegramUpload = { field, path: resolved.path, name: resolved.name ?? basename(resolved.path) }
    return this.api.upload<TelegramMessage>(method, { chat_id: chatId }, file)
  }

  /** Serialize sends with a minimum gap, because Telegram drops bursts. */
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
 * Cut a long reply into messages Telegram will accept.
 *
 * A truncated report is worse than two messages: the reader loses the end, which
 * is where the conclusion is. Breaks land on a paragraph boundary when there is
 * one nearby, because that is the only place a reader tolerates one.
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
