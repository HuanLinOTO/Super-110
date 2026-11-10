/**
 * DingTalk HTTP transport: access token, Stream credentials, robot sends.
 *
 * Three calls, no SDK. The SDK would be a dependency that pins its own release
 * cadence and its own idea of what a message is; the API is four JSON endpoints,
 * and writing them here keeps the source testable against a fake fetch.
 *
 * Credentials ride in request bodies and headers, never in a URL. That is not
 * enough on its own: a platform error may echo back what it did not like, so
 * every message leaving this file is scrubbed of the secret and the token before
 * it can reach a log or a stack trace.
 *
 * @module @super110/adaptor-dingtalk/api
 */

import type {
  DingtalkAccessToken,
  DingtalkGatewayCredentials,
  DingtalkSendResult,
} from './wire.ts'

/** The message template that carries plain text to a person. */
const MSG_KEY_TEXT = 'sampleText'
/** The message template that posts one picture by URL. */
const MSG_KEY_IMAGE = 'sampleImageMsg'

/** Refresh this long before the platform would refuse the token. */
const TOKEN_MARGIN_MS = 60_000

/** What went wrong, in terms a caller can branch on. */
export class DingtalkError extends Error {
  /**
   * @param operation - the API call that failed, for the log line.
   * @param status - HTTP status, or 0 when nothing answered at all.
   * @param detail - the platform's own words, already scrubbed of credentials.
   */
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super('dingtalk ' + operation + ' failed (' + status + '): ' + detail)
    this.name = 'DingtalkError'
  }
}

export interface DingtalkApiOptions {
  /** Application Client ID (the field used to be called AppKey). */
  readonly clientId: string
  /** Application Client Secret (used to be called AppSecret). */
  readonly clientSecret: string
  /** The robot's code, which the send APIs address. */
  readonly robotCode: string
  /** Origin of the open API. */
  readonly baseUrl: string
  readonly requestTimeoutMs: number
  /** Injected so a fake platform can stand in for DingTalk in tests. */
  readonly fetch?: typeof globalThis.fetch
}

/** One thing the platform's error body might say. */
interface ErrorBody {
  readonly code?: unknown
  readonly message?: unknown
}

export class DingtalkApi {
  private readonly fetchImpl: typeof globalThis.fetch
  private token: { readonly value: string; readonly expiresAt: number } | undefined
  /** Shared while a refresh is in flight, so a burst of sends asks for one token. */
  private refreshing: Promise<string> | undefined

  constructor(private readonly options: DingtalkApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * A valid access token, cached until shortly before it expires.
   *
   * DingTalk rate-limits the token endpoint and hands back the same token inside
   * its validity window, so asking every time is both slower and a way to get
   * throttled for no gain.
   *
   * @returns the token to put in `x-acs-dingtalk-access-token`.
   */
  async accessToken(): Promise<string> {
    const cached = this.token
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value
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
   * Ask the gateway for a socket endpoint and a ticket.
   *
   * Only robot-message callbacks are subscribed: subscribing to `*` would fill
   * the same socket with organisation events nothing here reads, and the platform
   * would keep pushing them.
   *
   * @param userAgent - what to report as the client, for the platform's own diagnostics.
   * @returns the endpoint to dial and the single-use ticket to dial it with.
   */
  async openStream(userAgent: string): Promise<DingtalkGatewayCredentials> {
    return this.call<DingtalkGatewayCredentials>('gateway', '/v1.0/gateway/connections/open', {
      clientId: this.options.clientId,
      clientSecret: this.options.clientSecret,
      subscriptions: [{ topic: '/v1.0/im/bot/messages/get', type: 'CALLBACK' }],
      ua: userAgent,
    })
  }

  /**
   * Send text into a group conversation.
   *
   * @param openConversationId - the conversation id a callback carried.
   * @param text - the words.
   */
  async sendGroupText(openConversationId: string, text: string): Promise<DingtalkSendResult> {
    return this.sendRobot('/v1.0/robot/groupMessages/send', {
      openConversationId,
      robotCode: this.options.robotCode,
      msgKey: MSG_KEY_TEXT,
      msgParam: JSON.stringify({ content: text }),
    })
  }

  /**
   * Send text to one person.
   *
   * @param userId - their organisation userId, not the encrypted sender id.
   * @param text - the words.
   */
  async sendPrivateText(userId: string, text: string): Promise<DingtalkSendResult> {
    return this.sendRobot('/v1.0/robot/oToMessages/batchSend', {
      userIds: [userId],
      robotCode: this.options.robotCode,
      msgKey: MSG_KEY_TEXT,
      msgParam: JSON.stringify({ content: text }),
    })
  }

  /**
   * Post one picture by URL into a group.
   *
   * @param openConversationId - the conversation id.
   * @param photoUrl - a URL DingTalk's own servers can fetch.
   */
  async sendGroupImage(openConversationId: string, photoUrl: string): Promise<DingtalkSendResult> {
    return this.sendRobot('/v1.0/robot/groupMessages/send', {
      openConversationId,
      robotCode: this.options.robotCode,
      msgKey: MSG_KEY_IMAGE,
      msgParam: JSON.stringify({ photoURL: photoUrl }),
    })
  }

  /**
   * Post one picture by URL to one person.
   *
   * @param userId - their organisation userId.
   * @param photoUrl - a URL DingTalk's own servers can fetch.
   */
  async sendPrivateImage(userId: string, photoUrl: string): Promise<DingtalkSendResult> {
    return this.sendRobot('/v1.0/robot/oToMessages/batchSend', {
      userIds: [userId],
      robotCode: this.options.robotCode,
      msgKey: MSG_KEY_IMAGE,
      msgParam: JSON.stringify({ photoURL: photoUrl }),
    })
  }

  private async requestToken(): Promise<string> {
    const granted = await this.post<DingtalkAccessToken>('token', '/v1.0/oauth2/accessToken', {
      appKey: this.options.clientId,
      appSecret: this.options.clientSecret,
    })
    if (typeof granted.accessToken !== 'string' || granted.accessToken === '') {
      throw new DingtalkError('token', 200, 'the platform granted no token')
    }
    const lifetime = Number(granted.expireIn) > 0 ? Number(granted.expireIn) * 1000 : 0
    this.token = {
      value: granted.accessToken,
      // A token with no stated lifetime is used once and dropped rather than
      // cached forever on a guess.
      expiresAt: lifetime === 0 ? Date.now() : Date.now() + Math.max(0, lifetime - TOKEN_MARGIN_MS),
    }
    return granted.accessToken
  }

  /** One authenticated robot call. */
  private async sendRobot(path: string, body: Record<string, unknown>): Promise<DingtalkSendResult> {
    const token = await this.accessToken()
    return this.post<DingtalkSendResult>('send', path, body, token)
  }

  /** One unauthenticated call: token and gateway both carry their own credentials. */
  private async call<T>(operation: string, path: string, body: Record<string, unknown>): Promise<T> {
    return this.post<T>(operation, path, body)
  }

  private async post<T>(
    operation: string,
    path: string,
    body: Record<string, unknown>,
    token?: string,
  ): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token !== undefined) headers['x-acs-dingtalk-access-token'] = token
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(this.options.baseUrl.replace(/\/+$/, '') + path, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      // Only the reason, never the cause chain: this is the one place a token or
      // a secret could ride along into a log file.
      const reason = controller.signal.aborted
        ? 'timed out after ' + this.options.requestTimeoutMs + 'ms'
        : error instanceof Error
          ? error.message
          : 'no answer'
      throw new DingtalkError(operation, 0, this.scrub(reason))
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      const detail = await this.describeFailure(response)
      throw new DingtalkError(operation, response.status, this.scrub(detail))
    }
    try {
      return (await response.json()) as T
    } catch {
      // A refused credential can be answered by a proxy in HTML rather than JSON.
      throw new DingtalkError(operation, response.status, 'the response was not JSON')
    }
  }

  /** The platform's own sentence about a failure, or a substitute when it sent none. */
  private async describeFailure(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as ErrorBody
      const code = typeof body.code === 'string' ? body.code : ''
      const message = typeof body.message === 'string' ? body.message : ''
      if (code === '' && message === '') return 'no description'
      return code === '' ? message : code + ': ' + message
    } catch {
      return 'no description'
    }
  }

  /**
   * Remove every credential from a string on its way out.
   *
   * Both the secret and the live token are replaced, and both comparisons are
   * length-guarded because `String.replace` with an empty needle would splice
   * `***` between every character.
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
