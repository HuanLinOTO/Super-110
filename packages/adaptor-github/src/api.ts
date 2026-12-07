/**
 * GitHub REST transport.
 *
 * The token rides in a header, and nothing in this file puts a URL, a token or
 * a raw response body into an error message: an operator pasting a stack trace
 * into an issue must not paste their account along with it.
 *
 * GitHub answers a refusal with a JSON body carrying `message` and
 * `documentation_url`, and answers a rate limit with status 403 or 429 plus the
 * `x-ratelimit-reset` header. The reset instant is the only piece of a failure
 * worth carrying upward: retrying before it is guaranteed to fail again.
 *
 * @module @super110/adaptor-github/api
 */

import type { GitHubAccount, GitHubComment, GitHubIssue, GitHubNotification } from './wire.ts'

/** What went wrong, in terms a caller can branch on. The sentence carries no credential. */
export class GitHubApiError extends Error {
  /**
   * @param what - the endpoint that failed, for example `GET /notifications`.
   * @param reason - GitHub's own message, or a substitute when it sent none.
   * @param status - HTTP status; 0 when nothing answered at all.
   * @param retryAfterMs - how long to wait before the same call can succeed.
   */
  constructor(
    readonly what: string,
    readonly reason: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(what + ' failed: ' + reason)
    this.name = 'GitHubApiError'
  }

  /** True when the credential itself is the problem, which decides between retrying and stopping. */
  get isAuthProblem(): boolean {
    return this.status === 401 || /bad credentials|requires authentication/i.test(this.reason)
  }
}

/** How much of a comment stream to ask for. */
export interface CommentQuery {
  readonly perPage?: number
  /** Only comments touched at or after this ISO instant. */
  readonly since?: string
  /** 1-based page number, oldest first. */
  readonly page?: number
}

export interface GitHubApiOptions {
  /** A personal access token. Every call is made as the account that owns it. */
  readonly token: string
  /** API root, for example `https://api.github.com`. */
  readonly baseUrl: string
  /** Timeout for one call. */
  readonly requestTimeoutMs: number
  /** Injection point: tests put a fake server in place of the network. */
  readonly fetch?: typeof globalThis.fetch
}

/** The header GitHub asks every client to send. */
const ACCEPT = 'application/vnd.github+json'
/** The version this adapter was written against. */
const API_VERSION = '2022-11-28'

export class GitHubApi {
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(private readonly options: GitHubApiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * Threads with activity, newest first.
   *
   * `all=true` so the list does not depend on whether a human happened to open
   * the notification bell: this adapter noticed a thread by reading the list,
   * and reading it must not be what erases the evidence.
   *
   * Nothing here marks anything as read. A bot that clears a person's
   * notification inbox while looking for its own name is a bot that gets
   * uninstalled.
   *
   * @param perPage - how many threads to look at.
   * @returns the notifications, newest first.
   */
  notifications(perPage = 50): Promise<GitHubNotification[]> {
    return this.get<GitHubNotification[]>('/notifications?all=true&per_page=' + String(perPage))
  }

  /** Who the token belongs to. */
  account(): Promise<GitHubAccount> {
    return this.get<GitHubAccount>('/user')
  }

  /**
   * Comments on one issue or pull request, newest first.
   *
   * The issue address arrives already built (it is what the notification
   * carried), so this takes a path rather than an owner/repo/number triple.
   *
   * The list only grows from the oldest end, so a page of it is useless on a
   * long thread: `since` is what makes the newest few reachable without
   * walking every page back from the beginning.
   *
   * @param issueUrl - REST address of the issue or pull request.
   * @param query - page size, and either a `since` instant or an explicit page.
   */
  comments(issueUrl: string, query: CommentQuery = {}): Promise<GitHubComment[]> {
    const parts = ['/comments?per_page=' + String(query.perPage ?? 100)]
    if (query.since !== undefined) parts.push('&since=' + encodeURIComponent(query.since))
    if (query.page !== undefined) parts.push('&page=' + String(query.page))
    return this.get<GitHubComment[]>(this.pathOf(issueUrl) + parts.join(''))
  }

  /**
   * Issues and pull requests in one repository that moved since an instant.
   *
   * `since` filters on `updated_at` — the same clock the notification stream
   * runs on — so a thread found here and the same thread found there land on
   * one bookmark instead of being handled twice.
   *
   * Pull requests are in the answer: GitHub keeps both in one table and one
   * number space, and their comment streams are the same endpoint.
   *
   * @param owner - repository owner.
   * @param repo - repository name.
   * @param since - ISO instant; anything untouched after it is left out.
   */
  issues(owner: string, repo: string, since: string): Promise<GitHubIssue[]> {
    const path =
      '/repos/' + owner + '/' + repo + '/issues?state=all&sort=updated&direction=desc&per_page=50&since=' +
      encodeURIComponent(since)
    return this.get<GitHubIssue[]>(path)
  }

  /** Read one comment back by id, which is how a quote is resolved. */
  comment(owner: string, repo: string, commentId: string): Promise<GitHubComment> {
    return this.get<GitHubComment>('/repos/' + owner + '/' + repo + '/issues/comments/' + commentId)
  }

  /**
   * Read one issue or pull request.
   *
   * The body is what a notification cannot carry: it describes a thread, not a
   * message, so the opening of a thread nobody has commented on only exists
   * behind this call.
   *
   * @param owner - repository owner.
   * @param repo - repository name.
   * @param number - issue or pull request number.
   */
  issue(owner: string, repo: string, number: string): Promise<GitHubIssue> {
    return this.get<GitHubIssue>('/repos/' + owner + '/' + repo + '/issues/' + number)
  }

  /**
   * Post one comment.
   *
   * @param owner - repository owner.
   * @param repo - repository name.
   * @param number - issue or pull request number.
   * @param body - markdown.
   * @returns the comment GitHub created, whose id becomes the delivery receipt.
   */
  createComment(owner: string, repo: string, number: string, body: string): Promise<GitHubComment> {
    const path = '/repos/' + owner + '/' + repo + '/issues/' + number + '/comments'
    return this.send<GitHubComment>('POST ' + path, 'POST', path, { body })
  }

  /**
   * Put one reaction on a comment.
   *
   * The cheapest possible acknowledgement: no text, no notification of its own,
   * and it lands on the comment the person is already looking at. GitHub answers
   * 200 with the existing reaction when this account already reacted, so a tick
   * that runs twice costs nothing extra.
   *
   * @param owner - repository owner.
   * @param repo - repository name.
   * @param commentId - the comment to react to.
   * @param content - GitHub's reaction name, for example `eyes`.
   */
  react(owner: string, repo: string, commentId: string, content: string): Promise<unknown> {
    const path = '/repos/' + owner + '/' + repo + '/issues/comments/' + commentId + '/reactions'
    return this.send<unknown>('POST ' + path, 'POST', path, { content })
  }

  /**
   * Put one reaction on a thread's opening.
   *
   * A mention written in a body has no comment to react to, and the eye still
   * means the same thing: somebody read this and is working on it.
   *
   * @param owner - repository owner.
   * @param repo - repository name.
   * @param number - issue or pull request number.
   * @param content - GitHub's reaction name, for example `eyes`.
   */
  reactToIssue(owner: string, repo: string, number: string, content: string): Promise<unknown> {
    const path = '/repos/' + owner + '/' + repo + '/issues/' + number + '/reactions'
    return this.send<unknown>('POST ' + path, 'POST', path, { content })
  }

  private get<T>(path: string): Promise<T> {
    return this.send<T>('GET ' + path, 'GET', path)
  }

  /** One request, with the auth header, the timeout and the rate-limit reading applied once. */
  private async send<T>(what: string, method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(this.options.baseUrl.replace(/\/+$/, '') + path, {
        method,
        headers: {
          accept: ACCEPT,
          authorization: 'Bearer ' + this.options.token,
          'x-github-api-version': API_VERSION,
          ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
    } catch (error) {
      // A transport failure's own message quotes the URL, which is harmless,
      // but the cause may quote the request — so only a sentence of our own goes out.
      const reason = controller.signal.aborted
        ? 'timed out after ' + String(this.options.requestTimeoutMs) + 'ms'
        : 'request failed'
      throw new GitHubApiError(what, reason, 0)
    } finally {
      clearTimeout(timer)
    }

    if (response.ok) {
      // 204 is what a valid-but-empty answer looks like; nothing here sends one,
      // but a proxy in front of GitHub might.
      if (response.status === 204) return undefined as T
      try {
        return (await response.json()) as T
      } catch {
        throw new GitHubApiError(what, 'the response was not JSON', response.status)
      }
    }

    const message = await this.messageOf(response)
    const retryAfterMs = this.resetIn(response)
    throw new GitHubApiError(what, message, response.status, retryAfterMs)
  }

  /** GitHub's own sentence, kept short: the full body is a page of documentation links. */
  private async messageOf(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as { message?: unknown }
      if (typeof body.message === 'string' && body.message !== '') return body.message
    } catch {
      // A reverse proxy failure is a page of HTML, not JSON.
    }
    return 'http ' + String(response.status)
  }

  /**
   * How long until the rate limit resets.
   *
   * Only meaningful once the budget is gone: a non-zero remaining count says
   * nothing about when to retry, and waiting on it would stall a healthy tick.
   */
  private resetIn(response: Response): number | undefined {
    if (response.headers.get('x-ratelimit-remaining') !== '0') return undefined
    const reset = Number(response.headers.get('x-ratelimit-reset'))
    if (!Number.isFinite(reset) || reset <= 0) return undefined
    return Math.max(1000, reset * 1000 - Date.now())
  }

  /** Turn an absolute REST address back into a path, so one base URL stays the only host. */
  private pathOf(url: string): string {
    const base = this.options.baseUrl.replace(/\/+$/, '')
    if (url.startsWith(base)) return url.slice(base.length)
    // A notification may quote api.github.com while a deployment points this
    // adapter at an enterprise host; the tail is the part that matters.
    const marker = url.indexOf('/repos/')
    return marker === -1 ? url : url.slice(marker)
  }
}
