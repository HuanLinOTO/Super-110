/**
 * The WeCom source: one configured smart bot, seen through the core contract.
 *
 * It owns two pieces of state and nothing else: the long connection, and the
 * send throttle. Both directions ride the same socket, which is the whole point
 * of this transport — no public address, no callback route, no second credential
 * for sending.
 *
 * The optional reads stay unimplemented on purpose: the long connection pushes
 * messages as they happen and offers no way to ask for a conversation's past.
 * The core words that gap; the adapter does not pretend otherwise.
 *
 * @module @super110/adaptor-wecom/source
 */

import { RecentTraffic } from '@super110/core'
import type {
  DeliverReceipt,
  InboundEvent,
  OutboundMessage,
  Source,
  SourceHost,
  SourceStatus,
  ThreadRef,
} from '@super110/core'
import { normalizeCallback, WECOM_KIND, type WecomSelf } from './normalize.ts'
import type { WecomMsgCallbackBody } from './wire.ts'
import { WecomConnection, defaultSocketFactory, type WecomSocketFactory } from './socket.ts'
import {
  CHAT_TYPE_GROUP,
  CHAT_TYPE_SINGLE,
  SEND_MSGTYPE_MARKDOWN,
  type WecomSendBody,
} from './wire.ts'

/** Dropped when nothing says otherwise: WeCom counts robot messages per chat. */
const DEFAULT_MIN_SEND_INTERVAL = 1000
/**
 * Characters per message.
 *
 * The platform refuses the whole frame when a markdown body goes past roughly
 * 4096 characters, so this leaves room for the wrapper and for a reader who
 * counts differently. Anything long enough to matter is turned into a picture by
 * the core long before this.
 */
const MAX_TEXT_CHARS = 4000

export interface WecomSourceOptions {
  readonly instance: string
  /** The bot id the subscribe frame authenticates with. */
  readonly botId: string
  /** The bot secret. Spent once per connection, never logged. */
  readonly botSecret: string
  /** The bot's display name, the only way to recognize a group mention. */
  readonly botName: string
  readonly wsEndpoint: string
  readonly reconnectDelayMs: number
  readonly pingIntervalMs: number
  readonly ackTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injected so no test opens a real socket. */
  readonly socketFactory?: WecomSocketFactory
}

export class WecomSource implements Source {
  readonly kind = WECOM_KIND
  readonly instance: string
  private readonly connection: WecomConnection
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private readonly self: WecomSelf
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: WecomSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.self = { botId: options.botId, name: options.botName === '' ? options.botId : options.botName }
    this.connection = new WecomConnection({
      endpoint: options.wsEndpoint,
      botId: options.botId,
      botSecret: options.botSecret,
      reconnectDelayMs: options.reconnectDelayMs,
      pingIntervalMs: options.pingIntervalMs,
      ackTimeoutMs: options.ackTimeoutMs,
      socketFactory: options.socketFactory ?? defaultSocketFactory,
      onMessage: (body) => this.handleMessage(body),
      onError: (error) => {
        this.detail = error instanceof Error ? error.message : 'the long connection failed'
        this.host.log('warn', 'long connection problem', error)
      },
      onLink: (up) => {
        this.link = up ? 'up' : 'down'
        if (up) {
          this.detail = undefined
          this.host.log('info', 'long connection subscribed as ' + this.options.botId)
        }
      },
    })
    if (options.botName === '') {
      // Said once, at construction: a group message carries no mention list, so
      // without the display name nothing in a group can be recognized as
      // addressed to this bot — a silent "it never answers in groups" is worse
      // than a line in the log that explains why.
      this.host.log('warn', 'botName is empty; a group message will never count as addressing this bot')
    }
  }

  /**
   * Where this bot stands, and what has moved through it lately.
   *
   * `self` is reported from configuration rather than from observation: the bot
   * id in the config is the identity the subscribe frame proves, so unlike a
   * platform that only reveals the bot on the wire, there is nothing here that
   * could disagree.
   */
  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      self: { id: this.self.botId, name: this.self.name },
      endpoint: this.options.wsEndpoint,
    }
  }

  async start(): Promise<void> {
    this.link = 'connecting'
    this.detail = undefined
    await this.connection.start()
  }

  async stop(): Promise<void> {
    await this.connection.stop()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Put one message into one of this source's own threads.
   *
   * @throws when the thread belongs to another source — a cross-platform reply
   *   must fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(
        `wecom/${this.instance}: refusing to deliver to a "${thread.source}/${thread.instance}" thread`,
      )
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    const chunks = text.trim() === '' ? [] : splitText(text)
    if (chunks.length === 0 && attachments.length === 0) {
      throw new Error('wecom: refusing to deliver an empty message')
    }
    if (attachments.length > 0) {
      // Refused before anything is sent, not after the text half: a message that
      // arrives without the picture it talks about reads as a mistake, and a
      // half-done upload path would fail in the middle of a conversation instead
      // of at its edge.
      throw new Error(
        'wecom: attachments need an upload this adapter does not do (aibot_upload_media_* is a three-step handshake); send the path as text instead',
      )
    }
    const chatType = thread.channel === 'group' ? CHAT_TYPE_GROUP : CHAT_TYPE_SINGLE
    for (const chunk of chunks) {
      const body: WecomSendBody = {
        chatid: thread.channelId,
        chat_type: chatType,
        msgtype: SEND_MSGTYPE_MARKDOWN,
        markdown: { content: chunk },
      }
      await this.throttle(() => this.connection.send('aibot_send_msg', body))
      this.outbound.hit()
    }
    // No message id is returned: the platform's ack names the frame it accepted,
    // not the message it created, and inventing one would be a lie the core might
    // quote back later.
    return { thread }
  }

  // `message`, `history` and `forward` are deliberately absent: the long
  // connection pushes what people say and offers no way to ask for anything
  // older. Implementing one would mean guessing an API that this transport does
  // not have, and the core already words the gap.

  /** One person's message, already parsed out of its frame. */
  private async handleMessage(body: WecomMsgCallbackBody): Promise<void> {
    // Counted before anything can drop it: this is what the link carried, not
    // what turned out to be worth answering.
    this.inbound.hit()
    const event: InboundEvent | undefined = normalizeCallback(body, {
      instance: this.instance,
      self: this.self,
      botName: this.options.botName,
    })
    if (event === undefined) return
    await this.host.ingest(event)
  }

  /** Serialize sends with a minimum gap, because the platform counts them per chat. */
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
 * Cut a long reply into messages the platform accepts.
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
