/**
 * GitHub's device flow: a token without a callback URL and without a secret.
 *
 * The alternative is asking somebody to walk to a settings page, tick two
 * scopes, scroll past the rest, and paste a long string back into a form — and
 * then do it again when it expires. Device flow inverts that: this end asks
 * GitHub for a short code, the person types it into a page they are usually
 * already signed in to, and the token comes back here. No credential ever
 * crosses the screen, and the person never copies one.
 *
 * The client id is public by design — this flow has no client secret — which is
 * why it is a config field rather than a constant in this file: the OAuth App it
 * names belongs to the deployment, not to this package.
 *
 * The token endpoints live on the web host (`github.com`), not on the API host
 * (`api.github.com`), which is the one thing about them an API client gets
 * wrong on the first try.
 *
 * @module @super110/adaptor-github/device
 */

import { GitHubApiError } from './api.ts'

/** One code a person has to type, and when it stops working. */
export interface DeviceCode {
  /** The long value this side polls with. Never shown to anybody. */
  readonly deviceCode: string
  /** The short value the person types, already formatted with its dash. */
  readonly userCode: string
  /** The page the short value goes into. */
  readonly verificationUri: string
  /** When the short value stops being accepted, in epoch ms. */
  readonly expiresAt: number
  /** How long GitHub asks this side to wait between polls. */
  readonly intervalMs: number
}

/** What one poll found. */
export type DevicePoll =
  | { readonly state: 'pending' }
  | { readonly state: 'slow_down'; readonly intervalMs: number }
  | { readonly state: 'expired' }
  | { readonly state: 'denied' }
  | { readonly state: 'ready'; readonly token: string }

export interface GitHubDeviceOptions {
  /** The OAuth App's client id. Public; there is no secret to go with it. */
  readonly clientId: string
  /** The host serving the login pages, for example `https://github.com`. */
  readonly webBaseUrl: string
  /** What the token may do, space-separated the way this endpoint wants it. */
  readonly scope: string
  readonly requestTimeoutMs: number
  /** Injection point: tests put a fake GitHub in place of the network. */
  readonly fetch?: typeof globalThis.fetch
}

/** The grant type is a fixed string and not a parameter to think about. */
const GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

/** How much longer to wait when GitHub says the client is polling too fast. */
const SLOW_DOWN_MS = 5000

/**
 * The web host behind an API host.
 *
 * `https://api.github.com` and `https://ghe.example/api/v3` are both the API
 * face of a host whose login pages sit at the root of the same name.
 *
 * @param apiBaseUrl - the configured API root.
 * @returns the origin the device endpoints hang off.
 */
export function webBaseOf(apiBaseUrl: string): string {
  return apiBaseUrl.trim().replace(/\/+$/, '').replace(/\/api\/v3$/, '').replace('://api.', '://')
}

export class GitHubDevice {
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(private readonly options: GitHubDeviceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * Ask for a code.
   *
   * @returns the short value to show, and what this side polls with.
   * @throws {@link GitHubApiError} when GitHub refuses, which almost always means
   *   device flow is not enabled on the OAuth App that owns this id.
   */
  async begin(): Promise<DeviceCode> {
    const body = await this.send('POST /login/device/code', '/login/device/code', {
      client_id: this.options.clientId,
      scope: this.options.scope,
    })
    const deviceCode = text(body['device_code'])
    const userCode = text(body['user_code'])
    const verificationUri = text(body['verification_uri'])
    const expiresIn = count(body['expires_in'])
    const interval = count(body['interval'])
    if (deviceCode === undefined || userCode === undefined || verificationUri === undefined) {
      throw new GitHubApiError('POST /login/device/code', 'the answer carried no code', 0)
    }
    // GitHub always sends both, but a missing one must not become a poll every
    // zero milliseconds: the default is the interval its own docs quote.
    const intervalMs = (interval === undefined ? 5 : interval) * 1000
    return {
      deviceCode,
      userCode,
      verificationUri,
      expiresAt: Date.now() + (expiresIn === undefined ? 900 : expiresIn) * 1000,
      intervalMs: Math.max(1000, intervalMs),
    }
  }

  /**
   * Ask once whether the person has finished.
   *
   * Every answer that is not a token is a state rather than an error: a person
   * who has not opened the page yet is the normal case for the first minute, and
   * a loop that treats it as a failure gives up exactly when it should wait.
   *
   * @param code - what {@link begin} returned.
   * @returns what happened, including the token once there is one.
   * @throws {@link GitHubApiError} for an answer this flow has no state for.
   */
  async poll(code: DeviceCode): Promise<DevicePoll> {
    const body = await this.send('POST /login/oauth/access_token', '/login/oauth/access_token', {
      client_id: this.options.clientId,
      device_code: code.deviceCode,
      grant_type: GRANT,
    })
    const token = text(body['access_token'])
    if (token !== undefined) return { state: 'ready', token }
    const error = text(body['error']) ?? ''
    if (error === 'authorization_pending') return { state: 'pending' }
    if (error === 'slow_down') {
      const asked = count(body['interval'])
      return { state: 'slow_down', intervalMs: (asked === undefined ? 5 : asked) * 1000 + SLOW_DOWN_MS }
    }
    if (error === 'expired_token') return { state: 'expired' }
    if (error === 'access_denied') return { state: 'denied' }
    throw new GitHubApiError('POST /login/oauth/access_token', error === '' ? 'no token and no reason' : error, 0)
  }

  /**
   * One form-encoded POST.
   *
   * `accept: application/json` is the whole reason this can be parsed: without
   * it the same endpoint answers with `a=b&c=d`, and the difference between
   * "working" and "silently returning nothing" is one header.
   */
  private async send(what: string, path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(this.options.webBaseUrl.replace(/\/+$/, '') + path, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(form).toString(),
        signal: controller.signal,
      })
    } catch {
      const reason = controller.signal.aborted
        ? 'timed out after ' + String(this.options.requestTimeoutMs) + 'ms'
        : 'request failed'
      throw new GitHubApiError(what, reason, 0)
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      // A refusal here is about the client id, not about the person: an id that
      // belongs to no OAuth App answers 404 and one without device flow enabled
      // answers 422 with a sentence worth keeping.
      throw new GitHubApiError(what, await this.reasonOf(response), response.status)
    }
    try {
      return (await response.json()) as Record<string, unknown>
    } catch {
      throw new GitHubApiError(what, 'the response was not JSON', response.status)
    }
  }

  /** GitHub's own sentence when there is one; the status otherwise. */
  private async reasonOf(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as { error_description?: unknown; error?: unknown }
      for (const candidate of [body.error_description, body.error]) {
        if (typeof candidate === 'string' && candidate !== '') return candidate
      }
    } catch {
      // A proxy in front of GitHub answers with a page of HTML.
    }
    return 'http ' + String(response.status)
  }
}

/** A non-empty string field, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** A positive number field, or undefined. */
function count(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}
