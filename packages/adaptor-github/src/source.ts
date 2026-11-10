/**
 * The GitHub source: one token, one poll loop, one address space of issues and
 * pull requests.
 *
 * It owns three pieces of platform state and nothing else: the poll loop, who
 * the token belongs to (an `@` has to be recognized), and one bookmark per
 * thread saying how far it has been read.
 *
 * The architecture is forced by one fact: GitHub has no server push without a
 * public HTTPS endpoint. Notifications are the substitute — they are readable
 * with a plain token, they name every thread with new activity, and they are
 * thread-sized rather than message-sized. So a tick asks GitHub *where* to
 * look, then asks each of those threads *what* was said.
 *
 * @module @super110/adaptor-github/source
 */

import { RecentTraffic } from '@super110/core'
import { GitHubDevice, type DeviceCode, type DevicePoll } from './device.ts'
import type {
  DeliverReceipt,
  HistoryEntry,
  OutboundAttachmentRef,
  OutboundMessage,
  Source,
  SourceHost,
  SourceStatus,
  ThreadRef,
} from '@super110/core'
import { GitHubApi, GitHubApiError } from './api.ts'
import {
  GITHUB_KIND,
  historyEntryOf,
  normalizeComment,
  parseChannelId,
  threadOf,
  type GitHubSelf,
  type NormalizeOptions,
} from './normalize.ts'
import type { GitHubComment, GitHubNotification } from './wire.ts'

/**
 * Comment bodies GitHub accepts.
 *
 * Its own limit is 65536 characters; this leaves room for a markdown wrapper
 * being counted differently. A rejected comment loses the whole answer, so the
 * margin is worth more than the last few hundred characters.
 */
const MAX_BODY_CHARS = 60_000

/** Subjects whose comment stream is reachable over REST. */
const COMMENTABLE = new Set(['Issue', 'PullRequest'])

export interface GitHubSourceOptions {
  readonly instance: string
  /** A personal access token. Every call, including the outbound comment, is made as its owner. */
  readonly token: string
  readonly apiBaseUrl: string
  /** How often to ask GitHub where there is new activity. */
  readonly pollIntervalMs: number
  /** How long to wait before asking again after a failure GitHub did not explain. */
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  /** The handle an `@` has to carry; empty means the account's own login. */
  readonly mention: string
  /** `owner/repo` allowlist. Empty means every thread GitHub notifies about. */
  readonly repos: readonly string[]
  /**
   * How to obtain a credential when `token` is empty.
   *
   * Absent means this deployment only ever runs on a token somebody pasted into
   * the form — which is a legitimate shape, so it is not an error.
   */
  readonly signIn?: SignInOptions
  /** Where a token obtained by {@link SignInOptions} goes, so the next boot does not ask again. */
  readonly onToken?: (token: string) => void | Promise<void>
  /** Injection point: tests put a fake GitHub in place of the network. */
  readonly fetch?: typeof globalThis.fetch
}

/** What the device flow needs beyond the credential it produces. */
export interface SignInOptions {
  /** The OAuth App's client id. Public: this flow has no client secret. */
  readonly clientId: string
  /** The host serving the login pages, for example `https://github.com`. */
  readonly webBaseUrl: string
  /** What the token may do. */
  readonly scope: string
}

/** The number at the end of `/repos/o/r/issues/12`, or undefined. */
function issueNumberIn(url: string): string | undefined {
  const tail = url.slice(url.lastIndexOf('/') + 1)
  return /^[0-9]+$/.test(tail) ? tail : undefined
}

export class GitHubSource implements Source {
  readonly kind = GITHUB_KIND
  readonly instance: string
  private readonly api: GitHubApi
  /** Each thread's last settled `updated_at`, in epoch ms: everything up to here is handled. */
  private readonly floors = new Map<string, number>()
  /**
   * Highest comment id already handed over, per thread.
   *
   * `since` is second-granular, so the same comment can arrive in two windows.
   * This is what makes the second arrival a no-op.
   */
  private readonly watermarks = new Map<string, number>()
  /** Subject types already reported as unreadable, so a tick does not repeat itself. */
  private readonly unsupported = new Set<string>()
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private self: GitHubSelf = { login: '', id: '', name: '' }
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  /** How many notifications the last pass found, or undefined before the first one lands. */
  private seen: number | undefined
  private readonly aborted = new AbortController()
  private loop: Promise<void> | undefined

  constructor(
    private readonly options: GitHubSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.api = new GitHubApi({
      token: options.token,
      baseUrl: options.apiBaseUrl,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
  }

  /**
   * The one line the card prints under the account name.
   *
   * A failure explains itself and wins. A working instance has to explain the
   * thing a failure cannot: what it is sitting there waiting for. "Connected" on
   * its own is the whole reason this page needed a guide — the adapter is
   * connected to a notification stream, and a stream with nothing in it looks
   * exactly like one that is broken.
   *
   * @param handle - the login an `@` has to carry, or empty when it is unknown.
   * @returns the line, or undefined when there is nothing truer than the endpoint.
   */
  private standing(handle: string): string | undefined {
    if (this.detail !== undefined) return this.detail
    if (this.link !== 'up') return undefined
    const waiting = handle === '' ? '等一条 @' : '等 @' + handle
    if (this.seen === undefined) return waiting
    return waiting + ' · 通知' + (this.seen === 0 ? '流空着' : ' ' + this.seen + ' 条')
  }

  /**
   * Where this account stands, and what has moved through it lately.
   *
   * `self` stays absent until `/user` answers: a card claiming a login it has
   * not confirmed is a card that lies exactly when something is wrong.
   */
  status(): SourceStatus {
    const standing = this.standing(this.options.mention === '' ? this.self.login : this.options.mention)
    return {
      link: this.link,
      ...(standing === undefined ? {} : { detail: standing }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.self.login === '' ? {} : { self: { id: this.self.id, name: this.self.name, ...(this.self.avatar === undefined ? {} : { avatar: this.self.avatar }) } }),
      endpoint: this.options.apiBaseUrl,
    }
  }

  /**
   * Begin polling.
   *
   * Deliberately does not wait for the first answer. A round trip to GitHub can
   * take twenty seconds from some networks, and `start` is called while the
   * whole profile is coming up — blocking it on a remote API makes every other
   * plugin wait for the slowest one. The card says "connecting" until the first
   * pass lands, which is the truth.
   */
  async start(): Promise<void> {
    this.link = 'connecting'
    this.detail = undefined
    this.loop = this.run()
  }

  async stop(): Promise<void> {
    this.aborted.abort()
    await this.loop?.catch(() => undefined)
    this.loop = undefined
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Deliver one message into one of this source's threads.
   *
   * The comment is posted as the token's owner, which is the whole design: this
   * adapter *is* a person's account, and the people in the thread see that
   * account answer.
   *
   * @throws when the thread belongs to another source, or carries no issue address.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error('github/' + this.instance + ': refusing to deliver to a "' + thread.source + '/' + thread.instance + '" thread')
    }
    const address = parseChannelId(thread.channelId)
    if (address === undefined) {
      throw new Error('github: "' + thread.channelId + '" is not an issue address this source can post to')
    }
    const body = this.renderBody(message)
    if (body === '') throw new Error('github: refusing to deliver an empty message')
    const comment = await this.api.createComment(address.owner, address.repo, address.number, body)
    this.outbound.hit()
    return { thread, messageId: String(comment.id) }
  }

  /**
   * Read the last few comments of one thread.
   *
   * Ambient traffic is dropped before it reaches the model, so the lead-up to a
   * question cannot be remembered — it has to be fetched at the moment somebody
   * finally asks.
   */
  async history(thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]> {
    const address = parseChannelId(thread.channelId)
    if (address === undefined) return []
    const issueUrl = '/repos/' + address.owner + '/' + address.repo + '/issues/' + address.number
    try {
      // GitHub answers oldest first and offers no reverse order, so the recent
      // end only exists at the end of the list. Walking it is bounded: a thread
      // longer than this has already outgrown a prompt.
      const all: GitHubComment[] = []
      for (let page = 1; page <= HISTORY_PAGES; page += 1) {
        const batch = await this.api.comments(issueUrl, { perPage: 100, page })
        all.push(...batch)
        if (batch.length < 100) break
      }
      return all.slice(-limit).map(historyEntryOf)
    } catch (error) {
      this.host.log('warn', 'reading history failed', error)
      return []
    }
  }

  /** Read one comment back by id, which is how a quoted comment is resolved. */
  async message(thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined> {
    const address = parseChannelId(thread.channelId)
    if (address === undefined) return undefined
    try {
      return historyEntryOf(await this.api.comment(address.owner, address.repo, messageId))
    } catch (error) {
      this.host.log('warn', 'reading comment ' + messageId + ' failed', error)
      return undefined
    }
  }


  /** Ask GitHub who we are. A refusal leaves the account unnamed rather than guessed. */
  private async loadSelf(): Promise<void> {
    try {
      const account = await this.api.account()
      this.self = {
        login: account.login,
        id: String(account.id),
        name: account.name ?? account.login,
        ...(account.avatar_url === undefined ? {} : { avatar: account.avatar_url }),
      }
    } catch (error) {
      this.host.log('warn', 'GET /user failed; an @ by login will not be recognized until it succeeds', error)
    }
  }

  /** The polling half: who we are, then tick, sleep, repeat, and never let one failure end it. */
  private async run(): Promise<void> {
    if (!(await this.signIn())) return
    await this.loadSelf()
    this.host.log('info', 'polling ' + this.options.apiBaseUrl + ' as ' + (this.self.name === '' ? 'an unnamed account' : this.self.name))
    while (!this.aborted.signal.aborted) {
      let failure: unknown
      try {
        await this.tick()
        this.link = 'up'
        this.detail = undefined
      } catch (error) {
        failure = error
        this.link = 'down'
        this.detail = describe(error)
        this.host.log('warn', 'polling failed', error)
      }
      await this.wait(failure === undefined ? this.options.pollIntervalMs : this.retryDelayOf(failure))
    }
  }

  /**
   * Make sure there is a credential before anything asks GitHub a question.
   *
   * A deployment with a token skips this entirely. A deployment without one has
   * two honest answers: say so, or walk the device flow. Saying so is the right
   * answer when nobody configured an OAuth App — inventing a client id is not
   * this package's business.
   *
   * @returns whether there is a credential to poll with.
   */
  private async signIn(): Promise<boolean> {
    if (this.options.token !== '') return true
    const signIn = this.options.signIn
    if (signIn === undefined) {
      this.link = 'down'
      this.detail = '没有令牌，也没有配 OAuth App 的 client id'
      return false
    }
    return this.deviceSignIn(signIn)
  }

  /**
   * Trade a short code for a token, showing the code while a person types it.
   *
   * This is the connection guide, in the one place somebody will actually look:
   * the card carries the address and the code, the person does the single thing
   * a browser is needed for, and the card turns into a working adapter without
   * anybody pasting a secret anywhere.
   *
   * @param signIn - the OAuth App and the scope to ask for.
   * @returns whether a token arrived before the code expired.
   */
  private async deviceSignIn(signIn: SignInOptions): Promise<boolean> {
    const device = new GitHubDevice({
      clientId: signIn.clientId,
      webBaseUrl: signIn.webBaseUrl,
      scope: signIn.scope,
      requestTimeoutMs: this.options.requestTimeoutMs,
      ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
    })
    let code: DeviceCode
    try {
      code = await device.begin()
    } catch (error) {
      this.link = 'down'
      this.detail = describe(error)
      this.host.log('warn', 'could not start the device flow', error)
      return false
    }
    this.link = 'connecting'
    let intervalMs = code.intervalMs
    while (!this.aborted.signal.aborted) {
      const page = code.verificationUri.replace('https://', '').replace('http://', '')
      this.detail = '去 ' + page + ' 输 ' + code.userCode
      await this.wait(intervalMs)
      if (this.aborted.signal.aborted) return false
      // Checked before polling rather than after: an expired code answers with a
      // state this loop has already left, and asking anyway spends a request to
      // learn something the clock already knows.
      if (Date.now() >= code.expiresAt) {
        this.link = 'down'
        this.detail = '验证码过期了，点重连换一个'
        return false
      }
      let poll: DevicePoll
      try {
        poll = await device.poll(code)
      } catch (error) {
        // A failed poll is not an answer from the person: the code is still good
        // and the loop keeps asking.
        this.host.log('warn', 'device poll failed', error)
        continue
      }
      if (poll.state === 'ready') {
        this.api.setToken(poll.token)
        this.detail = undefined
        this.host.log('info', 'signed in with the device flow')
        try {
          await this.options.onToken?.(poll.token)
        } catch (error) {
          this.host.log('warn', 'the new token could not be saved; it works until this process restarts', error)
        }
        return true
      }
      if (poll.state === 'slow_down') {
        intervalMs = poll.intervalMs
        continue
      }
      if (poll.state === 'denied') {
        this.link = 'down'
        this.detail = '授权被拒绝了，点重连再来一次'
        return false
      }
      // The only state left is expired.
      this.link = 'down'
      this.detail = '验证码过期了，点重连换一个'
      return false
    }
    return false
  }

  /** One pass: where is there new activity, and what was said there. */
  private async tick(): Promise<void> {
    const notifications = await this.api.notifications(50)
    // Kept for the card, not for the loop: the count is the only evidence a
    // person has that a silent adapter is still asking.
    this.seen = notifications.length
    for (const notification of notifications) {
      if (this.aborted.signal.aborted) return
      await this.follow(notification)
    }
  }

  /** Read one notification's thread and hand over anything said since last time. */
  private async follow(notification: GitHubNotification): Promise<void> {
    const issueUrl = notification.subject.url
    if (issueUrl === null) return
    if (!COMMENTABLE.has(notification.subject.type)) {
      // Discussions, releases and advisories have no REST comment stream. Said
      // once per type, because a tick repeats this every minute.
      if (!this.unsupported.has(notification.subject.type)) {
        this.unsupported.add(notification.subject.type)
        this.host.log('info', 'skipping ' + notification.subject.type + ' threads: no REST comment stream')
      }
      return
    }
    const fullName = notification.repository.full_name
    if (this.options.repos.length > 0 && !this.options.repos.includes(fullName)) return
    const number = issueNumberIn(issueUrl)
    if (number === undefined) return

    const channelId = fullName + '#' + number
    const settled = Date.parse(notification.updated_at)
    if (!Number.isFinite(settled)) return
    const floor = this.floors.get(channelId)

    // First sight of a thread: remember where it stands and say nothing. A bot
    // that arrives mid-conversation must not answer the backlog — and it must
    // not spend a request learning that either. A deployment watching fifty
    // threads would otherwise open fifty calls before it could answer anyone.
    if (floor === undefined) {
      this.floors.set(channelId, settled)
      return
    }
    // GitHub already told us nothing moved. That is the whole point of reading
    // notifications first: most ticks end here, having spent one request.
    if (settled <= floor) return

    const comments = await this.api.comments(issueUrl, { perPage: 100, since: new Date(floor).toISOString() })
    const thread = threadOf(this.normalizeOptions, fullName, number)
    const known = this.watermarks.get(channelId) ?? 0
    for (const comment of comments) {
      // Two filters, because two different things repeat: `since` is
      // second-granular and hands back the comment that set the floor, and the
      // id guard covers a window fetched twice.
      if (comment.id <= known) continue
      const at = Date.parse(comment.created_at)
      if (Number.isFinite(at) && at <= floor) continue
      const event = normalizeComment(comment, thread, this.normalizeOptions)
      if (event !== undefined) {
        this.inbound.hit()
        await this.host.ingest(event)
      }
      // Advanced per comment rather than once for the batch: a crash in between
      // had rather see one comment twice than never.
      this.watermarks.set(channelId, comment.id)
    }
    this.floors.set(channelId, settled)
  }

  /** The options every normalization needs, assembled once. */
  private get normalizeOptions(): NormalizeOptions {
    return { instance: this.options.instance, self: this.self, mention: this.options.mention }
  }

  /**
   * Turn one outbound message into a comment body.
   *
   * A URL attachment becomes markdown and works. A local file cannot: a comment
   * has no upload, and GitHub does not fetch from this machine. That case is
   * reported rather than silently dropped — the person waiting in the thread is
   * owed the knowledge that something did not arrive.
   */
  private renderBody(message: OutboundMessage): string {
    const parts: string[] = []
    const text = message.text ?? ''
    if (text.trim() !== '') parts.push(text.trim())
    const dropped: string[] = []
    for (const attachment of message.attachments ?? []) {
      const resolved = resolve(attachment)
      if (!/^https?:\/\//i.test(resolved.path)) {
        dropped.push(resolved.name ?? resolved.path)
        continue
      }
      const label = resolved.name ?? (resolved.kind === 'image' ? 'image' : 'file')
      parts.push(resolved.kind === 'image' ? '![' + label + '](' + resolved.path + ')' : '[' + label + '](' + resolved.path + ')')
    }
    if (dropped.length > 0) {
      this.host.log('warn', 'a comment cannot carry a local file; not attached: ' + dropped.join(', '))
    }
    return parts.join('\n\n').slice(0, MAX_BODY_CHARS)
  }

  /** How long to wait after a failure: GitHub's own reset when it named one. */
  private retryDelayOf(error: unknown): number {
    if (error instanceof GitHubApiError) {
      if (error.retryAfterMs !== undefined) return error.retryAfterMs
      // A bad token does not fix itself in five seconds, and a loop that asks
      // every five seconds is what gets a client rate-limited to zero.
      if (error.isAuthProblem) return AUTH_BACKOFF_MS
    }
    return this.options.reconnectDelayMs
  }

  /** Sleep, but wake immediately when the loop is told to stop. */
  private wait(ms: number): Promise<void> {
    if (this.aborted.signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const signal = this.aborted.signal
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}

/** How many pages of comments a history read will walk before giving up on the rest. */
const HISTORY_PAGES = 5

/** How long a loop waits after the token was refused. */
const AUTH_BACKOFF_MS = 5 * 60_000

function resolve(attachment: OutboundAttachmentRef): { kind: 'image' | 'file'; path: string; name?: string } {
  return typeof attachment === 'string' ? { kind: 'image', path: attachment } : attachment
}


function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'polling failed'
}
