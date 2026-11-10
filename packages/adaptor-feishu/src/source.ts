/**
 * The Feishu source: one configured app, seen through the core contract.
 *
 * It owns three pieces of platform state and nothing else: the callback
 * endpoint, who the bot is (an @ names it by `open_id`, and nothing else in the
 * payload does), and a short memory of messages it has seen — its own sent ones
 * so a quote of itself counts as addressing it, and recently received ones so a
 * quote can be read back without a round trip.
 *
 * @module @super110/adaptor-feishu/source
 */

import { RecentTraffic } from '@super110/core'
import type {
  DeliverReceipt,
  HistoryEntry,
  OutboundAttachment,
  OutboundAttachmentRef,
  OutboundMessage,
  Source,
  SourceHost,
  SourceStatus,
  ThreadRef,
} from '@super110/core'
import { FeishuApi, nameOfUrl } from './api.ts'
import { createCallbackHandler, nodeListener, type FeishuListener } from './callback.ts'
import { FeishuInbound } from './inbound.ts'
import { FEISHU_KIND, historyEntryOf, type FeishuSelf } from './normalize.ts'
import { sdkConnectionFactory, type LongConnection, type LongConnectionFactory } from './socket.ts'
import type { FeishuMessageEvent } from './wire.ts'

/** How many message ids to remember on each side of the conversation. */
const MEMORY = 256
/**
 * Characters per text message.
 *
 * Feishu caps a text body well above this; the bound is here so one enormous
 * answer becomes two readable messages instead of one wall. Anything long
 * enough to matter is turned into a picture by the core long before this.
 */
const MAX_TEXT_CHARS = 4000
/** Dropped when nothing says otherwise: no gap, because nobody measured one for this app. */
const DEFAULT_MIN_SEND_INTERVAL = 0

/** Which end receives events. Both end in the same inbound path. */
export type FeishuMode = 'websocket' | 'callback'

export interface FeishuSourceOptions {
  readonly instance: string
  /** App id from the open platform console. */
  readonly appId: string
  /** App secret. Spent once per tenant token, never logged. */
  readonly appSecret: string
  readonly apiBaseUrl: string
  /** The transport that receives events. */
  readonly mode: FeishuMode
  /** Where the callback endpoint binds. Used in the callback mode only. */
  readonly listenHost: string
  readonly listenPort: number
  /** Path the console's event subscription points at. Callback mode only. */
  readonly callbackPath: string
  /** The console's verification token; empty accepts any push. Callback mode only. */
  readonly verificationToken?: string
  /** The console's Encrypt Key; empty means pushes arrive in clear text. Callback mode only. */
  readonly encryptKey?: string
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injected so a fake open platform can stand in for Feishu in tests. */
  readonly fetch?: typeof globalThis.fetch
  /** Injected so a test can hand the handler a body without opening a port. */
  readonly listener?: FeishuListener
  /** Injected so a test never loads the vendor SDK. */
  readonly connectionFactory?: LongConnectionFactory
}

export class FeishuSource implements Source {
  readonly kind = FEISHU_KIND
  readonly instance: string
  private readonly api: FeishuApi
  /** Both transports end here; this is the only place a payload becomes an event. */
  private readonly inboundHandler: FeishuInbound
  /** The receiving end. Exactly one is built, chosen by mode. */
  private readonly connection: LongConnection | undefined
  private readonly listener: FeishuListener | undefined
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  /**
   * Ids of messages this process sent, so a reply to one of them counts as
   * addressing the bot. Bounded and process-local: after a restart an old quote
   * stops being recognized, which is the honest limit of a fact the platform
   * does not put in the payload.
   */
  private readonly ownIds = new Set<string>()
  /** Recently received messages, so a quote can be read back without an API call. */
  private readonly seen = new Map<string, HistoryEntry>()
  /**
   * Whether this source is meant to be receiving.
   *
   * Checked on the way in rather than trusted from the transport: a connection
   * that is closing can still hand over a frame it had already read, and a
   * message delivered after `stop` is a message from a bot the operator believes
   * is off.
   */
  private accepting = false
  private self: FeishuSelf = { openId: '', name: '' }
  private avatar: string | undefined
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: FeishuSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.api = new FeishuApi({
      appId: options.appId,
      appSecret: options.appSecret,
      baseUrl: options.apiBaseUrl,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    this.inboundHandler = new FeishuInbound({
      instance: options.instance,
      // Read late: who the bot is is learned after the first event either way.
      self: () => this.self,
      isOwnMessage: (id) => this.ownIds.has(id),
      rememberSeen: (entry) => this.rememberSeen(entry),
      onTraffic: () => this.inbound.hit(),
      ingest: (event) => this.host.ingest(event),
    })
    if (options.mode === 'websocket') {
      // Behind the factory: a deployment that chose the callback mode never
      // loads the vendor SDK, and a test never needs it installed.
      const factory = options.connectionFactory ?? sdkConnectionFactory()
      this.connection = factory.create({
        appId: options.appId,
        appSecret: options.appSecret,
        onEvent: (event) => this.acceptDispatched(event),
        onState: (state, detail) => {
          this.link = state
          this.detail = state === 'up' ? undefined : detail
          if (state === 'up') this.host.log('info', 'long connection ready as ' + this.self.name)
        },
      })
      this.listener = undefined
    } else {
      this.listener = options.listener
        ?? nodeListener({ host: options.listenHost, port: options.listenPort, path: options.callbackPath })
      this.connection = undefined
    }
  }

  /**
   * Where this app stands, and what has moved through it lately.
   *
   * `self` stays absent until the platform has named the bot: a card claiming an
   * id it has not confirmed is a card that lies exactly when something is wrong.
   */
  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.self.openId === ''
        ? {}
        : { self: { id: this.self.openId, name: this.self.name, ...(this.avatar === undefined ? {} : { avatar: this.avatar }) } }),
      // Reported only in the callback mode: the long connection negotiates its
      // address with the platform, so there is nothing honest to put here.
      ...(this.listener === undefined ? {} : { endpoint: this.listener.endpoint }),
    }
  }

  async start(): Promise<void> {
    this.link = 'connecting'
    this.detail = undefined
    this.accepting = true
    await this.loadSelf()
    if (this.connection !== undefined) {
      await this.startLongConnection()
      return
    }
    await this.startCallback()
  }

  async stop(): Promise<void> {
    // Shut the gate first, then take the transport down: the other order leaves
    // a window where a frame already read still reaches the core.
    this.accepting = false
    if (this.connection !== undefined) await this.connection.stop()
    await this.listener?.close()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Begin the long connection.
   *
   * A failure here is logged and left as a down link rather than thrown. The
   * callback endpoint's bind failure is permanent — the port will never be free
   * — but a refused handshake and a flapping network look identical from here,
   * and the SDK keeps retrying on its own. Rejecting would tell the core there is
   * nothing left to restart, which is not what happened.
   */
  private async startLongConnection(): Promise<void> {
    const connection = this.connection
    if (connection === undefined) return
    try {
      await connection.start()
    } catch (error) {
      this.link = 'down'
      this.detail = error instanceof Error ? error.message : 'the long connection could not be started'
      this.host.log('error', 'the long connection could not be started', error)
    }
  }

  /** Bind the HTTP endpoint this deployment's console pushes to. */
  private async startCallback(): Promise<void> {
    const listener = this.listener
    if (listener === undefined) return
    if (this.options.verificationToken === undefined || this.options.verificationToken === '') {
      // Said once, at start: every push from anyone who finds the address is
      // accepted, and the operator is the only one who can close that.
      this.host.log('warn', 'no verificationToken configured; the callback accepts an event from any sender that can reach it')
    }
    const handler = createCallbackHandler({
      ...(this.options.verificationToken === undefined ? {} : { verificationToken: this.options.verificationToken }),
      ...(this.options.encryptKey === undefined ? {} : { encryptKey: this.options.encryptKey }),
      onEvent: async (payload) => {
        if (!this.accepting) return
        await this.inboundHandler.accept(payload)
      },
      onError: (error) => {
        this.host.log('error', 'handling an event failed', error)
      },
    })
    // Nothing is left half-listening: a failure to bind rejects, and the caller
    // sees an instance that says so instead of one stuck mid-handshake.
    try {
      await listener.listen(handler)
    } catch (error) {
      this.link = 'down'
      this.detail = error instanceof Error ? error.message : 'the callback endpoint could not be opened'
      throw error
    }
    this.link = 'up'
    this.host.log('info', 'listening for Feishu events on ' + listener.endpoint + ' as ' + this.self.name)
  }

  /**
   * Deliver one message into one of this source's threads.
   *
   * @throws when the thread belongs to another source — a cross-platform reply
   *   must fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error('feishu/' + this.instance + ': refusing to deliver to a "' + thread.source + '/' + thread.instance + '" thread')
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    const chunks = text.trim() === '' ? [] : splitText(text)
    if (chunks.length === 0 && attachments.length === 0) {
      throw new Error('feishu: refusing to deliver an empty message')
    }

    const chatId = thread.channelId
    let firstId: string | undefined
    // Text first, then attachments, so a reader sees the sentence before the
    // picture it refers to.
    for (const chunk of chunks) {
      const messageId = await this.throttle(() => this.api.sendMessage(chatId, 'text', { text: chunk }))
      this.rememberOwn(messageId)
      firstId ??= messageId
      this.outbound.hit()
    }
    for (const attachment of attachments) {
      const messageId = await this.throttle(() => this.sendAttachment(chatId, attachment))
      this.rememberOwn(messageId)
      firstId ??= messageId
      this.outbound.hit()
    }
    return { thread, ...(firstId === undefined ? {} : { messageId: firstId }) }
  }

  /**
   * Read one message back by id.
   *
   * A quote is a pointer, and a person's "这个" is unreadable without the words
   * it answered. The copy that arrived in this process is asked first — it costs
   * nothing — and the platform is asked only for what was said before startup.
   *
   * @param thread - the conversation the message belongs to.
   * @param messageId - the platform id from the reply.
   * @returns the message, or undefined when neither this process nor the platform has it.
   */
  async message(thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined> {
    if (thread.source !== this.kind || thread.instance !== this.instance) return undefined
    const known = this.seen.get(messageId)
    if (known !== undefined) return known
    try {
      const read = await this.api.readMessage(messageId)
      return read === undefined ? undefined : historyEntryOf(read)
    } catch (error) {
      // A message the app cannot read is a normal outcome (deleted, no
      // permission); the core words it as "quoted something I cannot read".
      this.host.log('info', 'reading message ' + messageId + ' failed', error)
      return undefined
    }
  }

  /**
   * Read back the last few messages of one conversation.
   *
   * People answer in the middle of a conversation: "这个" only means something
   * next to what was said a minute ago, and ambient traffic is dropped before it
   * reaches the model — so the lead-up has to be fetched when somebody finally
   * asks.
   *
   * @param thread - the conversation to read.
   * @param limit - the most messages to return.
   * @returns the messages, oldest first; empty when the platform will not say.
   */
  async history(thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]> {
    if (thread.source !== this.kind || thread.instance !== this.instance) return []
    try {
      // The platform answers newest first; a transcript is read the other way.
      const items = await this.api.readHistory(thread.channelId, limit)
      return items.map((item) => historyEntryOf(item)).reverse()
    } catch (error) {
      this.host.log('info', 'reading history of ' + thread.channelId + ' failed', error)
      return []
    }
  }

  // `forward` is deliberately absent: Feishu delivers a merged chat record as an
  // opaque `merge_forward` message whose contents are not part of the push, and
  // this adapter has no verified way to expand one. Implementing a guess would
  // hand the model invented history; the core words the gap as "a record I
  // cannot open", which is true.

  /** Ask the platform who this bot is. A refusal leaves it unnamed rather than guessed. */
  private async loadSelf(): Promise<void> {
    try {
      const bot = await this.api.botInfo()
      if (bot === undefined) {
        this.host.log('warn', 'the platform named no bot; an @ will not be recognized until it does')
        return
      }
      this.self = { openId: bot.openId, name: bot.name }
      this.avatar = bot.avatar
    } catch (error) {
      this.host.log('warn', 'bot info failed; only direct chats will count as addressed until it succeeds', error)
    }
  }

  /**
   * One event the long connection dispatched by type.
   *
   * Reaching here also means the link is carrying traffic, which the state
   * callback may not have caught yet — a subscription that reported 'connecting'
   * and then delivered a message is up by any measure that matters.
   */
  private async acceptDispatched(event: FeishuMessageEvent): Promise<void> {
    if (!this.accepting) return
    if (this.link !== 'up') {
      this.link = 'up'
      this.detail = undefined
    }
    await this.inboundHandler.acceptDispatched(event)
  }

  /** Remember one id this process sent, evicting the oldest once the bound is reached. */
  private rememberOwn(messageId: string | undefined): void {
    if (messageId === undefined || messageId === '') return
    if (this.ownIds.size >= MEMORY) {
      const oldest = this.ownIds.values().next()
      if (oldest.done !== true) this.ownIds.delete(oldest.value)
    }
    this.ownIds.add(messageId)
  }

  /** Remember one received message, evicting the oldest once the bound is reached. */
  private rememberSeen(entry: HistoryEntry): void {
    if (this.seen.size >= MEMORY) {
      const oldest = this.seen.keys().next()
      if (oldest.done !== true) this.seen.delete(oldest.value)
    }
    this.seen.set(entry.id, entry)
  }

  /** Upload one attachment, then send it by key. */
  private async sendAttachment(chatId: string, attachment: OutboundAttachmentRef): Promise<string | undefined> {
    const resolved = typeof attachment === 'string' ? { kind: 'image' as const, path: attachment } : (attachment as OutboundAttachment)
    const name = resolved.name ?? nameOfUrl(resolved.path)
    // Feishu has no "send this address" form, so a URL becomes bytes first.
    const upload = resolved.path.startsWith('http://') || resolved.path.startsWith('https://')
      ? { name, bytes: await this.api.download(resolved.path) }
      : { name, path: resolved.path }
    if (resolved.kind === 'image') {
      const imageKey = await this.api.uploadImage(upload)
      return this.api.sendMessage(chatId, 'image', { image_key: imageKey })
    }
    const fileKey = await this.api.uploadFile(upload)
    return this.api.sendMessage(chatId, 'file', { file_key: fileKey })
  }

  /** Serialize sends with a minimum gap, because a burst is how a bot gets rate-limited. */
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
