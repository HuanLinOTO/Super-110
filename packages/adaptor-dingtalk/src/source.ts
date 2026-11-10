/**
 * The DingTalk source: one configured robot, seen through the core contract.
 *
 * It owns three pieces of state and nothing else: the Stream socket, who the
 * robot is (learned from the traffic, not from configuration), and the send
 * throttle. Reading history is not among them — DingTalk publishes no API for
 * pulling a conversation's past messages, so the optional reads of the contract
 * stay unimplemented and the core degrades instead of the adapter pretending.
 *
 * @module @super110/adaptor-dingtalk/source
 */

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
import { DingtalkApi } from './api.ts'
import {
  DINGTALK_KIND,
  normalizeCallback,
  selfOf,
  type DingtalkSelf,
} from './normalize.ts'
import {
  DingtalkStream,
  defaultSocketFactory,
  type DingtalkSocketFactory,
} from './stream.ts'
import type { DingtalkBotMessage, DingtalkFrame } from './wire.ts'

/** Dropped when nothing says otherwise: robot sends are counted per conversation. */
const DEFAULT_MIN_SEND_INTERVAL = 1000
/**
 * Characters per message. `msgParam` is capped at 15000 bytes and a Chinese
 * character costs three of them, so this leaves room for the JSON wrapper.
 */
const MAX_TEXT_CHARS = 4000

/** The one callback topic this adapter subscribes to and understands. */
const BOT_MESSAGE_TOPIC = '/v1.0/im/bot/messages/get'

export interface DingtalkSourceOptions {
  readonly instance: string
  readonly clientId: string
  readonly clientSecret: string
  readonly robotCode: string
  readonly apiBaseUrl: string
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injected so a fake platform can stand in for DingTalk in tests. */
  readonly fetch?: typeof globalThis.fetch
  /** Injected so no test opens a real socket. */
  readonly socketFactory?: DingtalkSocketFactory
}

/** Read one callback frame's `data` field, which is a JSON document inside JSON. */
function bodyOf(data: string | undefined): DingtalkBotMessage | undefined {
  if (data === undefined || data === '') return undefined
  try {
    const parsed = JSON.parse(data) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as DingtalkBotMessage
  } catch {
    return undefined
  }
}

export class DingtalkSource implements Source {
  readonly kind = DINGTALK_KIND
  readonly instance: string
  private readonly api: DingtalkApi
  private readonly stream: DingtalkStream
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private self: DingtalkSelf
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: DingtalkSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.self = { id: '', robotCode: options.robotCode, name: options.robotCode }
    this.api = new DingtalkApi({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      robotCode: options.robotCode,
      baseUrl: options.apiBaseUrl,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    this.stream = new DingtalkStream({
      api: this.api,
      reconnectDelayMs: options.reconnectDelayMs,
      socketFactory: options.socketFactory ?? defaultSocketFactory,
      onFrame: (frame) => this.handleFrame(frame),
      onError: (error) => {
        this.link = 'down'
        this.detail = error instanceof Error ? error.message : 'stream failed'
        this.host.log('warn', 'stream failed', error)
      },
      onLink: (up) => {
        this.link = up ? 'up' : 'down'
        if (up) {
          this.detail = undefined
          this.host.log('info', 'stream connected as ' + this.options.robotCode)
        }
      },
    })
  }

  /**
   * Where this robot stands, and what has moved through it lately.
   *
   * `self` stays absent until a callback has told us who the robot is: a card
   * claiming an id that was never observed is a card that lies exactly when
   * something is wrong.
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
    this.link = 'connecting'
    this.detail = undefined
    await this.stream.start()
  }

  async stop(): Promise<void> {
    await this.stream.stop()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Put one message into one of this source's threads.
   *
   * @throws when the thread belongs to another source — a cross-platform reply
   *   must fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(
        `dingtalk/${this.instance}: refusing to deliver to a "${thread.source}/${thread.instance}" thread`,
      )
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    const chunks = text.trim() === '' ? [] : splitText(text)
    if (chunks.length === 0 && attachments.length === 0) {
      throw new Error('dingtalk: refusing to deliver an empty message')
    }
    // Text first, then pictures, so a reader sees the sentence before the image
    // it refers to.
    for (const chunk of chunks) {
      await this.throttle(() => this.sendText(thread, chunk))
      this.outbound.hit()
    }
    for (const attachment of attachments) {
      await this.throttle(() => this.sendAttachment(thread, attachment))
      this.outbound.hit()
    }
    // No message id is returned: the send APIs answer with a flow key, not with
    // the id of the message they created, and inventing one would be a lie the
    // core might quote back later.
    return { thread }
  }

  private sendText(thread: ThreadRef, text: string): Promise<unknown> {
    return thread.channel === 'group'
      ? this.api.sendGroupText(thread.channelId, text)
      : this.api.sendPrivateText(thread.channelId, text)
  }

  /**
   * Post one attachment.
   *
   * Only pictures by URL are supported, and saying so is the point: DingTalk
   * posts a file by `mediaId`, which means uploading the bytes to a media
   * endpoint first, and a half-done upload path would fail in the middle of a
   * conversation instead of at the edge.
   */
  private async sendAttachment(thread: ThreadRef, attachment: OutboundAttachmentRef): Promise<void> {
    const resolved = typeof attachment === 'string' ? { kind: 'image' as const, path: attachment } : attachment
    if (resolved.kind !== 'image') {
      throw new Error(
        'dingtalk: only pictures can be delivered; a ' + resolved.kind + ' needs a media upload this adapter does not do',
      )
    }
    if (!/^https?:\/\//i.test(resolved.path)) {
      throw new Error(
        'dingtalk: a picture must be a URL DingTalk can fetch; a local path needs a media upload this adapter does not do',
      )
    }
    if (thread.channel === 'group') await this.api.sendGroupImage(thread.channelId, resolved.path)
    else await this.api.sendPrivateImage(thread.channelId, resolved.path)
  }

  /** One callback frame, after the stream has already acked it. */
  private async handleFrame(frame: DingtalkFrame): Promise<void> {
    if (frame.headers?.topic !== BOT_MESSAGE_TOPIC) return
    const body = bodyOf(frame.data)
    if (body === undefined) {
      this.host.log('warn', 'a bot message frame carried no readable body')
      return
    }
    // Counted before anything can drop it: this is what the link carried, not
    // what turned out to be worth answering.
    this.inbound.hit()
    const learned = selfOf(body)
    // Learned before normalizing this very message, so the first callback already
    // knows whose messages are the robot's own.
    if (learned.id !== '' && learned.id !== this.self.id) {
      this.self = {
        id: learned.id,
        robotCode: learned.robotCode === '' ? this.self.robotCode : learned.robotCode,
        name: 'robot:' + learned.id.slice(-6),
      }
    }
    const event: InboundEvent | undefined = normalizeCallback(body, {
      instance: this.instance,
      self: this.self,
    })
    if (event === undefined) return
    await this.host.ingest(event)
  }

  /** Serialize sends with a minimum gap, because the platform counts them per conversation. */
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
 * Cut a long reply into messages DingTalk will accept.
 *
 * A truncated report is worse than two messages: the reader loses the end, which
 * is where the conclusion is. Breaks land on a paragraph boundary when there is
 * one nearby, because that is the only place a reader tolerates one.
 *
 * Written here rather than shared with the other adapters: adapters do not depend
 * on each other, and a shared helper package for fourteen lines would be a package
 * with a version to keep in step.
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
