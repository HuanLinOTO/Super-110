/**
 * QQ open-platform HTTP transport: access token, message sends, media upload.
 *
 * Three ideas, no SDK. The official SDKs pin their own release cadence and their
 * own idea of what a message is; the API is a handful of JSON endpoints, and
 * writing them here keeps the source testable against an injected fetch.
 *
 * Credentials: the AppSecret is posted once to the token endpoint, and the token
 * it buys travels in an `Authorization` header. Neither is ever put in a URL. That
 * is not enough on its own — a platform error may echo back what it did not like —
 * so every message leaving this file is scrubbed of both before it can reach a log.
 *
 * @module @super110/adaptor-qqbot/api
 */

import type { AccessTokenGrant, ApiErrorBody, FileUploadResult } from './wire.ts'

/** The token endpoint. It is not under the API base: it is the portal, not the bot API. */
export const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'

/** Refresh this long before the platform would refuse the token. */
const TOKEN_MARGIN_MS = 60_000

/** Media file types the upload endpoint accepts. */
export const FileType = {
  IMAGE: 1,
  VIDEO: 2,
  AUDIO: 3,
  FILE: 4,
} as const

/** Which conversation an outbound call addresses, and how. */
export type SendTarget =
  | { readonly kind: 'group'; readonly id: string }
  | { readonly kind: 'private'; readonly id: string }
  | { readonly kind: 'channel'; readonly id: string }

/** What went wrong, in terms a caller can branch on. */
export class QqbotError extends Error {
  /**
   * @param operation - the API call that failed, for the log line.
   * @param status - the HTTP status, or 0 when nothing answered at all.
   * @param detail - the platform's own words, already scrubbed of credentials.
   * @param code - QQ's numeric error code, when it sent one.
   */
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly detail: string,
    readonly code: number | undefined = undefined,
  ) {
    super('qqbot ' + operation + ' failed (' + (code === undefined ? String(status) : String(code)) + '): ' + detail)
    this.name = 'QqbotError'
  }
}

export interface QqbotApiOptions {
  /** Robot AppID, from the developer console. */
  readonly appId: string
  /** Robot AppSecret. Posted to the token endpoint and nowhere else. */
  readonly clientSecret: string
  /** Open API root, e.g. `https://api.sgroup.qq.com`. */
  readonly apiBaseUrl: string
  readonly requestTimeoutMs: number
  /** Injected so a fake platform can stand in for QQ in tests. */
  readonly fetch?: typeof globalThis.fetch
  /** Injected so a test can age the token without waiting two hours. */
  readonly now?: () => number
}

/** One file to upload before it can be sent. */
export interface MediaUpload {
  readonly fileType: number
  readonly name: string
  /** The bytes, when the caller has a local file small enough to post directly. */
  readonly data?: Uint8Array
  /** An http(s) address the platform fetches itself, when the caller has one. */
  readonly url?: string
}

export class QqbotApi {
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  private token: { readonly value: string; readonly expiresAt: number } | undefined
  /** Shared while a refresh is in flight, so a burst of sends asks for one token. */
  private refreshing: Promise<string> | undefined

  constructor(private readonly options: QqbotApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.now = options.now ?? Date.now
  }

  /**
   * A valid access token, cached until shortly before it expires.
   *
   * The token endpoint hands back the same token inside its window (a fresh one
   * only appears in the last minute), so asking on every call is both slower and
   * a way to get throttled for no gain.
   *
   * @returns the token to put after `QQBot ` in the Authorization header.
   */
  async accessToken(): Promise<string> {
    const cached = this.token
    if (cached !== undefined && cached.expiresAt > this.now()) return cached.value
    if (this.refreshing !== undefined) return this.refreshing
    const pending = this.requestToken()
    this.refreshing = pending
    try {
      return await pending
    } finally {
      this.refreshing = undefined
    }
  }

  /**
   * Send text into one conversation.
   *
   * @param target - which endpoint family, and which id.
   * @param content - the words.
   * @param passive - the triggering message id and reply sequence, when this is
   *   an answer to something someone just said. Without it the send is an *active*
   *   message, which the platform rate-limits per bot and per group per day.
   * @returns the platform's message id.
   */
  async sendText(target: SendTarget, content: string, passive?: { readonly msgId: string; readonly seq: number }): Promise<string> {
    const body: Record<string, unknown> = { content, msg_type: 0 }
    if (passive !== undefined) {
      body['msg_id'] = passive.msgId
      body['msg_seq'] = passive.seq
    }
    const answer = await this.post<{ readonly id?: string }>('send', this.messagePath(target), body)
    return answer.id ?? ''
  }

  /**
   * Upload one file and get the `file_info` a media message refers to.
   *
   * A local file is posted as base64 `file_data` (the platform caps that at 5 MB),
   * because there is no other way to hand over bytes without hosting them. An
   * http(s) address is passed as `url` and the platform downloads it.
   *
   * @returns the opaque `file_info`, to be sent back verbatim.
   */
  async upload(target: SendTarget, upload: MediaUpload): Promise<string> {
    const body: Record<string, unknown> = {
      file_type: upload.fileType,
      srv_send_msg: false,
      ...(upload.url === undefined ? {} : { url: upload.url }),
      ...(upload.data === undefined
        ? {}
        : { file_name: upload.name, file_data: Buffer.from(upload.data).toString('base64') }),
    }
    const answer = await this.post<FileUploadResult>('upload', this.filePath(target), body)
    if (answer.file_info === undefined || answer.file_info === '') {
      throw new QqbotError('upload', 200, 'the platform returned no file_info')
    }
    return answer.file_info
  }

  /**
   * Send one uploaded file into a conversation.
   *
   * @param fileInfo - what {@link upload} returned, passed through untouched.
   * @param passive - as in {@link sendText}.
   */
  async sendMedia(
    target: SendTarget,
    fileInfo: string,
    passive?: { readonly msgId: string; readonly seq: number },
  ): Promise<string> {
    const body: Record<string, unknown> = { msg_type: 7, media: { file_info: fileInfo } }
    if (passive !== undefined) {
      body['msg_id'] = passive.msgId
      body['msg_seq'] = passive.seq
    }
    const answer = await this.post<{ readonly id?: string }>('send', this.messagePath(target), body)
    return answer.id ?? ''
  }

  private async requestToken(): Promise<string> {
    const granted = await this.post<AccessTokenGrant>(
      'token',
      null,
      { appId: this.options.appId, clientSecret: this.options.clientSecret },
      TOKEN_URL,
    )
    if (typeof granted.access_token !== 'string' || granted.access_token === '') {
      const detail = typeof granted.message === 'string' ? granted.message : 'the platform granted no token'
      throw new QqbotError('token', 200, this.scrub(detail), typeof granted.code === 'number' ? granted.code : undefined)
    }
    // Documented as a number, sampled as a string, so read it as either. A token
    // with no stated lifetime is used once rather than cached on a guess.
    const stated = Number(granted.expires_in)
    const lifetime = Number.isFinite(stated) && stated > 0 ? stated * 1000 : 0
    this.token = {
      value: granted.access_token,
      expiresAt: lifetime === 0 ? this.now() : this.now() + Math.max(0, lifetime - TOKEN_MARGIN_MS),
    }
    return granted.access_token
  }

  /** The endpoint family one target addresses. */
  private messagePath(target: SendTarget): string {
    if (target.kind === 'group') return '/v2/groups/' + encodeURIComponent(target.id) + '/messages'
    if (target.kind === 'private') return '/v2/users/' + encodeURIComponent(target.id) + '/messages'
    // Guild channels keep the older resource name: they are not part of the v2
    // group/C2C message API, and the id belongs to a different id space.
    return '/channels/' + encodeURIComponent(target.id) + '/messages'
  }

  /** Where a file is uploaded for one target. Channels have no media upload here. */
  private filePath(target: SendTarget): string {
    if (target.kind === 'group') return '/v2/groups/' + encodeURIComponent(target.id) + '/files'
    if (target.kind === 'private') return '/v2/users/' + encodeURIComponent(target.id) + '/files'
    throw new QqbotError('upload', 0, 'this adapter does not upload media into a guild channel')
  }

  private async post<T>(operation: string, path: string | null, body: Record<string, unknown>, absolute?: string): Promise<T> {
    const url = absolute ?? this.options.apiBaseUrl.replace(/\/+$/, '') + path
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    // The token endpoint authenticates with the credentials in its own body.
    if (absolute === undefined) headers['authorization'] = 'QQBot ' + (await this.accessToken())
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      // Only the reason, never the cause chain: this is the one place a secret or a
      // token could ride along into a log file.
      const reason = controller.signal.aborted
        ? 'timed out after ' + this.options.requestTimeoutMs + 'ms'
        : error instanceof Error
          ? error.message
          : 'no answer'
      throw new QqbotError(operation, 0, this.scrub(reason))
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      const failure = await this.describeFailure(response)
      throw new QqbotError(operation, response.status, this.scrub(failure.detail), failure.code)
    }
    try {
      return (await response.json()) as T
    } catch {
      // A refused credential can be answered by a proxy in HTML rather than JSON.
      throw new QqbotError(operation, response.status, 'the response was not JSON')
    }
  }

  /** The platform's own code and sentence about a failure, or substitutes when it sent neither. */
  private async describeFailure(response: Response): Promise<{ detail: string; code: number | undefined }> {
    try {
      const body = (await response.json()) as ApiErrorBody
      const code = typeof body.code === 'number' ? body.code : typeof body.err_code === 'number' ? body.err_code : undefined
      const message = typeof body.message === 'string' ? body.message : ''
      return { detail: message === '' ? 'no description' : message, code }
    } catch {
      return { detail: 'no description', code: undefined }
    }
  }

  /**
   * Remove every credential from a string on its way out.
   *
   * Both comparisons are length-guarded: `String.replace` with an empty needle
   * would splice the mask between every character.
   */
  private scrub(text: string): string {
    let out = text
    const secret = this.options.clientSecret
    if (secret.length >= 6) out = out.split(secret).join('***')
    const token = this.token?.value
    if (token !== undefined && token.length >= 6) out = out.split(token).join('***')
    return out
  }
}
