/**
 * The Discord source: one configured bot, seen through the core contract.
 *
 * It owns three pieces of platform state and nothing else: the gateway session, who it
 * is (recognizing an @ depends on that), and the message ids this process sent (a reply
 * that quotes one of them has to recognize it as its own). Every other decision — whether
 * a message may wake the model, where a reply goes — lives in the core.
 *
 * message and history are implemented because Discord can read both. forward is not:
 * Discord has no merged-forward idea, a message in a channel is just a message, and there
 * is no id holding N other messages that could be expanded.
 *
 * @module @super110/adaptor-discord/source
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
import { DiscordApi, type OutboundFile } from './api.ts'
import { DiscordGateway, type SocketFactory } from './gateway.ts'
import { DISCORD_KIND, historyEntryOf, normalizeMessage, type DiscordSelf } from './normalize.ts'
import type { DiscordChannel, DiscordGuild, DiscordMessage, GatewayReady } from './wire.ts'

/** How many sent-ids to keep, so a reply quoting one of our messages is recognized. */
const SENT_MEMORY = 256
/** The minimum send gap when none is configured: Discord allows roughly 5 messages / 5s per channel. */
const DEFAULT_MIN_SEND_INTERVAL = 1000
/**
 * How many characters one message may carry. Discord's hard limit is 2000 and it rejects
 * the whole message over that, so this leaves room for a difference in how it counts.
 */
const MAX_TEXT_CHARS = 1900
/** How many files one message may carry (Discord caps it at 10). */
const MAX_FILES_PER_MESSAGE = 10
/**
 * How many channels to cache.
 *
 * MESSAGE_CREATE carries only channel_id, so names and types have to be collected from
 * gateway events. Collecting without a bound is a slow leak (one bot can sit in many
 * guilds), so the oldest entry goes once the cap is reached.
 */
const CHANNEL_MEMORY = 2000

export interface DiscordSourceOptions {
  readonly instance: string
  /** The bot token. It appears in the Authorization header and the IDENTIFY frame only. */
  readonly token: string
  readonly apiBaseUrl: string
  readonly gatewayUrl: string
  readonly intents: number
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injected so a fake server can stand in for Discord in tests. */
  readonly fetch?: typeof globalThis.fetch
  /** Injected dialling, so a fake socket can stand in for the gateway in tests. */
  readonly socketFactory?: SocketFactory
}

export class DiscordSource implements Source {
  readonly kind = DISCORD_KIND
  readonly instance: string
  private readonly api: DiscordApi
  private readonly gateway: DiscordGateway
  /** Message ids this process sent, as a ring of the last SENT_MEMORY. */
  private readonly sent: string[] = []
  /** Channels seen on the gateway: MESSAGE_CREATE itself only names channel_id. */
  private readonly channels = new Map<string, DiscordChannel>()
  /** Guild id to name. A channel name only means something next to it, and only GUILD_CREATE has it. */
  private readonly guilds = new Map<string, string>()
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private self: DiscordSelf = { id: '', name: '' }
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0
  /**
   * Whether start() has completed.
   *
   * Delivering before that is always refused: nobody can produce a reply yet, so a
   * delivery arriving that early means something else is wrong — and reporting it beats
   * posting into a channel this instance may no longer own. The core's own source contract
   * suite asserts the same thing.
   */
  private running = false

  constructor(
    private readonly options: DiscordSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.api = new DiscordApi({
      token: options.token,
      baseUrl: options.apiBaseUrl,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    this.gateway = new DiscordGateway({
      url: options.gatewayUrl,
      token: options.token,
      intents: options.intents,
      reconnectDelayMs: options.reconnectDelayMs,
      onDispatch: (event, data) => void this.handleDispatch(event, data),
      onReady: (ready) => this.rememberSelf(ready),
      onError: (error) => {
        this.link = 'down'
        this.detail = error instanceof Error ? error.message : 'gateway failed'
        this.host.log('warn', 'gateway failed', error)
      },
      onState: (state) => {
        if (state === 'closed') this.link = 'down'
        else if (this.self.id === '') this.link = 'connecting'
      },
      ...(options.socketFactory === undefined ? {} : { socketFactory: options.socketFactory }),
    })
  }

  /**
   * Where this bot stands right now.
   *
   * self stays absent until READY: a panel naming an identity it has not confirmed lies
   * exactly when something is wrong.
   */
  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.self.id === '' ? {} : { self: { id: this.self.id, name: this.self.name } }),
      endpoint: this.options.gatewayUrl,
    }
  }

  async start(): Promise<void> {
    this.link = 'connecting'
    this.detail = undefined
    await this.gateway.start()
    this.running = true
    // Still connecting until READY: being connected is not the same as being accepted.
    this.host.log('info', 'discord gateway dialing ' + this.options.gatewayUrl)
  }

  async stop(): Promise<void> {
    this.running = false
    this.gateway.stop()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Put one message into one of this source's own threads.
   *
   * @throws when the thread belongs to another source: a cross-platform reply that lands
   *   instead of failing is far harder to find than one that fails.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(
        'discord/' + this.instance + ': refusing to deliver to a "' + thread.source + '/' + thread.instance + '" thread',
      )
    }
    if (!this.running) throw new Error('discord/' + this.instance + ': source is not running')
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    const chunks = text.trim() === '' ? [] : splitText(text)
    if (chunks.length === 0 && attachments.length === 0) {
      throw new Error('discord: refusing to deliver an empty message')
    }

    const channelId = thread.channelId
    let firstId: string | undefined
    // Text first, then attachments: a reader sees the sentence before the picture it
    // refers to.
    for (const chunk of chunks) {
      const sent = await this.throttle(() => this.api.sendMessage<DiscordMessage>(channelId, { content: chunk }))
      firstId ??= sent.id
      this.rememberSent(sent.id)
      this.outbound.hit()
    }
    for (const batch of batches(attachments, MAX_FILES_PER_MESSAGE)) {
      const files = batch.map(fileOf)
      const sent = await this.throttle(() =>
        this.api.sendMessageWithFiles<DiscordMessage>(channelId, {}, files),
      )
      firstId ??= sent.id
      this.rememberSent(sent.id)
      this.outbound.hit()
    }
    return { thread, ...(firstId === undefined ? {} : { messageId: firstId }) }
  }

  /**
   * Read one message back by id.
   *
   * Discord has the endpoint, so unlike telegram this does not depend on the copy that
   * happened to arrive with the quote: a quote of something said before this process
   * started is still readable.
   *
   * @param thread - the conversation the message belongs to.
   * @param messageId - the message id.
   * @returns the entry, or undefined when the platform will not give it up.
   */
  async message(thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined> {
    const found = await this.api.getMessage<DiscordMessage>(thread.channelId, messageId)
    if (found === undefined) return undefined
    return historyEntryOf(found, this.normalizeOptions())
  }

  /**
   * Read a conversation's recent messages.
   *
   * @param thread - the conversation to read.
   * @param limit - the most messages to return.
   * @returns the entries, oldest first.
   */
  async history(thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]> {
    const found = await this.api.listMessages<DiscordMessage>(thread.channelId, limit)
    return found.map((entry) => historyEntryOf(entry, this.normalizeOptions()))
  }

  private normalizeOptions() {
    return {
      instance: this.instance,
      self: this.self,
      wasSentByUs: (messageId: string): boolean => this.sent.includes(messageId),
    }
  }

  private rememberSelf(ready: GatewayReady): void {
    const display = ready.user.global_name ?? ready.user.username
    this.self = { id: ready.user.id, name: display === undefined || display === null || display === '' ? ready.user.id : display }
    this.link = 'up'
    this.detail = undefined
    this.host.log('info', 'discord gateway ready as ' + this.self.name)
  }

  private async handleDispatch(event: string, data: unknown): Promise<void> {
    this.link = 'up'
    this.detail = undefined
    if (event !== 'MESSAGE_CREATE') {
      // Channel and guild names and types only ever appear in CHANNEL_* / GUILD_CREATE,
      // so record them before handling messages — otherwise the first message is dropped
      // for not knowing what channel it came from.
      this.remember(event, data)
      return
    }
    // Count messages only: the link also pushes READY and friends, and counting those as
    // inbound messages makes the panel's rate forever higher than the truth.
    this.inbound.hit()
    const message = this.enrich(data)
    if (message === undefined) return
    const normalized: InboundEvent | undefined = normalizeMessage(message, this.normalizeOptions())
    if (normalized === undefined) return
    await this.host.ingest(normalized)
  }

  /** Record the channels and guilds the gateway reports. */
  private remember(event: string, data: unknown): void {
    if (typeof data !== 'object' || data === null) return
    if (event === 'CHANNEL_CREATE' || event === 'CHANNEL_UPDATE' || event === 'THREAD_CREATE') {
      this.rememberChannel(data as DiscordChannel)
      return
    }
    if (event !== 'GUILD_CREATE' && event !== 'GUILD_UPDATE') return
    const guild = data as DiscordGuild
    if (guild.name !== undefined && guild.name !== '') this.guilds.set(guild.id, guild.name)
    for (const channel of guild.channels ?? []) this.rememberChannel(channel)
  }

  private rememberChannel(channel: DiscordChannel): void {
    if (this.channels.size >= CHANNEL_MEMORY) {
      const oldest = this.channels.keys().next()
      if (oldest.done !== true) this.channels.delete(oldest.value)
    }
    this.channels.set(channel.id, channel)
  }

  /**
   * Put the cached channel and guild name back onto a message.
   *
   * A real MESSAGE_CREATE carries neither a channel nor a guild object, yet what this
   * channel is and what it is called decides whether the message counts as a group or a
   * DM, and whether a worker report can name the place. It is pasted here rather than
   * looked up inside normalize because the cache belongs to the source (only the source
   * sees gateway events), and normalization should stay a pure function.
   */
  private enrich(data: unknown): DiscordMessage | undefined {
    if (typeof data !== 'object' || data === null) return undefined
    const message = data as DiscordMessage
    const channel = message.channel ?? this.channels.get(message.channel_id)
    const guildId = message.guild_id
    const guildName = guildId === undefined ? undefined : this.guilds.get(guildId)
    const guild =
      message.guild
      ?? (guildId === undefined ? undefined : { id: guildId, ...(guildName === undefined ? {} : { name: guildName }) })
    return {
      ...message,
      ...(channel === undefined ? {} : { channel }),
      ...(guild === undefined ? {} : { guild }),
    }
  }

  /** Record one id we sent, evicting the oldest once the ring is full. */
  private rememberSent(messageId: string): void {
    if (this.sent.length >= SENT_MEMORY) this.sent.shift()
    this.sent.push(messageId)
  }

  /** Serialize sends with a minimum gap: a burst of replies is how a bot gets rate-limited. */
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

/** Turn one outbound attachment into the file description the transport wants. */
function fileOf(attachment: OutboundAttachmentRef): OutboundFile {
  const resolved = typeof attachment === 'string' ? { kind: 'image' as const, path: attachment } : attachment
  const name = resolved.name ?? basename(resolved.path)
  // A URL attachment needs its bytes fetched first: Discord has no fetch-this-for-me
  // parameter.
  if (/^https?:\/\//i.test(resolved.path)) return { kind: 'url', url: resolved.path, name }
  return { kind: 'path', path: resolved.path, name }
}

/** Split into batches of at most size. */
function batches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size))
  return out
}

/**
 * Cut a long reply into messages Discord accepts.
 *
 * Truncating is worse than two messages: the reader loses the end, which is where the
 * conclusion is. Breaks land on a paragraph boundary when one is near, because that is
 * the only place a reader tolerates one.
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
