/**
 * Slack Web API transport.
 *
 * The bot token rides in a request header, not in the URL — nicer than Telegram,
 * but there is still one leaking path: the wss address that
 * `apps.connections.open` hands back is itself a one-shot credential. So nothing
 * in this file puts a URL, a token or a raw response body into an error message:
 * an operator pasting a stack trace into an issue must not paste the bot account
 * along with it.
 *
 * Both request bodies are needed: most methods take form (`a=1&b=2`), while
 * `files.completeUploadExternal` carries `files` as an array of objects, which
 * form cannot express, so it takes JSON.
 *
 * @module @super110/adaptor-slack/api
 */

import type {
  SlackConnection,
  SlackHistory,
  SlackIdentity,
  SlackPostedMessage,
  SlackResult,
  SlackUploadTicket,
} from './wire.ts'

/** What went wrong, in terms a caller can branch on. The sentence carries no credential. */
export class SlackApiError extends Error {
  /**
   * @param method - the Web API method that failed.
   * @param reason - Slack's `error` string, or a substitute when it sent none.
   * @param status - HTTP status; 0 when nothing answered at all.
   */
  constructor(
    readonly method: string,
    readonly reason: string,
    readonly status: number,
  ) {
    super('slack ' + method + ' failed: ' + reason)
    this.name = 'SlackApiError'
  }

  /** True when Slack says it does not recognize the credential, which decides between retrying and stopping. */
  get isAuthProblem(): boolean {
    return this.reason === 'invalid_auth' || this.reason === 'not_authed' || this.reason === 'token_revoked'
  }
}

export interface SlackApiOptions {
  /** Which token this layer uses: the bot token for the Web API, the app token to trade for a wss address. */
  readonly token: string
  /** API root, for example `https://slack.com/api`. */
  readonly baseUrl: string
  /** Timeout for one call. */
  readonly requestTimeoutMs: number
  /** Injection point: tests put a fake server in place of the network. */
  readonly fetch?: typeof globalThis.fetch
}

export class SlackApi {
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(private readonly options: SlackApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * Call one method with a form body.
   *
   * @param method - Web API method name, for example `chat.postMessage`.
   * @param params - parameters; an `undefined` one is simply not sent, so that
   *   "undefined" never travels as a string.
   * @returns Slack's answer, with `ok` already checked.
   * @throws SlackApiError on any failure, non-2xx included.
   */
  async call<T extends SlackResult>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const form = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue
      form.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    }
    return this.unwrap<T>(
      method,
      await this.send(method, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + this.options.token,
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: form.toString(),
      }),
    )
  }

  /**
   * Call one method with a JSON body.
   *
   * Only nested structures (`files`, `blocks`) need it; form cannot express an array.
   *
   * @param method - Web API method name.
   * @param body - the request body.
   * @returns Slack's answer.
   * @throws SlackApiError on any failure.
   */
  async callJson<T extends SlackResult>(method: string, body: Record<string, unknown>): Promise<T> {
    return this.unwrap<T>(
      method,
      await this.send(method, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + this.options.token,
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
      }),
    )
  }

  /**
   * Push bytes to the pre-signed address.
   *
   * No Authorization: that address is its own permission, and sending the token
   * along would be rejected.
   *
   * @param url - the address `files.getUploadURLExternal` returned.
   * @param bytes - the file contents.
   * @throws SlackApiError when the upload is refused.
   */
  async upload(url: string, bytes: Uint8Array): Promise<void> {
    // No Content-Length of our own: the fetch spec lists it as a forbidden request
    // header, undici fills it in from the body length, and Slack is comparing that
    // length against the `length` declared when the address was requested.
    const response = await this.sendRaw('files.upload', url, {
      method: 'POST',
      body: bytes as unknown as BodyInit,
    })
    if (!response.ok) throw new SlackApiError('files.upload', 'http ' + String(response.status), response.status)
    await response.body?.cancel()
  }

  /** Get one method's result: `apps.connections.open` uses it to trade for a wss address. */
  connectionsOpen(): Promise<SlackConnection> {
    return this.call<SlackConnection>('apps.connections.open', {})
  }

  /** Who am I: `auth.test`. */
  identity(): Promise<SlackIdentity> {
    return this.call<SlackIdentity>('auth.test', {})
  }

  /** Post one message, returning its ts. */
  postMessage(params: Record<string, unknown>): Promise<SlackPostedMessage> {
    return this.call<SlackPostedMessage>('chat.postMessage', params)
  }

  /** Read a stretch of history. */
  history(params: Record<string, unknown>): Promise<SlackHistory> {
    return this.call<SlackHistory>('conversations.history', params)
  }

  /** Ask for one upload address. */
  uploadTicket(filename: string, length: number): Promise<SlackUploadTicket> {
    return this.call<SlackUploadTicket>('files.getUploadURLExternal', { filename, length })
  }

  /** Finish up: attach the uploaded file to a channel. */
  completeUpload(fileId: string, channelId: string, comment: string | undefined): Promise<SlackResult> {
    return this.callJson<SlackResult>('files.completeUploadExternal', {
      files: [{ id: fileId }],
      channel_id: channelId,
      ...(comment === undefined || comment === '' ? {} : { initial_comment: comment }),
    })
  }

  private async send(method: string, init: RequestInit): Promise<Response> {
    return this.sendRaw(method, this.urlOf(method), init)
  }

  /**
   * Send a request and absorb every transport failure.
   *
   * The timeout is an AbortController rather than a signal threaded through
   * options: the caller's signal and the timeout are two different things, and
   * mixing them makes a timeout on its own impossible.
   */
  private async sendRaw(method: string, url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal })
    } catch (error) {
      // A transport failure's own message may quote the URL, and both the wss
      // address and the pre-signed address are equivalent to credentials. Keep
      // only a sentence of our own.
      const reason = controller.signal.aborted
        ? 'timed out after ' + String(this.options.requestTimeoutMs) + 'ms'
        : error instanceof Error && error.message !== ''
          ? 'request failed'
          : 'no answer'
      throw new SlackApiError(method, reason, 0)
    } finally {
      clearTimeout(timer)
    }
  }

  /** Unwrap one answer; any `ok: false` becomes an exception. */
  private async unwrap<T extends SlackResult>(method: string, response: Response): Promise<T> {
    let body: T
    try {
      body = (await response.json()) as T
    } catch {
      // With a reverse proxy in front of Slack, a failure can be a page of HTML.
      throw new SlackApiError(method, 'the response was not JSON', response.status)
    }
    if (body.ok !== true) {
      throw new SlackApiError(method, body.error ?? 'no error field', response.status)
    }
    return body
  }

  /** Method names hang off the root address. There is no token here: it rides in the header. */
  private urlOf(method: string): string {
    return this.options.baseUrl.replace(/\/+$/, '') + '/' + method
  }
}
