/**
 * Feishu open-platform transport.
 *
 * Plain HTTPS and JSON: no SDK, no gateway. Everything this adapter needs —
 * tenant token, sending, uploading, reading back — is a handful of documented
 * paths.
 *
 * Credential hygiene is the reason this file is on its own. The app secret
 * travels in exactly one request body (the token call) and the tenant token in
 * exactly one header; neither is ever put into a URL, an error message or a log
 * line. An operator pasting a stack trace into a bug report must not hand over
 * the credential that owns the bot, so {@link FeishuError} carries a path, a
 * platform code and the platform's own sentence — never the request.
 *
 * @module @super110/adaptor-feishu/api
 */

import { readFile } from 'node:fs/promises'
import { win32 } from 'node:path'
import type {
  FeishuApiMessage,
  FeishuBotInfoData,
  FeishuEnvelope,
  FeishuFileData,
  FeishuImageData,
  FeishuMessageListData,
  FeishuSendData,
  FeishuTokenEnvelope,
} from './wire.ts'

/** What went wrong, in terms a caller can branch on. */
export class FeishuError extends Error {
  /**
   * @param path - the open-platform path that failed, for the log line.
   * @param code - the platform's own `code`, or the HTTP status; 0 when nothing answered at all.
   * @param description - the platform's `msg`, or a substitute when it sent none.
   */
  constructor(
    readonly path: string,
    readonly code: number,
    readonly description: string,
  ) {
    super('feishu ' + path + ' failed (' + code + '): ' + description)
    this.name = 'FeishuError'
  }
}

export interface FeishuApiOptions {
  /** App id from the open platform console. */
  readonly appId: string
  /** App secret. Spent once per token, never echoed anywhere. */
  readonly appSecret: string
  /** `https://open.feishu.cn` for Feishu, `https://open.larksuite.com` for Lark. */
  readonly baseUrl: string
  /** Per-request timeout; an upload of a large file gets the same budget. */
  readonly requestTimeoutMs: number
  /** Injected so a fake open platform can stand in for Feishu in tests. */
  readonly fetch?: typeof globalThis.fetch
  /** Clock, injected so a token-expiry test needs no real waiting. */
  readonly now?: () => number
}

/**
 * One file to attach to an outbound call.
 *
 * Bytes or a path, never both: a URL attachment is downloaded by the caller
 * first, because Feishu has no "send this address" form.
 */
export interface FeishuUpload {
  /** The name the recipient sees. */
  readonly name: string
  /** Local path, read here rather than by the caller. */
  readonly path?: string
  /** Already-fetched bytes. */
  readonly bytes?: Uint8Array
}

/**
 * Renew a little before the platform expires the token.
 *
 * A request that leaves with five seconds of life left arrives after it died,
 * and the retry it causes costs a second round trip.
 */
const TOKEN_SAFETY_MS = 60_000
/** Used when the platform answers without `expire`; their documented default lifetime. */
const TOKEN_FALLBACK_SEC = 7200
/** What the platform caps one history page at. */
const HISTORY_PAGE_MAX = 50

export class FeishuApi {
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  /** Cached tenant token and the instant it stops being usable. */
  private token: { readonly value: string; readonly goodUntil: number } | undefined
  /**
   * The token request in flight, so a burst of sends shares one round trip.
   * Without it, ten parallel sends would fetch ten tokens and throw nine away.
   */
  private pendingToken: Promise<string> | undefined

  constructor(private readonly options: FeishuApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.now = options.now ?? Date.now
  }

  /** Forget the cached token; the next call fetches a fresh one. */
  invalidateToken(): void {
    this.token = undefined
  }

  /**
   * The tenant token, from cache while it is still good.
   *
   * @returns the token, for the `Authorization` header.
   * @throws FeishuError when the platform refuses the credentials.
   */
  async accessToken(): Promise<string> {
    const cached = this.token
    if (cached !== undefined && cached.goodUntil > this.now()) return cached.value
    this.pendingToken ??= this.fetchToken().finally(() => {
      this.pendingToken = undefined
    })
    return this.pendingToken
  }

  /**
   * Send one message into one chat.
   *
   * @param chatId - `oc_` id of the chat.
   * @param msgType - `text`, `image`, `file`, ...
   * @param content - the object the platform expects for that type; quoted here.
   * @returns the accepted message id, when the platform reports one.
   */
  async sendMessage(chatId: string, msgType: string, content: unknown): Promise<string | undefined> {
    const answer = await this.json<FeishuEnvelope & { data?: FeishuSendData }>(
      'POST',
      '/open-apis/im/v1/messages?receive_id_type=chat_id',
      { receive_id: chatId, msg_type: msgType, content: JSON.stringify(content) },
    )
    return answer.data?.message_id
  }

  /**
   * Upload a picture and get its `image_key`.
   *
   * A picture cannot be referenced by URL: the platform only accepts bytes it
   * already stores, so every image goes through here first.
   *
   * @param file - the bytes and the display name.
   * @returns the key to put in the message content.
   */
  async uploadImage(file: FeishuUpload): Promise<string> {
    const form = new FormData()
    form.set('image_type', 'message')
    form.set('image', await this.blobOf(file), file.name)
    const answer = await this.multipart<FeishuEnvelope & { data?: FeishuImageData }>('POST', '/open-apis/im/v1/images', form)
    const key = answer.data?.image_key ?? ''
    if (key === '') throw new FeishuError('im/v1/images', 0, 'the platform accepted the picture without an image_key')
    return key
  }

  /**
   * Upload a document and get its `file_key`.
   *
   * @param file - the bytes and the name the recipient sees.
   * @returns the key to put in the message content.
   */
  async uploadFile(file: FeishuUpload): Promise<string> {
    const form = new FormData()
    form.set('file_type', 'stream')
    form.set('file_name', file.name)
    form.set('file', await this.blobOf(file), file.name)
    const answer = await this.multipart<FeishuEnvelope & { data?: FeishuFileData }>('POST', '/open-apis/im/v1/files', form)
    const key = answer.data?.file_key ?? ''
    if (key === '') throw new FeishuError('im/v1/files', 0, 'the platform accepted the file without a file_key')
    return key
  }

  /**
   * Who this app's bot is.
   *
   * Needed before anything can be recognized as addressed: the push that carries
   * an @ names the bot by `open_id`, and nothing else in this adapter knows it.
   *
   * @returns the bot identity, or undefined when the platform answers without one.
   */
  async botInfo(): Promise<{ openId: string; name: string; avatar: string | undefined } | undefined> {
    // Note the shape: this is one of the old endpoints, and it answers with
    // `{code, msg, bot}` at the top level rather than the `{code, msg, data}`
    // envelope every /im/v1 call uses. Reading `data.bot` here type-checks and
    // returns undefined forever, which is how it went unnoticed until a real app
    // was asked.
    const answer = await this.json<FeishuEnvelope & FeishuBotInfoData>('GET', '/open-apis/bot/v3/info')
    const bot = answer.bot
    if (bot?.open_id === undefined || bot.open_id === '') return undefined
    return { openId: bot.open_id, name: bot.app_name ?? bot.open_id, avatar: bot.avatar_url }
  }

  /**
   * Read one message back by id.
   *
   * @param messageId - `om_` id of the message.
   * @returns the message, or undefined when the platform will not give it up.
   */
  async readMessage(messageId: string): Promise<FeishuApiMessage | undefined> {
    const answer = await this.json<FeishuEnvelope & { data?: FeishuMessageListData }>(
      'GET',
      '/open-apis/im/v1/messages/' + encodeURIComponent(messageId),
    )
    return answer.data?.items?.[0]
  }

  /**
   * Read the last few messages of one chat.
   *
   * @param chatId - `oc_` id of the chat.
   * @param limit - how many to ask for; the platform caps it, so does this.
   * @returns the messages, newest first, in the platform's own order.
   */
  async readHistory(chatId: string, limit: number): Promise<readonly FeishuApiMessage[]> {
    const query = new URLSearchParams({
      container_id_type: 'chat',
      container_id: chatId,
      sort_type: 'ByCreateTimeDesc',
      page_size: String(Math.max(1, Math.min(limit, HISTORY_PAGE_MAX))),
    })
    const answer = await this.json<FeishuEnvelope & { data?: FeishuMessageListData }>(
      'GET',
      '/open-apis/im/v1/messages?' + query.toString(),
    )
    return answer.data?.items ?? []
  }

  /**
   * Download remote bytes so they can be uploaded.
   *
   * @param url - http(s) address.
   * @returns the bytes.
   */
  async download(url: string): Promise<Uint8Array> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
    try {
      const response = await this.fetchImpl(url, { signal: controller.signal })
      if (!response.ok) throw new FeishuError('download', response.status, 'the address refused the download')
      return new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      if (error instanceof FeishuError) throw error
      throw new FeishuError('download', 0, controller.signal.aborted ? 'timed out' : error instanceof Error ? error.message : 'no answer')
    } finally {
      clearTimeout(timer)
    }
  }

  /** One request whose body is JSON. */
  private async json<T extends FeishuEnvelope>(method: string, path: string, body?: unknown): Promise<T> {
    const authorization = 'Bearer ' + (await this.accessToken())
    const init: RequestInit = body === undefined
      ? { method, headers: { authorization } }
      : { method, headers: { authorization, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) }
    return this.unwrap<T>(path, await this.send(path, init))
  }

  /** One request whose body is multipart. The boundary belongs to FormData. */
  private async multipart<T extends FeishuEnvelope>(method: string, path: string, form: FormData): Promise<T> {
    const authorization = 'Bearer ' + (await this.accessToken())
    return this.unwrap<T>(path, await this.send(path, { method, headers: { authorization }, body: form }))
  }

  private async fetchToken(): Promise<string> {
    // The only request here with no bearer header, because it is the one that
    // gets the bearer. Its body carries the app secret and is never logged.
    const response = await this.send('/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: this.options.appId, app_secret: this.options.appSecret }),
    })
    const answer = await this.unwrap<FeishuTokenEnvelope>('auth/v3/tenant_access_token/internal', response)
    const value = answer.tenant_access_token ?? ''
    if (value === '') {
      throw new FeishuError('auth/v3/tenant_access_token/internal', answer.code, 'no tenant_access_token in the answer')
    }
    const lifetimeMs = (answer.expire === undefined || answer.expire <= 0 ? TOKEN_FALLBACK_SEC : answer.expire) * 1000
    this.token = { value, goodUntil: this.now() + Math.max(lifetimeMs - TOKEN_SAFETY_MS, 0) }
    return value
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
    try {
      return await this.fetchImpl(this.options.baseUrl.replace(/\/+$/, '') + path, { ...init, signal: controller.signal })
    } catch (error) {
      // A transport failure carries no platform sentence. The message only,
      // never the cause chain: a secret that reaches a log file is worse than an
      // unhelpful line.
      const reason = controller.signal.aborted
        ? 'timed out after ' + this.options.requestTimeoutMs + 'ms'
        : error instanceof Error
          ? error.message
          : 'no answer'
      throw new FeishuError(path, 0, reason)
    } finally {
      clearTimeout(timer)
    }
  }

  private async unwrap<T extends FeishuEnvelope>(path: string, response: Response): Promise<T> {
    let answer: T
    try {
      answer = (await response.json()) as T
    } catch {
      // A wrong address, or a proxy in front of it, answers HTML.
      throw new FeishuError(path, response.status, 'the response was not JSON')
    }
    if (typeof answer.code !== 'number') {
      throw new FeishuError(path, response.status, 'the response carried no code')
    }
    if (answer.code !== 0) {
      const description = typeof answer.msg === 'string' && answer.msg !== '' ? answer.msg : 'no description'
      throw new FeishuError(path, answer.code, description)
    }
    return answer
  }

  private async blobOf(file: FeishuUpload): Promise<Blob> {
    if (file.bytes !== undefined) {
      // Copied into a fresh buffer: a Uint8Array may be a view onto shared or
      // oversized storage, which BlobPart does not accept.
      const copy = new Uint8Array(file.bytes.length)
      copy.set(file.bytes)
      return new Blob([copy])
    }
    if (file.path === undefined) throw new FeishuError('upload', 0, 'no path and no bytes to upload')
    try {
      const bytes = await readFile(file.path)
      // Copied into a plain Uint8Array: a Buffer may be a window onto a larger
      // pool, and Blob would need the whole backing store to slice it correctly.
      return new Blob([new Uint8Array(bytes)])
    } catch (error) {
      throw new FeishuError('upload', 0, 'cannot read ' + file.path + ': ' + (error instanceof Error ? error.message : 'unknown'))
    }
  }
}

/**
 * A display name for something an attachment points at.
 *
 * An attachment's `path` is either a local file or an http(s) address, and the
 * two need different parsers: `new URL('C:\\x\\y.png')` does not throw, it
 * reads `C:` as a scheme and hands back a pathname of `\\x\\y.png`, which is how
 * a whole Windows path once became a file name. Only an http(s) address goes
 * through `URL`; anything else is a path and is asked for its basename.
 *
 * @param pathOrUrl - local path or http(s) address.
 * @returns the last path segment, or `attachment` when there is none.
 */
export function nameOfUrl(pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    try {
      const segments = new URL(pathOrUrl).pathname.split('/').filter((part) => part !== '')
      const last = segments[segments.length - 1]
      if (last !== undefined && last !== '') return decodeURIComponent(last)
    } catch {
      // A malformed address still has a last segment; fall through to the path
      // reading rather than giving up the name entirely.
    }
  }
  const last = win32.basename(pathOrUrl)
  return last === '' ? 'attachment' : last
}
