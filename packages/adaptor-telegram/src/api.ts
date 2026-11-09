/**
 * Telegram Bot API transport.
 *
 * Plain HTTPS and JSON: no SDK, no gateway, no inbound port. A bot reads by
 * asking (long polling) and writes by posting, so nothing here needs a public
 * address — which is most of the reason this adapter runs behind any NAT.
 *
 * The bot token is a path segment of every request URL, so nothing in this file
 * puts a URL into an error, a log line or a thrown message: an operator pasting
 * a stack trace into a bug report must not leak the credential that owns the bot.
 *
 * @module @super110/adaptor-telegram/api
 */

import { readFile } from 'node:fs/promises'
import type { TelegramEnvelope } from './wire.ts'

/** What went wrong, in terms a caller can branch on. */
export class TelegramError extends Error {
  /**
   * @param method - the Bot API method that failed, for the log line.
   * @param code - Telegram's own `error_code`, or the HTTP status; 0 when nothing answered at all.
   * @param description - Telegram's sentence, or a substitute when it sent none.
   * @param retryAfterMs - how long the platform asked to be left alone, on a 429.
   */
  constructor(
    readonly method: string,
    readonly code: number,
    readonly description: string,
    readonly retryAfterMs: number | undefined = undefined,
  ) {
    super('telegram ' + method + ' failed (' + code + '): ' + description)
    this.name = 'TelegramError'
  }
}

export interface TelegramApiOptions {
  /** Bot token from @BotFather. */
  readonly token: string
  /** Origin to talk to; a self-hosted Bot API server is a deployment choice, not a rewrite. */
  readonly baseUrl: string
  /** How long one ordinary request may take. */
  readonly requestTimeoutMs: number
  /** Injected so a fake server can stand in for Telegram in tests. */
  readonly fetch?: typeof globalThis.fetch
}

/** One file to attach to an outbound call. */
export interface TelegramUpload {
  /** Multipart field name: `photo` for sendPhoto, `document` for sendDocument. */
  readonly field: string
  /** Local path, read here rather than by the caller. */
  readonly path: string
  /** The name the recipient sees. */
  readonly name: string
}

export class TelegramApi {
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(private readonly options: TelegramApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * Call one method with a JSON body.
   *
   * @param method - Bot API method name.
   * @param params - its parameters, posted as JSON.
   * @param timeoutMs - how long to wait; long polling needs far more than the default.
   * @returns Telegram's `result`, already unwrapped.
   * @throws TelegramError on any failure, including a non-2xx status.
   */
  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.options.requestTimeoutMs,
  ): Promise<T> {
    const response = await this.send(
      method,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) },
      timeoutMs,
    )
    return this.unwrap<T>(method, response)
  }

  /**
   * Call one method with a file attached.
   *
   * Multipart rather than JSON because a bot that cannot send the file it made
   * has only half an answer: the chat id and the bytes have to travel in the
   * same request.
   *
   * @param method - Bot API method name.
   * @param params - the non-file parameters.
   * @param file - which field to fill, and with what.
   * @returns Telegram's `result`.
   * @throws TelegramError on an unreadable path, a refused upload, or a timeout.
   */
  async upload<T>(method: string, params: Record<string, unknown>, file: TelegramUpload): Promise<T> {
    let bytes: Buffer
    try {
      bytes = await readFile(file.path)
    } catch (error) {
      throw new TelegramError(method, 0, 'cannot read ' + file.path + ': ' + (error instanceof Error ? error.message : 'unknown'))
    }
    const form = new FormData()
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue
      form.set(key, typeof value === 'string' ? value : String(value))
    }
    // Copied into a plain Uint8Array: a Buffer may be a window onto a larger
    // pool, and Blob would need the whole backing store to slice it correctly.
    form.set(file.field, new Blob([new Uint8Array(bytes)]), file.name)
    // The boundary belongs to FormData; naming a content type here would erase it.
    const response = await this.send(method, { method: 'POST', body: form }, this.options.requestTimeoutMs)
    return this.unwrap<T>(method, response)
  }

  private async send(method: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await this.fetchImpl(this.urlOf(method), { ...init, signal: controller.signal })
    } catch (error) {
      // A transport failure carries no Telegram sentence. The message only, never
      // the cause chain: a URL in there is a bot token on its way to a log file.
      const reason = controller.signal.aborted
        ? 'timed out after ' + timeoutMs + 'ms'
        : error instanceof Error
          ? error.message
          : 'no answer'
      throw new TelegramError(method, 0, reason)
    } finally {
      clearTimeout(timer)
    }
  }

  private async unwrap<T>(method: string, response: Response): Promise<T> {
    let envelope: TelegramEnvelope<T>
    try {
      envelope = (await response.json()) as TelegramEnvelope<T>
    } catch {
      // A rejected token can be answered by a proxy in HTML rather than by Telegram.
      throw new TelegramError(method, response.status, 'the response was not JSON')
    }
    if (envelope.ok !== true || envelope.result === undefined) {
      const retryAfter = envelope.parameters?.retry_after
      throw new TelegramError(
        method,
        envelope.error_code ?? response.status,
        envelope.description ?? 'no description',
        retryAfter === undefined ? undefined : retryAfter * 1000,
      )
    }
    return envelope.result
  }

  /** Build a method URL. The token appears here and nowhere else. */
  private urlOf(method: string): string {
    return this.options.baseUrl.replace(/\/+$/, '') + '/bot' + this.options.token + '/' + method
  }
}
