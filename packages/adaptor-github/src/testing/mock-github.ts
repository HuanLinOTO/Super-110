/**
 * A GitHub stand-in that replaces the network boundary.
 *
 * It answers the same JSON payloads at the same paths, so every path in the
 * source — /user, /notifications, the issue itself, the comment stream, posting
 * a comment — runs for real with no port, no token and no flakiness from a live
 * API. Paths are still parsed, so a wrong endpoint shows up as a failure rather
 * than passing silently.
 *
 * @module @super110/adaptor-github/testing/mock-github
 */

import type { GitHubComment, GitHubIssue, GitHubNotification, GitHubUser } from '../wire.ts'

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

/** A thread's opening: the words it was started with, which are not a comment. */
interface Opening {
  readonly body: string
  readonly user: GitHubUser
  readonly createdAt: string
}

export class MockGitHub {
  readonly calls: MockCall[] = []
  /** Comments per thread, oldest first. */
  readonly threads = new Map<string, GitHubComment[]>()
  /** Openings per thread, for the ones a test started with a body. */
  readonly openings = new Map<string, Opening>()
  /** Repository full name per thread, so a notification can be synthesized from a key. */
  readonly repoOf = new Map<string, string>()
  /** Every reaction this account put on a comment, in order. */
  readonly reactions: { commentId: string; content: string }[] = []
  /** Every reaction this account put on a thread opening, in order. */
  readonly openingReactions: { channelId: string; content: string }[] = []
  readonly login: string
  private readonly notifications: GitHubNotification[] = []
  private nextCommentId = 1000

  constructor(options: MockGitHubOptions = {}) {
    this.login = options.login ?? 'octocat'
  }

  /** Make GitHub report activity on one thread at one instant. */
  notify(fullName: string, number: string, at: string, type = 'Issue'): void {
    const channelId = fullName + '#' + number
    const existing = this.notifications.findIndex((n) => n.repository.full_name + '#' + String(n.subject.url?.split('/').pop()) === channelId)
    const last = this.threads.get(channelId)?.at(-1)
    const notification: GitHubNotification = {
      id: String(this.notifications.length + 1),
      unread: true,
      reason: 'mention',
      updated_at: at,
      subject: {
        title: 'thread ' + channelId,
        url: 'https://api.github.com/repos/' + fullName + '/issues/' + number,
        type,
        latest_comment_url: last?.html_url ?? null,
      },
      repository: { full_name: fullName },
    }
    if (existing === -1) this.notifications.push(notification)
    else this.notifications[existing] = notification
  }

  /** Start one thread the way a person does: a title and a body, and no comments. */
  open(fullName: string, number: string, body: string, options: { login?: string; at?: string } = {}): void {
    const channelId = fullName + '#' + number
    this.repoOf.set(channelId, fullName)
    this.openings.set(channelId, {
      body,
      user: { login: options.login ?? 'someone', id: 777, avatar_url: 'https://example.test/a.png' },
      createdAt: options.at ?? new Date().toISOString(),
    })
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
      html_url: 'https://github.test/' + channelId + '#comment-' + String(this.nextCommentId),
    }
    const list = this.threads.get(channelId)
    if (list === undefined) this.threads.set(channelId, [comment])
    else list.push(comment)
    return comment
  }

  /** One thread as GitHub reports it, opening and comment count included. */
  private issueOf(fullName: string, number: string): GitHubIssue {
    const channelId = fullName + '#' + number
    const opening = this.openings.get(channelId)
    const list = this.threads.get(channelId) ?? []
    return {
      id: 900_000 + Number(number),
      number: Number(number),
      title: 'thread ' + channelId,
      body: opening?.body ?? '',
      html_url: 'https://github.test/' + channelId,
      url: 'https://api.github.com/repos/' + fullName + '/issues/' + number,
      comments: list.length,
      updated_at: list.at(-1)?.created_at ?? opening?.createdAt ?? '2026-01-01T00:00:00Z',
      user: opening?.user ?? null,
    }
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
    const issuesMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(url.pathname)
    if (issuesMatch !== null && method === 'GET') {
      const full = (issuesMatch[1] ?? '') + '/' + (issuesMatch[2] ?? '')
      const since = url.searchParams.get('since')
      const listed: GitHubIssue[] = []
      for (const key of new Set([...this.openings.keys(), ...this.threads.keys()])) {
        if (!key.startsWith(full + '#')) continue
        const number = key.slice(full.length + 1)
        listed.push(this.issueOf(full, number))
      }
      listed.sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at))
      const fresh = since === null ? listed : listed.filter((issue) => Date.parse(issue.updated_at) > Date.parse(since))
      return json(fresh)
    }
    const oneIssueMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/([0-9]+)$/.exec(url.pathname)
    if (oneIssueMatch !== null && method === 'GET') {
      const full = (oneIssueMatch[1] ?? '') + '/' + (oneIssueMatch[2] ?? '')
      return json(this.issueOf(full, oneIssueMatch[3] ?? '0'))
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
    const reactionsMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/([0-9]+)\/reactions$/.exec(url.pathname)
    if (reactionsMatch !== null && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { content?: unknown }
      const content = String(body.content ?? '')
      this.reactions.push({ commentId: reactionsMatch[3] ?? '', content })
      return json({ id: this.reactions.length, content }, 201)
    }
    const openingReactionsMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/([0-9]+)\/reactions$/.exec(url.pathname)
    if (openingReactionsMatch !== null && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { content?: unknown }
      const content = String(body.content ?? '')
      const channelId = (openingReactionsMatch[1] ?? '') + '/' + (openingReactionsMatch[2] ?? '') + '#' + (openingReactionsMatch[3] ?? '')
      this.openingReactions.push({ channelId, content })
      return json({ id: this.openingReactions.length, content }, 201)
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
    return json({ message: 'Not Found' }, 404)
  }
}

/** The request body, decoded when it is one. */
function bodyOf(init: RequestInit | undefined): unknown {
  if (init?.body === undefined || init.body === null) return undefined
  const raw = String(init.body)
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}