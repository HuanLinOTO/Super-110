/**
 * A GitHub stand-in that replaces the network boundary.
 *
 * It answers the same JSON payloads at the same paths, so every path in the
 * source — /user, /notifications, the comment stream, posting a comment — runs
 * for real with no port, no token and no flakiness from a live API. Paths are
 * still parsed, so a wrong endpoint shows up as a failure rather than passing
 * silently.
 *
 * @module @super110/adaptor-github/testing/mock-github
 */

import type { GitHubComment, GitHubNotification } from '../wire.ts'

/** One request, recorded as this fake server understood it. */
export interface MockCall {
  readonly method: string
  readonly path: string
  /** The token this request carried, which is how a test proves one went out. */
  readonly token: string
  /** Decoded JSON body, when there was one. */
  readonly body: unknown
}

export interface MockGitHubOptions {
  /** The login the token belongs to. */
  readonly login?: string
}

/** `owner/repo#12`, the key every thread is filed under. */
function keyOfIssue(owner: string, repo: string, number: string): string {
  return owner + '/' + repo + '#' + number
}

export class MockGitHub {
  readonly calls: MockCall[] = []
  /** Comments per thread, oldest first. */
  readonly threads = new Map<string, GitHubComment[]>()
  /** Repository full name per thread, so a notification can be synthesized from a key. */
  readonly repoOf = new Map<string, string>()
  readonly login: string
  /** What the token endpoint answers, in order. A ready token is the default. */
  private readonly deviceAnswers: DeviceAnswer[] = []
  /** The token the device flow hands over. */
  readonly deviceToken = 'gho_device'
  /** The code a person is told to type. */
  readonly userCode = 'ABCD-1234'
  private readonly notifications: GitHubNotification[] = []
  private nextCommentId = 1000

  constructor(options: MockGitHubOptions = {}) {
    this.login = options.login ?? 'octocat'
  }

  /** Make GitHub report activity on one thread at one instant. */
  notify(fullName: string, number: string, at: string, type = 'Issue'): void {
    const channelId = fullName + '#' + number
    const existing = this.notifications.findIndex((n) => n.repository.full_name + '#' + String(n.subject.url?.split('/').pop()) === channelId)
    const notification: GitHubNotification = {
      id: String(this.notifications.length + 1),
      unread: true,
      reason: 'mention',
      updated_at: at,
      subject: {
        title: 'thread ' + channelId,
        url: 'https://api.github.com/repos/' + fullName + '/issues/' + number,
        type,
        latest_comment_url: null,
      },
      repository: { full_name: fullName },
    }
    if (existing === -1) this.notifications.push(notification)
    else this.notifications[existing] = notification
  }

  /** Append one comment to a thread; returns what was stored. */
  addComment(fullName: string, number: string, body: string, options: { login?: string; at?: string } = {}): GitHubComment {
    const channelId = fullName + '#' + number
    this.repoOf.set(channelId, fullName)
    const comment: GitHubComment = {
      id: this.nextCommentId += 1,
      body,
      user: { login: options.login ?? 'someone', id: 777, avatar_url: 'https://example.test/a.png' },
      created_at: options.at ?? new Date().toISOString(),
      html_url: 'https://github.test/' + channelId + '#comment',
    }
    const list = this.threads.get(channelId)
    if (list === undefined) this.threads.set(channelId, [comment])
    else list.push(comment)
    return comment
  }

  /**
   * Queue what the token endpoint answers, one entry per poll.
   *
   * The last entry repeats, because the interesting shapes are "wait twice then
   * succeed" and "still waiting forever" — a queue that ran dry would have to
   * guess which of those a test meant.
   *
   * @param states - the answers, in order.
   */
  answerDevice(...states: DeviceAnswer[]): void {
    this.deviceAnswers.push(...states)
  }

  /** The `fetch` this adapter should be handed. */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    this.calls.push({
      method,
      path: url.pathname + url.search,
      token: (headers.get('authorization') ?? '').replace(/^Bearer\s+/i, ''),
      body: bodyOf(init),
    })

    if (url.pathname === '/user' && method === 'GET') {
      return json({ login: this.login, id: 4242, name: 'Octo Cat', avatar_url: 'https://example.test/o.png' })
    }
    if (url.pathname === '/notifications' && method === 'GET') {
      return json([...this.notifications].sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at)))
    }
    const commentsMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/([0-9]+)\/comments$/.exec(url.pathname)
    if (commentsMatch !== null) {
      const owner = commentsMatch[1] ?? ''
      const repo = commentsMatch[2] ?? ''
      const number = commentsMatch[3] ?? '0'
      const key = keyOfIssue(owner, repo, number)
      const all = this.threads.get(key) ?? []
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { body?: unknown }
        const created = this.addComment(owner + '/' + repo, number, String(body.body ?? ''), { login: this.login })
        return json(created, 201)
      }
      const since = url.searchParams.get('since')
      const page = Number(url.searchParams.get('page') ?? '1')
      const perPage = Number(url.searchParams.get('per_page') ?? '100')
      const filtered = since === null ? all : all.filter((c) => Date.parse(c.created_at) >= Date.parse(since))
      return json(filtered.slice((page - 1) * perPage, page * perPage))
    }
    const oneMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/([0-9]+)$/.exec(url.pathname)
    if (oneMatch !== null && method === 'GET') {
      const owner = oneMatch[1] ?? ''
      const repo = oneMatch[2] ?? ''
      const id = oneMatch[3] ?? ''
      for (const [key, list] of this.threads) {
        if (!key.startsWith(owner + '/' + repo + '#')) continue
        const found = list.find((comment) => String(comment.id) === id)
        if (found !== undefined) return json(found)
      }
      return json({ message: 'Not Found' }, 404)
    }
    // The device flow lives on the web host, not the API host, which is why
    // these two paths look nothing like the ones above.
    if (url.pathname === '/login/device/code' && method === 'POST') {
      return json({
        device_code: 'device-code-1',
        user_code: this.userCode,
        verification_uri: 'https://github.test/login/device',
        expires_in: 900,
        interval: 1,
      })
    }
    if (url.pathname === '/login/oauth/access_token' && method === 'POST') {
      const answer = this.deviceAnswers.length > 1 ? (this.deviceAnswers.shift() as DeviceAnswer) : (this.deviceAnswers[0] ?? 'ready')
      if (answer === 'ready') return json({ access_token: this.deviceToken, token_type: 'bearer', scope: 'repo,notifications' })
      if (answer === 'slow_down') return json({ error: 'slow_down', interval: 2 })
      if (answer === 'expired') return json({ error: 'expired_token' })
      if (answer === 'denied') return json({ error: 'access_denied' })
      return json({ error: 'authorization_pending' })
    }
    return json({ message: 'Not Found' }, 404)
  }
}

/** What one poll of the token endpoint may answer. */
export type DeviceAnswer = 'pending' | 'ready' | 'slow_down' | 'expired' | 'denied'

/** The request body as this fake understands it: JSON when it is JSON, the form fields otherwise. */
function bodyOf(init: RequestInit | undefined): unknown {
  if (init?.body === undefined || init.body === null) return undefined
  const raw = String(init.body)
  const type = new Headers(init.headers).get('content-type') ?? ''
  if (type.includes('application/json')) {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return raw
    }
  }
  return Object.fromEntries(new URLSearchParams(raw))
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
