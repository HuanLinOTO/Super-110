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
  normalizeIssueBody,
  parseChannelId,
  threadOf,
  type GitHubSelf,
  type NormalizeOptions,
} from './normalize.ts'
import type { GitHubComment, GitHubIssue, GitHubNotification } from './wire.ts'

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

/**
 * What the card says when there is no credential to poll with.
 *
 * Exported because the plugin prints the same sentence to the log: a person
 * reading either one is being told the same thing about the same row.
 */
export const NO_CREDENTIAL = '没有令牌：填一个，或先 gh auth login'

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
  /** Injection point: tests put a fake GitHub in place of the network. */
  readonly fetch?: typeof globalThis.fetch
}

/** The number at the end of `/repos/o/r/issues/12`, or undefined. */
function issueNumberIn(url: string): string | undefined {
  const tail = url.slice(url.lastIndexOf('/') + 1)
  return /^[0-9]+$/.test(tail) ? tail : undefined
}

/** `owner/repo` as its two halves, or undefined when it is not one. */
function splitRepo(fullName: string): { readonly owner: string; readonly repo: string } | undefined {
  const cut = fullName.indexOf('/')
  if (cut <= 0 || cut === fullName.length - 1) return undefined
  return { owner: fullName.slice(0, cut), repo: fullName.slice(cut + 1) }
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
  /** Repositories already reported as not being `owner/repo`, so the warning lands once. */
  private readonly misnamed = new Set<string>()
  /**
   * When each watched repository was last asked, ISO, as the cursor for that
   * question. Kept per repository rather than one clock for all of them: a
   * repository that fails to list must not drag the others backwards.
   */
  private readonly repoSince = new Map<string, string>()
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
    if (this.options.token === '') {
      // Nothing was handed over, so nothing can be asked. Going down with a
      // reason rather than returning silently keeps the card on the settings
      // page — the card is the only place this adapter explains itself, and a
      // source that never started has no card at all.
      this.link = 'down'
      this.detail = NO_CREDENTIAL
      return
    }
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
    if (this.options.repos.length > 0) await this.watchRepos()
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
    const settled = Date.parse(notification.updated_at)
    if (!Number.isFinite(settled)) return
    // No baseline: a thread a notification hands over is one whose backlog is
    // already history, and reading it would be exactly the wrong first move.
    await this.visit(fullName, number, issueUrl, settled)
  }

  /**
   * Ask each watched repository what moved since the last time it was asked.
   *
   * Notifications only carry threads GitHub decided this account should hear
   * about, and it never tells an account about its own repository's own
   * traffic — commenting on your own issue notifies nobody. Naming a repository
   * is the operator saying "watch this one whether or not GitHub thinks I care",
   * and this keeps that promise for one request per repository per tick.
   */
  private async watchRepos(): Promise<void> {
    for (const fullName of this.options.repos) {
      if (this.aborted.signal.aborted) return
      const address = splitRepo(fullName)
      if (address === undefined) {
        // Once each, not once a minute: a typo in a form should not become a
        // log that scrolls itself.
        if (!this.misnamed.has(fullName)) {
          this.misnamed.add(fullName)
          this.host.log('warn', '"' + fullName + '" is not owner/repo, so it is not watched')
        }
        continue
      }
      const since = this.repoSince.get(fullName) ?? new Date().toISOString()
      // Stamped before the call rather than after: a slow round trip must not
      // hide everything that happened while it was in flight.
      this.repoSince.set(fullName, new Date().toISOString())
      let issues: GitHubIssue[]
      try {
        issues = await this.api.issues(address.owner, address.repo, since)
      } catch (error) {
        // One unreachable repository is not every repository: the others still
        // deserve their turn, and the next tick retries this one.
        this.host.log('warn', 'listing issues of ' + fullName + ' failed', error)
        continue
      }
      const baseline = Date.parse(since)
      for (const issue of issues) {
        if (this.aborted.signal.aborted) return
        const settled = Date.parse(issue.updated_at)
        if (!Number.isFinite(settled)) continue
        // The issue itself is handed down: listing it already answered what its
        // opening says, so the first visit need not ask again.
        await this.visit(fullName, String(issue.number), issue.url, settled, { baseline, issue })
      }
    }
  }

  /**
   * One thread: hand over what was said after its bookmark, then move the bookmark.
   *
   * @param fullName - `owner/repo`.
   * @param number - issue or pull request number.
   * @param issueUrl - REST address of the thread itself.
   * @param settled - the thread's `updated_at`, in epoch ms.
   * @param details - where the bookmark starts when this thread is being met
   *   for the first time (absent means "as of now", which is right for a thread
   *   a notification delivered), plus the issue when the caller already listed
   *   it and so already knows what its opening says.
   */
  private async visit(
    fullName: string,
    number: string,
    issueUrl: string,
    settled: number,
    details: { readonly baseline?: number; readonly issue?: GitHubIssue } = {},
  ): Promise<void> {
    const channelId = fullName + '#' + number
    if (this.floors.get(channelId) === undefined) {
      // A bot that arrives mid-conversation must not answer the backlog, and it
      // must not open a comment stream to learn that either: most threads it
      // meets are silent, and a page of somebody's history is not a trigger.
      // The opening is read here and only here, because a thread a person just
      // started has nothing else in it.
      this.floors.set(channelId, details.baseline ?? settled)
      await this.opening(fullName, number, details.issue)
    }
    const floor = this.floors.get(channelId) as number
    // Nothing moved, or nothing moved since this adapter started watching. That
    // is the whole point of reading notifications first: most ticks end here,
    // having spent one request for the entire account.
    if (settled <= floor) return

    const address = splitRepo(fullName)
    if (address === undefined) return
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
        // An eye before the work. The person who wrote the comment is staring at
        // a thread that a model will take a while to answer, and "somebody read
        // this" is the one true thing that can be said right away.
        if (event.addressed) {
          await this.acknowledge('comment ' + String(comment.id), () =>
            this.api.react(address.owner, address.repo, String(comment.id), 'eyes'),
          )
        }
        this.inbound.hit()
        await this.host.ingest(event)
      }
      // Advanced per comment rather than once for the batch: a crash in between
      // had rather see one comment twice than never.
      this.watermarks.set(channelId, comment.id)
    }
    this.floors.set(channelId, settled)
  }

  /**
   * Mark what called the bot as seen, and never let that be the reason it is lost.
   *
   * A reaction can fail for reasons the message path does not care about: a
   * token without write access, a locked thread, a hiccup. All of those are
   * logged and dropped, because the eye is a courtesy and not a precondition.
   *
   * @param what - the thing being reacted to, for the log line.
   * @param react - the call that puts the eye there.
   */
  private async acknowledge(what: string, react: () => Promise<unknown>): Promise<void> {
    try {
      await react()
    } catch (error) {
      this.host.log('warn', 'could not react to ' + what, error)
    }
  }

  /**
   * Read a thread's opening, when the opening is all the thread has to say.
   *
   * An issue is started with a body, and an `@` written there is the most
   * direct way a person ever asks this bot for something. It is not a comment
   * though, and nothing in the comment stream carries it: a source that only
   * reads comments steps over the one request a fresh thread contains.
   *
   * The judgement itself lives in `normalizeIssueBody`, which refuses a thread
   * people have already commented on: there the opening is context, and
   * handing it over again on the next start would be this bot answering a
   * conversation it already had.
   *
   * @param fullName - `owner/repo`.
   * @param number - issue or pull request number.
   * @param known - the issue, when the caller listed it and already has it.
   */
  private async opening(fullName: string, number: string, known?: GitHubIssue): Promise<void> {
    const address = splitRepo(fullName)
    if (address === undefined) return
    let issue = known
    if (issue === undefined) {
      try {
        issue = await this.api.issue(address.owner, address.repo, number)
      } catch (error) {
        // The comment path does not depend on this, so a refused read is a
        // missed opening rather than a broken tick.
        this.host.log('warn', 'reading the opening of ' + fullName + '#' + number + ' failed', error)
        return
      }
    }
    const event = normalizeIssueBody(issue, threadOf(this.normalizeOptions, fullName, number), this.normalizeOptions)
    if (event === undefined) return
    await this.acknowledge('the opening of ' + fullName + '#' + number, () =>
      this.api.reactToIssue(address.owner, address.repo, number, 'eyes'),
    )
    this.inbound.hit()
    await this.host.ingest(event)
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
