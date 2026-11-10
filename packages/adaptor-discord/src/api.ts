/**
 * Discord REST transport: send a message, read one message, read history.
 *
 * Plain HTTPS and JSON, no SDK: this API is four endpoints, and an SDK would trade
 * them for a dependency tree and somebody else's release cadence.
 *
 * The credential travels in the Authorization header instead of a URL segment (the
 * shape Telegram forces), so this adapter has one fewer leak site than that one: there
 * is no token in the URL to begin with. Error text still carries only the method and the
 * path, because an operator pasting a stack trace into an issue must not hand over a
 * credential that can post messages.
 *
 * @module @super110/adaptor-discord/api
 */

import { readFile } from 'node:fs/promises'
import type { DiscordApiError } from './wire.ts'

/** One failed REST call, flattened into fields a caller can branch on. */
export class DiscordError extends Error {
  /**
   * @param method - the HTTP method, for the log line.
   * @param path - the request path (credential-free: a Discord token lives in a header).
   * @param code - Discord's own error code, or the HTTP status; 0 when nothing answered at all.
   * @param description - Discord's sentence, or a substitute when it sent none.
   * @param retryAfterMs - how long the peer asked to be left alone, on a 429.
   * @param status - the HTTP status; 0 when nothing answered at all.
   */
  constructor(
    readonly method: string,
    readonly path: string,
    readonly code: number,
    readonly description: string,
    readonly retryAfterMs: number | undefined = undefined,
    /**
     * The HTTP status, kept apart from Discord's own error code.
     *
     * They are not the same thing: a message that no longer exists answers HTTP 404
     * with code 10008. Whether the message can be read follows this field; why the call
     * failed follows code.
     */
    readonly status: number = code,
  ) {
    super('discord ' + method + ' ' + path + ' failed (' + code + '): ' + description)
    this.name = 'DiscordError'
  }
}

export interface DiscordApiOptions {
  /** The bot token. It goes into the Authorization header and nowhere else. */
  readonly token: string
  /** Like https://discord.com/api/v10, version included. */
  readonly baseUrl: string
  /** How long one ordinary request may take. */
  readonly requestTimeoutMs: number
  /** Injected so a fake server can stand in for Discord in tests. */
  readonly fetch?: typeof globalThis.fetch
}

/**
 * One file that has to travel with the message.
 *
 * Both sources are needed because both arrive from above: md2img yields a local path,
 * the image tools yield an http address. Discord has no fetch-this-url-for-me parameter,
 * so the bytes must go in the same request as the JSON — which means pulling a URL
 * down to bytes is transport work too.
 */
export type OutboundFile =
  | { readonly kind: 'path'; readonly path: string; readonly name: string }
  | { readonly kind: 'url'; readonly url: string; readonly name: string }

export class DiscordApi {
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(private readonly options: DiscordApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * Send one text-only message.
   *
   * @param channelId - the target channel.
   * @param payload - the message body; this adapter fills only content.
   * @returns the message object Discord answered with (its id is the point).
   * @throws DiscordError
   */
  async sendMessage<T>(channelId: string, payload: Record<string, unknown>): Promise<T> {
    return this.call<T>('POST', this.channelPath(channelId) + '/messages', payload)
  }

  /**
   * Send one message carrying several files.
   *
   * multipart rather than JSON: Discord has no attachment-address parameter, so the
   * bytes and the prose must share one request — otherwise the text lands before the
   * picture (the reader sees half an answer), or the other way round.
   *
   * @param channelId - the target channel.
   * @param payload - the non-file parameters, sent as the payload_json field.
   * @param files - the files to carry, in order.
   * @returns the message object Discord answered with.
   * @throws DiscordError
   */
  async sendMessageWithFiles<T>(
    channelId: string,
    payload: Record<string, unknown>,
    files: readonly OutboundFile[],
  ): Promise<T> {
    const form = new FormData()
    form.set('payload_json', JSON.stringify(payload))
    for (const [index, file] of files.entries()) {
      const bytes = await this.bytesOf(file)
      // Copied into a plain Uint8Array: a Buffer may be a window onto a larger pool,
      // and Blob needs the whole backing store to slice it correctly.
      form.set('files[' + String(index) + ']', new Blob([new Uint8Array(bytes)]), file.name)
    }
    // The boundary belongs to FormData; naming a content type here would erase it.
    const path = this.channelPath(channelId) + '/messages'
    const response = await this.send('POST', path, { method: 'POST', body: form }, this.options.requestTimeoutMs)
    return this.unwrap<T>('POST', path, response)
  }

  /** Read one message by id. Unreadable is reported as undefined, not as a throw. */
  async getMessage<T>(channelId: string, messageId: string): Promise<T | undefined> {
    const path = this.channelPath(channelId) + '/messages/' + messageId
    try {
      return await this.call<T>('GET', path)
    } catch (error: unknown) {
      // 10008 is Discord's Unknown Message, and it always arrives with HTTP 404.
      if (error instanceof DiscordError && (error.status === 404 || error.code === 10_008)) return undefined
      throw error
    }
  }

  /**
   * Read a channel's recent messages.
   *
   * Discord puts the newest first, which is the opposite of what history means, so the
   * list is flipped before it leaves this method: callers want to read forward in time,
   * and making each of them remember the reversal would be a second source of truth.
   *
   * @param channelId - the target channel.
   * @param limit - the most messages to read (Discord caps it at 100).
   * @returns the messages, oldest first.
   * @throws DiscordError
   */
  async listMessages<T>(channelId: string, limit: number): Promise<readonly T[]> {
    const path = this.channelPath(channelId) + '/messages?limit=' + String(Math.min(Math.max(limit, 1), 100))
    const newestFirst = await this.call<readonly T[]>('GET', path)
    return [...newestFirst].reverse()
  }

  /** One REST call with no body. */
  private async call<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    const init: RequestInit = { method }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    const response = await this.send(method, path, init, this.options.requestTimeoutMs)
    return this.unwrap<T>(method, path, response)
  }

  private async send(method: string, path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await this.fetchImpl(this.options.baseUrl.replace(/\/+$/, '') + path, {
        ...init,
        headers: { authorization: 'Bot ' + this.options.token, ...(init.headers as Record<string, string> | undefined) },
        signal: controller.signal,
      })
    } catch (error) {
      // A transport failure has no Discord sentence. Take the message only, never the
      // cause chain: the cause may hold the request object, and that holds the header.
      const reason = controller.signal.aborted
        ? 'timed out after ' + String(timeoutMs) + 'ms'
        : error instanceof Error
          ? error.message
          : 'no answer'
      // A third-party fetch (proxy, interceptor, test double) may well write the request
      // headers into its own error text, and the header holds the token. Scrub it before
      // reporting: one log line is not worth a credential.
      throw new DiscordError(method, path, 0, this.scrub(reason))
    } finally {
      clearTimeout(timer)
    }
  }

  private async unwrap<T>(method: string, path: string, response: Response): Promise<T> {
    const text = await response.text()
    let envelope: unknown
    try {
      envelope = text === '' ? {} : JSON.parse(text)
    } catch {
      // A request stopped by a proxy is answered with HTML, not with Discord's JSON.
      throw new DiscordError(method, path, response.status, 'the response was not JSON')
    }
    if (response.ok) return envelope as T
    const failure = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as DiscordApiError
    const retryAfter = failure.retry_after
    throw new DiscordError(
      method,
      path,
      failure.code ?? response.status,
      failure.message ?? 'no description',
      typeof retryAfter === 'number' ? Math.ceil(retryAfter * 1000) : undefined,
      response.status,
    )
  }

  /** Read one file into bytes; local paths and URLs both belong to this method. */
  private async bytesOf(file: OutboundFile): Promise<Uint8Array> {
    if (file.kind === 'path') {
      try {
        return await readFile(file.path)
      } catch (error: unknown) {
        throw new DiscordError(
          'POST',
          'attachments',
          0,
          'cannot read ' + file.path + ': ' + (error instanceof Error ? error.message : 'unknown'),
        )
      }
    }
    try {
      const response = await this.fetchImpl(file.url)
      if (!response.ok) {
        throw new DiscordError('GET', 'attachments', response.status, 'cannot fetch ' + file.url)
      }
      return new Uint8Array(await response.arrayBuffer())
    } catch (error: unknown) {
      if (error instanceof DiscordError) throw error
      throw new DiscordError('GET', 'attachments', 0, 'cannot fetch ' + file.url)
    }
  }

  /** Remove the token from arbitrary text. An empty token returns the text unchanged. */
  private scrub(text: string): string {
    const token = this.options.token
    if (token === '') return text
    return text.split(token).join('[redacted]')
  }

  /** The common prefix of the channel endpoints. */
  private channelPath(channelId: string): string {
    return '/channels/' + channelId
  }
}
