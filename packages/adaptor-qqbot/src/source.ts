/**
 * The QQ source: one configured bot, seen through the core contract.
 *
 * It owns four pieces of platform state and nothing else: the gateway link, who it
 * is (READY says so), the last message each conversation brought it (a reply within
 * five minutes may answer that message directly, which is the only way to stay
 * inside the platform's passive-reply budget), and which conversation ids are
 * guild channels rather than groups — the two look identical to the core, but they
 * are sent through different endpoints.
 *
 * @module @super110/adaptor-qqbot/source
 */

import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { RecentTraffic } from '@super110/core'
import type {
  DeliverReceipt,
  InboundEvent,
  OutboundAttachmentRef,
  OutboundMessage,
  Source,
  SourceHost,
  SourceStatus,
  ThreadRef,
} from '@super110/core'
import { FileType, QqbotApi, QqbotError, type SendTarget } from './api.ts'
import { QqbotGateway, type SocketFactory } from './gateway.ts'
import { normalizeDispatch, QQBOT_KIND, type QqbotSelf } from './normalize.ts'
import type { GatewayReady } from './wire.ts'

/**
 * How long a message may be answered passively.
 *
 * The platform documents five minutes per triggering message; after that a reply
 * is an *active* message, which is rate-limited per bot and per group per day. So
 * the window is tracked rather than assumed.
 */
const PASSIVE_WINDOW_MS = 5 * 60_000

/** Replies allowed against one triggering message, per the platform. */
const MAX_PASSIVE_REPLIES = 5

/** Uploads above this size cannot be posted as base64 data. */
const MAX_INLINE_UPLOAD_BYTES = 5 * 1024 * 1024

/** How many channel ids to remember for endpoint routing. */
const CHANNEL_MEMORY = 256

/** Dropped when nothing says otherwise: passive replies are limited, active ones more so. */
const DEFAULT_MIN_SEND_INTERVAL = 1000

/** The last message one conversation brought us, and how many replies it has had. */
interface LastInbound {
  readonly msgId: string
  readonly at: number
  seq: number
}

export interface QqbotSourceOptions {
  readonly instance: string
  /** Robot AppID. */
  readonly appId: string
  /** Robot AppSecret; posted to the token endpoint and nowhere else. */
  readonly clientSecret: string
  readonly apiBaseUrl: string
  readonly gatewayUrl: string
  readonly intents: number
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injected so a fake platform can stand in for QQ in tests. */
  readonly fetch?: typeof globalThis.fetch
  /** Injected so tests can open a fake socket instead of dialling the platform. */
  readonly socketFactory?: SocketFactory
  /** Injected so a test can age the passive window without waiting five minutes. */
  readonly now?: () => number
}

export class QqbotSource implements Source {
  readonly kind = QQBOT_KIND
  readonly instance: string
  private readonly api: QqbotApi
  private readonly gateway: QqbotGateway
  private readonly now: () => number
  /** Keyed by `channel:channelId`, because a message id is only unique per conversation. */
  private readonly lastInbound = new Map<string, LastInbound>()
  /** Conversation ids that turned out to be guild channels. */
  private readonly channelIds = new Set<string>()
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private self: QqbotSelf = { id: '', name: '' }
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: QqbotSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.now = options.now ?? Date.now
    this.api = new QqbotApi({
      appId: options.appId,
      clientSecret: options.clientSecret,
      apiBaseUrl: options.apiBaseUrl,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    this.gateway = new QqbotGateway({
      url: options.gatewayUrl,
      intents: options.intents,
      reconnectDelayMs: options.reconnectDelayMs,
      // A provider rather than a string: the token lives two hours, and a redial
      // an hour from now needs one that still works.
      tokenProvider: () => this.api.accessToken(),
      onDispatch: (event, data) => {
        void this.handleDispatch(event, data)
      },
      onReady: (ready) => {
        this.learnSelf(ready)
      },
      onError: (error) => {
        this.link = 'down'
        this.detail = error instanceof Error ? error.message : 'gateway failed'
        this.host.log('warn', 'gateway failed', error)
      },
      onState: (state) => {
        if (state === 'open') {
          this.link = 'up'
          this.detail = undefined
        } else if (state === 'closed') {
          this.link = 'down'
        } else {
          this.link = 'connecting'
        }
      },
      ...(options.socketFactory === undefined ? {} : { socketFactory: options.socketFactory }),
    })
  }

  /**
   * Where this bot stands, and what has moved through it lately.
   *
   * `self` stays absent until READY has said who this connection is signed in as: a
   * card claiming an id it has not confirmed is a card that lies exactly when
   * something is wrong.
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
    await this.gateway.start()
    this.host.log('info', 'connected to ' + this.options.gatewayUrl)
  }

  async stop(): Promise<void> {
    this.gateway.stop()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Deliver one message into one of this source's conversations.
   *
   * Text first, then attachments, so a reader sees the sentence before the picture
   * it refers to. Everything sent in the same breath answers the message that woke
   * the bot, which is what keeps the bot inside its passive-reply budget; once that
   * budget is spent the next send goes out as an active message instead of failing.
   *
   * @throws when the thread belongs to another source — a cross-platform reply must
   *   fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(`qqbot/${this.instance}: refusing to deliver to a "${thread.source}/${thread.instance}" thread`)
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    if (text.trim() === '' && attachments.length === 0) {
      throw new Error('qqbot: refusing to deliver an empty message')
    }
    const target = this.targetOf(thread)
    let firstId: string | undefined
    if (text.trim() !== '') {
      const reply = this.passiveFor(thread)
      const sent = await this.throttle(() => this.api.sendText(target, text, reply))
      firstId ??= sent
      this.outbound.hit()
    }
    for (const attachment of attachments) {
      const sent = await this.throttle(() => this.sendAttachment(target, thread, attachment))
      firstId ??= sent
      this.outbound.hit()
    }
    return { thread, ...(firstId === undefined || firstId === '' ? {} : { messageId: firstId }) }
  }

  // No message() or history(): the QQ bot API exposes no way to read one message by
  // id, and no way to read a conversation's past. A quote therefore arrives as an
  // index in `message_scene.ext`, not as an id this process could resolve, and a
  // conversation lead-up cannot be fetched at all. The kernel says both out loud
  // instead of this class inventing an answer.

  /** Take note of who READY says this connection is signed in as. */
  private learnSelf(ready: GatewayReady): void {
    const user = ready.user
    if (user === undefined) return
    const id = user.id ?? ''
    if (id === '') return
    this.self = { id, name: user.username === undefined || user.username === '' ? 'qqbot' : user.username }
  }

  private async handleDispatch(event: string, data: unknown): Promise<void> {
    // READY and RESUMED are handshakes, not traffic: counting them would make a
    // freshly connected bot report two messages a minute that nobody sent.
    if (event === 'READY' || event === 'RESUMED') return
    // Counted before anything can drop it: this is what the link carried, not what
    // was worth answering.
    this.inbound.hit()
    this.link = 'up'
    this.detail = undefined
    const message = (typeof data === 'object' && data !== null ? data : {}) as {
      readonly id?: unknown
      readonly group_openid?: unknown
      readonly channel_id?: unknown
      readonly author?: { readonly user_openid?: unknown }
    }
    const msgId = typeof message.id === 'string' ? message.id : ''
    if (typeof message.channel_id === 'string') this.rememberChannel(message.channel_id)
    const threadKey = this.threadKeyOf(message)
    if (msgId !== '' && threadKey !== undefined) {
      // Kept before the admission decision: a passive reply is a property of the
      // message that arrived, whether or not the message was worth answering.
      this.lastInbound.set(threadKey, { msgId, at: this.now(), seq: 0 })
      if (this.lastInbound.size > 512) {
        const oldest = this.lastInbound.keys().next()
        if (oldest.done !== true) this.lastInbound.delete(oldest.value)
      }
    }
    const normalized: InboundEvent | undefined = normalizeDispatch(event, data, {
      instance: this.instance,
      self: this.self,
    })
    if (normalized === undefined) return
    await this.host.ingest(normalized)
  }

  /**
   * Which conversation one raw event belongs to, before it is normalized.
   *
   * The passive-reply bookkeeping has to run for events the core will drop as
   * ambient too: the next message in that conversation may well be the one that
   * wakes the bot, and answering it still needs this message's id only if it *is*
   * this message. Keeping the map keyed the same way the normalized thread is keeps
   * the two in agreement.
   */
  private threadKeyOf(message: { readonly group_openid?: unknown; readonly channel_id?: unknown; readonly author?: { readonly user_openid?: unknown } }): string | undefined {
    if (typeof message.group_openid === 'string' && message.group_openid !== '') {
      return 'group:' + message.group_openid
    }
    if (typeof message.channel_id === 'string' && message.channel_id !== '') {
      return 'group:' + message.channel_id
    }
    const openid = message.author?.user_openid
    return typeof openid === 'string' && openid !== '' ? 'private:' + openid : undefined
  }

  /** Remember one id as a guild channel, evicting the oldest once the bound is reached. */
  private rememberChannel(channelId: string): void {
    if (this.channelIds.has(channelId)) return
    if (this.channelIds.size >= CHANNEL_MEMORY) {
      const oldest = this.channelIds.values().next()
      if (oldest.done !== true) this.channelIds.delete(oldest.value)
    }
    this.channelIds.add(channelId)
  }

  /** Which endpoint family one thread addresses. */
  private targetOf(thread: ThreadRef): SendTarget {
    if (thread.channel === 'private') return { kind: 'private', id: thread.channelId }
    // A group thread here may be a QQ group or a guild channel: the core has two
    // channel kinds and cannot tell them apart, so the ids seen in this process do.
    return this.channelIds.has(thread.channelId)
      ? { kind: 'channel', id: thread.channelId }
      : { kind: 'group', id: thread.channelId }
  }

  /**
   * The passive-reply context for one thread, when there is one.
   *
   * Returns undefined once the window has passed or the budget is spent, which is
   * the platform's own rule: the send then goes out as an active message rather
   * than being refused. A refusal would leave the person with no answer at all.
   */
  private passiveFor(thread: ThreadRef): { msgId: string; seq: number } | undefined {
    const entry = this.lastInbound.get(thread.channel + ':' + thread.channelId)
    if (entry === undefined) return undefined
    if (this.now() - entry.at > PASSIVE_WINDOW_MS) return undefined
    if (entry.seq >= MAX_PASSIVE_REPLIES) return undefined
    entry.seq += 1
    return { msgId: entry.msgId, seq: entry.seq }
  }

  /** Upload one attachment and send it, in that order: a media message names an upload. */
  private async sendAttachment(target: SendTarget, thread: ThreadRef, attachment: OutboundAttachmentRef): Promise<string> {
    const resolved = typeof attachment === 'string' ? { kind: 'image' as const, path: attachment } : attachment
    const name = resolved.name ?? basename(resolved.path)
    const fileType = resolved.kind === 'image' ? FileType.IMAGE : FileType.FILE
    let fileInfo: string
    if (/^https?:\/\//i.test(resolved.path)) {
      // The platform downloads it itself; there is no size to police here.
      fileInfo = await this.api.upload(target, { fileType, name, url: resolved.path })
    } else {
      const bytes = new Uint8Array(await readFile(resolved.path))
      if (bytes.length > MAX_INLINE_UPLOAD_BYTES) {
        throw new QqbotError(
          'upload',
          0,
          'the file is ' + String(bytes.length) + ' bytes and this adapter posts at most ' + String(MAX_INLINE_UPLOAD_BYTES) + ' inline',
        )
      }
      fileInfo = await this.api.upload(target, { fileType, name, data: bytes })
    }
    return this.api.sendMedia(target, fileInfo, this.passiveFor(thread))
  }

  /** Serialize sends with a minimum gap, because the platform counts them per bot. */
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
