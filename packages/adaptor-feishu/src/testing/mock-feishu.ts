/**
 * A Feishu open-platform stand-in, for tests and for local dry runs.
 *
 * Two seams, because this adapter has two: {@link MockFeishu} answers at the
 * `fetch` boundary, so every outbound code path — token cache, send, upload,
 * read-back — runs with no port and no flakiness from a real socket; and
 * {@link FakeListener} stands in for the HTTP endpoint, so the callback logic
 * can be handed a body without opening one. The URL the source builds is still
 * parsed here, so a wrong path or a missing bearer shows up as a failure rather
 * than passing silently.
 *
 * @module @super110/adaptor-feishu/testing/mock-feishu
 */

import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import type { FeishuHttpReply, FeishuListener, FeishuRequestHandler } from '../callback.ts'
import type {
  FeishuApiMessage,
  FeishuEventMessage,
  FeishuEventPayload,
  FeishuMention,
  FeishuUrlVerification,
} from '../wire.ts'

/** One request the source made, as this fake received it. */
export interface MockCall {
  /** HTTP method. */
  readonly method: string
  /** Path, including its query string. */
  readonly path: string
  /** Query parameters, decoded; empty when the request carried none. */
  readonly query: Record<string, string>
  /** The bearer token, when the request carried one. */
  readonly authorization: string | undefined
  /** JSON body, or the multipart fields with the file summarized. */
  readonly params: Record<string, unknown>
}

export interface MockFeishuOptions {
  /** The app id this fake accepts. */
  readonly appId?: string
  /** The app secret this fake accepts. */
  readonly appSecret?: string
  /** The bot's own `open_id`, as every @ names it. */
  readonly botOpenId?: string
  readonly botName?: string
  /** Force an error envelope, to test failure handling. */
  readonly sendError?: { readonly code: number; readonly msg: string }
  /** Force an error envelope on the token call, to test a rejected credential. */
  readonly tokenError?: { readonly code: number; readonly msg: string }
}

/** What the fake hands back for one message it has not been told about. */
const UNKNOWN_MESSAGE = { code: 230002, msg: 'message not found' }

export class MockFeishu {
  /** Every request the source made, in order. */
  readonly calls: MockCall[] = []
  /** Messages this fake can read back, keyed by id. */
  private readonly stored = new Map<string, FeishuApiMessage>()
  private readonly options: MockFeishuOptions
  private nextMessageId = 900
  private tokenIssues = 0
  /**
   * A clock that ticks once per message.
   *
   * Two messages built inside one millisecond would otherwise share a
   * `create_time`, and a history ordered by it would be ordered by nothing — the
   * platform never does that, so the fake must not either.
   */
  private clock = Date.now()

  constructor(options: MockFeishuOptions = {}) {
    this.options = options
  }

  /** The bot's own `open_id`, which is how a thread spells it. */
  get selfOpenId(): string {
    return this.options.botOpenId ?? 'ou_bot_0001'
  }

  /** The bot's own name, as `bot/v3/info` reports it. */
  get selfName(): string {
    return this.options.botName ?? '十一灵'
  }

  /** How many tenant tokens have been issued; a cached one is not a second issue. */
  get issued(): number {
    return this.tokenIssues
  }

  /** Hand this to `FeishuSource` as its `fetch`. */
  get fetch(): typeof globalThis.fetch {
    return ((input: string | URL | Request, init?: RequestInit) => this.handle(String(input), init)) as typeof globalThis.fetch
  }

  /** The most recent call whose path starts with this fragment. */
  lastCall(fragment: string): MockCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const entry = this.calls[i]
      if (entry !== undefined && entry.path.startsWith(fragment)) return entry
    }
    return undefined
  }

  /** Every call whose path starts with this fragment. */
  allCalls(fragment: string): MockCall[] {
    return this.calls.filter((entry) => entry.path.startsWith(fragment))
  }

  /**
   * Build one `im.message.receive_v1` push as if a person had just sent it.
   *
   * The same message is stored for read-back, so a test that quotes it and a
   * test that reads history by id both exercise the same fake.
   *
   * @param input - the fields the test cares about; the rest are plausible defaults.
   * @returns the push, ready to be stringified and handed to a listener.
   */
  buildMessage(input: {
    messageId?: string
    chatId?: string
    chatType?: 'p2p' | 'group' | 'topic'
    senderId?: string
    senderType?: 'user' | 'app'
    messageType?: string
    /** Convenience for `text`: quoted into `content` for you. */
    text?: string
    /** Everything the platform would put in `content`, when it is not text. */
    content?: unknown
    mentions?: readonly FeishuMention[]
    parentId?: string
    rootId?: string
    createTime?: number
    eventId?: string
  }): FeishuEventPayload {
    const messageId = input.messageId ?? 'om_' + String(this.nextMessageId++)
    const chatId = input.chatId ?? 'oc_group_0001'
    const chatType = input.chatType ?? 'group'
    const senderId = input.senderId ?? 'ou_alice'
    const senderType = input.senderType ?? 'user'
    const messageType = input.messageType ?? 'text'
    const content = input.content ?? { text: input.text ?? '' }
    const createTime = input.createTime ?? (this.clock += 1000)
    const contentJson = JSON.stringify(content)

    // Kept for the read API: its sender shape is flatter than the push's.
    const stored: FeishuApiMessage = {
      message_id: messageId,
      chat_id: chatId,
      msg_type: messageType,
      create_time: String(createTime),
      sender: { id: senderId, id_type: 'open_id', sender_type: senderType },
      body: { content: contentJson },
      ...(input.parentId === undefined ? {} : { parent_id: input.parentId }),
      ...(input.rootId === undefined ? {} : { root_id: input.rootId }),
      ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
    }
    this.stored.set(messageId, stored)

    const message: FeishuEventMessage = {
      message_id: messageId,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      create_time: String(createTime),
      content: contentJson,
      ...(input.parentId === undefined ? {} : { parent_id: input.parentId }),
      ...(input.rootId === undefined ? {} : { root_id: input.rootId }),
      ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
    }
    return {
      schema: '2.0',
      header: {
        event_id: input.eventId ?? 'ev_' + messageId,
        event_type: 'im.message.receive_v1',
        create_time: String(createTime),
        token: 'verification-token',
        app_id: this.options.appId ?? 'cli_test',
      },
      event: {
        sender: { sender_id: { open_id: senderId }, sender_type: senderType },
        message,
      },
    }
  }

  /** Build a push for an event type this adapter is expected to ignore. */
  buildOtherEvent(eventType: string): FeishuEventPayload {
    return {
      schema: '2.0',
      header: { event_id: 'ev_other', event_type: eventType, token: 'verification-token' },
    }
  }

  /** Build the console's address check. */
  buildVerification(challenge: string, token = 'verification-token'): FeishuUrlVerification {
    return { type: 'url_verification', challenge, token }
  }

  /**
   * Wrap a push the way the console does when an Encrypt Key is set.
   *
   * Written against the documented layout (SHA-256 of the key, AES-256-CBC,
   * IV prefixed to the ciphertext) so the decrypt path has something real to
   * open — a test that only echoed the body would prove nothing.
   *
   * @param payload - what to encrypt.
   * @param encryptKey - the same key the source is configured with.
   * @returns the encrypted body, as JSON text.
   */
  encrypt(payload: unknown, encryptKey: string): string {
    const key = createHash('sha256').update(encryptKey, 'utf8').digest()
    const iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-cbc', key, iv)
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
    return JSON.stringify({ encrypt: Buffer.concat([iv, ciphertext]).toString('base64') })
  }

  /** Messages the fake can read back, for assertions. */
  get readback(): readonly FeishuApiMessage[] {
    return [...this.stored.values()]
  }

  private async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url)
    const path = parsed.pathname + (parsed.search === '' ? '' : parsed.search)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const params = await readParams(init)
    const query = Object.fromEntries(parsed.searchParams.entries())
    this.calls.push({ method, path, query, authorization: headers.get('authorization') ?? undefined, params })

    if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      if (this.options.tokenError !== undefined) {
        return envelope({ code: this.options.tokenError.code, msg: this.options.tokenError.msg })
      }
      if (params['app_id'] !== (this.options.appId ?? 'cli_test') || params['app_secret'] !== (this.options.appSecret ?? 'secret')) {
        return envelope({ code: 10014, msg: 'app secret invalid' })
      }
      this.tokenIssues += 1
      return envelope({ code: 0, msg: 'ok', tenant_access_token: 't-' + String(this.tokenIssues), expire: 7200 })
    }

    if (parsed.pathname === '/open-apis/bot/v3/info') {
      // Top-level `bot`, not `data.bot`: this endpoint predates the /im/v1 envelope.
      return envelope({ code: 0, msg: 'ok', bot: { open_id: this.selfOpenId, app_name: this.selfName } })
    }

    if (parsed.pathname === '/open-apis/im/v1/images') {
      return envelope({ code: 0, msg: 'ok', data: { image_key: 'img_v2_mock' } })
    }

    if (parsed.pathname === '/open-apis/im/v1/files') {
      return envelope({ code: 0, msg: 'ok', data: { file_key: 'file_v3_mock' } })
    }

    if (parsed.pathname === '/open-apis/im/v1/messages' && method === 'POST') {
      if (this.options.sendError !== undefined) {
        return envelope({ code: this.options.sendError.code, msg: this.options.sendError.msg })
      }
      this.nextMessageId += 1
      return envelope({ code: 0, msg: 'ok', data: { message_id: 'om_sent_' + String(this.nextMessageId), chat_id: params['receive_id'] } })
    }

    if (parsed.pathname === '/open-apis/im/v1/messages' && method === 'GET') {
      const container = query['container_id'] ?? ''
      const size = Number(query['page_size'] ?? 20)
      // `sort_type=ByCreateTimeDesc` is what the source asks for, so the fake
      // answers that way: newest first, the platform's order, not insertion order.
      const items = [...this.stored.values()]
        .filter((item) => item.chat_id === container)
        .sort((left, right) => Number(right.create_time ?? 0) - Number(left.create_time ?? 0))
        .slice(0, size)
      return envelope({ code: 0, msg: 'ok', data: { items } })
    }

    const single = /^\/open-apis\/im\/v1\/messages\/om_[^/]+$/.exec(parsed.pathname)
    if (single !== null && method === 'GET') {
      const id = decodeURIComponent(parsed.pathname.split('/').pop() ?? '')
      const item = this.stored.get(id)
      return item === undefined ? envelope(UNKNOWN_MESSAGE) : envelope({ code: 0, msg: 'ok', data: { items: [item] } })
    }

    return envelope({ code: 404, msg: 'not found: ' + parsed.pathname })
  }
}

/**
 * The callback endpoint, without a socket.
 *
 * The handler is the whole subject of the test: parsing, the token check,
 * decryption and the acknowledgement all happen before a byte would reach a
 * TCP buffer, so standing in at this seam exercises all of it.
 */
export class FakeListener implements FeishuListener {
  readonly endpoint = 'http://127.0.0.1:0/feishu/events'
  /** Every body handed to the handler, in order. */
  readonly bodies: string[] = []
  private handler: FeishuRequestHandler | undefined
  /** When set, `listen` refuses with it — a port somebody else already holds. */
  failWith: Error | undefined

  async listen(handler: FeishuRequestHandler): Promise<void> {
    if (this.failWith !== undefined) throw this.failWith
    this.handler = handler
  }

  async close(): Promise<void> {
    this.handler = undefined
  }

  /** Whether something is currently listening. */
  get listening(): boolean {
    return this.handler !== undefined
  }

  /**
   * Hand the endpoint one request body.
   *
   * @param body - the raw text the platform would post.
   * @returns the reply the endpoint would send.
   */
  async deliver(body: string): Promise<FeishuHttpReply> {
    const handler = this.handler
    if (handler === undefined) throw new Error('the fake listener is not listening')
    this.bodies.push(body)
    return handler({ body })
  }

  /**
   * Hand the endpoint one object, stringified.
   *
   * @param payload - what the console would send.
   * @returns the reply the endpoint would send.
   */
  async deliverJson(payload: unknown): Promise<FeishuHttpReply> {
    return this.deliver(JSON.stringify(payload))
  }
}

/** Read a request body into a plain record, summarizing any uploaded file. */
async function readParams(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = init?.body
  if (body === undefined || body === null) return {}
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as Record<string, unknown>
    } catch {
      return { raw: body }
    }
  }
  if (body instanceof FormData) {
    const out: Record<string, unknown> = {}
    for (const [key, value] of body.entries()) {
      out[key] = typeof value === 'string' ? value : { filename: value.name, size: value.size }
    }
    return out
  }
  return {}
}

function envelope(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}
