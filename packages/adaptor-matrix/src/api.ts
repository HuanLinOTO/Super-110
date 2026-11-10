/**
 * Matrix Client-Server API transport.
 *
 * Plain HTTPS and JSON: no SDK, no appservice registration, no inbound port. A
 * bot reads by asking (`/sync` held open as a long poll) and writes with a PUT,
 * so nothing here needs a public address — which is most of the reason this
 * adapter runs behind any NAT.
 *
 * The access token travels in an `Authorization` header and never in a URL, and
 * no error this file raises ever contains a URL, a header or the token itself: an
 * operator pasting a stack trace into a bug report must not leak the credential
 * that owns the bot.
 *
 * @module @super110/adaptor-matrix/api
 */

import type {
  MatrixDirectMap,
  MatrixErrorBody,
  MatrixEvent,
  MatrixLoginResponse,
  MatrixMediaUpload,
  MatrixMessagesResponse,
  MatrixProfile,
  MatrixSyncResponse,
  MatrixWhoami,
} from './wire.ts'

/** What went wrong, in terms a caller can branch on. */
export class MatrixError extends Error {
  /**
   * @param op - the operation that failed (`sync`, `send` …), for the log line.
   * @param status - the HTTP status; 0 when nothing answered at all.
   * @param errcode - Matrix's own errcode (`M_UNKNOWN_TOKEN`), or '' when it sent none.
   * @param detail - Matrix's sentence, or a substitute when it sent none.
   * @param retryAfterMs - how long the homeserver asked to be left alone.
   */
  constructor(
    readonly op: string,
    readonly status: number,
    readonly errcode: string,
    readonly detail: string,
    readonly retryAfterMs: number | undefined = undefined,
  ) {
    super('matrix ' + op + ' failed (' + (errcode === '' ? String(status) : errcode) + '): ' + detail)
    this.name = 'MatrixError'
  }
}

export interface MatrixApiOptions {
  /** Client-Server API base, e.g. `https://matrix.example.org`. No `/_matrix` suffix. */
  readonly homeserverUrl: string
  /** Access token, empty until {@link MatrixApi.login} succeeds. */
  readonly accessToken: string
  /** How long one ordinary request may take. */
  readonly requestTimeoutMs: number
  /** Injected so a fake homeserver can stand in for Matrix in tests. */
  readonly fetch?: typeof globalThis.fetch
}

/** How one outbound room message is addressed. */
export interface MatrixSendTarget {
  /** Room id, as `!abc:server`. Encoded here, so callers pass it raw. */
  readonly roomId: string
  /** Unique per message; the homeserver de-duplicates a retried PUT with it. */
  readonly txnId: string
}

export class MatrixApi {
  private readonly fetchImpl: typeof globalThis.fetch
  private token: string

  constructor(private readonly options: MatrixApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.token = options.accessToken
  }

  /** The token in use. Never log this. */
  get accessToken(): string {
    return this.token
  }

  /**
   * Log in with a password and keep the token that comes back.
   *
   * Used only when the operator configured no access token: a long-lived token
   * is the better credential, but a password is what a fresh deployment has.
   *
   * @param user - full user id (`@bot:server`) or bare localpart.
   * @param password - the account's password.
   * @returns the user id the homeserver said we are.
   * @throws MatrixError on a refused login.
   */
  async login(user: string, password: string): Promise<string> {
    const body = {
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user },
      password,
      // Named so the device this bot creates can be found and revoked from any
      // client, instead of being one anonymous entry among many.
      initial_device_display_name: 'Super-110',
    }
    const answer = await this.request<MatrixLoginResponse>(
      'login',
      '/_matrix/client/v3/login',
      { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
      this.options.requestTimeoutMs,
      true,
    )
    const token = answer.access_token
    if (typeof token !== 'string' || token === '') {
      throw new MatrixError('login', 200, 'M_BAD_RESPONSE', 'the homeserver returned no access token')
    }
    this.token = token
    return answer.user_id ?? user
  }

  /** Ask the homeserver who this token belongs to. */
  async whoami(): Promise<MatrixWhoami> {
    return this.request<MatrixWhoami>('whoami', '/_matrix/client/v3/account/whoami')
  }

  /** Read a user's display name and avatar. A private profile may refuse. */
  async profile(userId: string): Promise<MatrixProfile> {
    return this.request<MatrixProfile>('profile', '/_matrix/client/v3/profile/' + encodeURIComponent(userId))
  }

  /**
   * One long-poll `/sync`.
   *
   * @param since - stream position from the previous answer; '' asks for a fresh snapshot.
   * @param timeoutMs - how long the homeserver may hold the request open. 0 asks for an immediate answer.
   * @returns the sync body, still unparsed beyond its declared fields.
   */
  async sync(since: string, timeoutMs: number): Promise<MatrixSyncResponse> {
    const query = new URLSearchParams({ timeout: String(timeoutMs) })
    if (since !== '') query.set('since', since)
    // The request must outlive the hold the homeserver was allowed to take.
    return this.request<MatrixSyncResponse>(
      'sync',
      '/_matrix/client/v3/sync?' + query.toString(),
      { method: 'GET' },
      timeoutMs + this.options.requestTimeoutMs,
    )
  }

  /** Send one `m.room.message` into a room. */
  async sendMessage(target: MatrixSendTarget, content: Record<string, unknown>): Promise<string> {
    const answer = await this.request<{ readonly event_id?: string }>(
      'send',
      '/_matrix/client/v3/rooms/' +
        encodeURIComponent(target.roomId) +
        '/send/m.room.message/' +
        encodeURIComponent(target.txnId),
      { method: 'PUT', body: JSON.stringify(content), headers: { 'content-type': 'application/json' } },
    )
    return answer.event_id ?? ''
  }

  /**
   * Upload bytes and get the `mxc://` URI that refers to them.
   *
   * Matrix has no way to attach a local file and no way to make the homeserver
   * fetch an arbitrary URL, so the bytes have to travel through this account.
   *
   * @returns the content URI, which is credential-free and safe to keep.
   */
  async upload(bytes: Uint8Array, filename: string): Promise<string> {
    const query = new URLSearchParams({ filename })
    const answer = await this.request<MatrixMediaUpload>(
      'upload',
      '/_matrix/media/v3/upload?' + query.toString(),
      {
        method: 'POST',
        // A Uint8Array is a valid fetch body; the cast only narrows the generic
        // the Node typings put on BufferSource.
        body: bytes as unknown as NonNullable<RequestInit['body']>,
        headers: { 'content-type': 'application/octet-stream' },
      },
    )
    const uri = answer.content_uri
    if (typeof uri !== 'string' || uri === '') {
      throw new MatrixError('upload', 200, 'M_BAD_RESPONSE', 'the homeserver returned no content_uri')
    }
    return uri
  }

  /**
   * Read one room's recent messages, newest first, as the API reports them.
   *
   * `from` is left out on purpose: the spec makes it optional and the
   * homeserver then starts at the live end, which is the only place a
   * conversation lead-up lives.
   */
  async messages(roomId: string, limit: number): Promise<MatrixMessagesResponse> {
    const query = new URLSearchParams({ dir: 'b', limit: String(Math.max(1, limit)) })
    return this.request<MatrixMessagesResponse>(
      'messages',
      '/_matrix/client/v3/rooms/' + encodeURIComponent(roomId) + '/messages?' + query.toString(),
      { method: 'GET' },
    )
  }

  /** Read one event back by id. */
  async event(roomId: string, eventId: string): Promise<MatrixEvent> {
    return this.request<MatrixEvent>(
      'event',
      '/_matrix/client/v3/rooms/' + encodeURIComponent(roomId) + '/event/' + encodeURIComponent(eventId),
      { method: 'GET' },
    )
  }

  /** Read the account's `m.direct` map: which rooms are two-person chats. */
  async directRooms(userId: string): Promise<MatrixDirectMap> {
    return this.request<MatrixDirectMap>(
      'direct',
      '/_matrix/client/v3/user/' + encodeURIComponent(userId) + '/account_data/m.direct',
      { method: 'GET' },
    )
  }

  /** Fetch bytes from an http(s) address, for an attachment that is a URL. */
  async download(url: string): Promise<Uint8Array> {
    const response = await this.send('download', url, { method: 'GET' }, this.options.requestTimeoutMs, true)
    if (!response.ok) throw new MatrixError('download', response.status, '', 'the file could not be fetched')
    return new Uint8Array(await response.arrayBuffer())
  }

  private async request<T>(
    op: string,
    path: string,
    init: RequestInit = {},
    timeoutMs = this.options.requestTimeoutMs,
    unauthenticated = false,
  ): Promise<T> {
    const response = await this.send(op, this.urlOf(path), init, timeoutMs, unauthenticated)
    let body: unknown
    try {
      body = await response.json()
    } catch {
      // A wrong base URL is answered by a web server in HTML, not by Matrix.
      throw new MatrixError(op, response.status, '', 'the response was not JSON')
    }
    if (!response.ok) {
      const error = (typeof body === 'object' && body !== null ? body : {}) as MatrixErrorBody
      throw new MatrixError(
        op,
        response.status,
        error.errcode ?? '',
        error.error ?? 'no description',
        error.retry_after_ms,
      )
    }
    return body as T
  }

  private async send(
    op: string,
    url: string,
    init: RequestInit,
    timeoutMs: number,
    unauthenticated: boolean,
  ): Promise<Response> {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) }
    // Authenticated media (spec v1.11) is requested with a header too; the token
    // therefore never ends up in a URL, a log line or a referrer.
    if (!unauthenticated && this.token !== '') headers['authorization'] = 'Bearer ' + this.token
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await this.fetchImpl(url, { ...init, headers, signal: controller.signal })
    } catch (error) {
      // A transport failure carries no Matrix sentence. The message only, never
      // the cause chain: a URL in there is one step away from a log file.
      const reason = controller.signal.aborted
        ? 'timed out after ' + timeoutMs + 'ms'
        : error instanceof Error
          ? error.message
          : 'no answer'
      throw new MatrixError(op, 0, '', reason)
    } finally {
      clearTimeout(timer)
    }
  }

  /** Build a homeserver URL. The token is never part of it. */
  private urlOf(path: string): string {
    return this.options.homeserverUrl.replace(/\/+$/, '') + path
  }
}
