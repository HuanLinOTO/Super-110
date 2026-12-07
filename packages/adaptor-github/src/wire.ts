/**
 * The GitHub REST shapes this adapter touches, and nothing else.
 *
 * Only fields that change a decision are declared. GitHub returns far more,
 * and a type mirroring the whole payload is a type that has to be maintained
 * every time the API grows a field nobody here reads.
 *
 * @module @super110/adaptor-github/wire
 */

/** An account, as it appears on a comment. */
export interface GitHubUser {
  readonly login: string
  readonly id: number
  readonly avatar_url?: string
}

/** Which repository a thread belongs to. `full_name` is `owner/repo`. */
export interface GitHubRepository {
  readonly full_name: string
}

/**
 * What a notification is about.
 *
 * `url` is the REST address of the issue or pull request — the one thing that
 * turns a notification into something this adapter can read. It is null for
 * subjects with no REST representation at all (a release, an advisory), which
 * is exactly the case this adapter cannot follow.
 */
export interface GitHubSubject {
  readonly title: string
  readonly url: string | null
  /** `Issue`, `PullRequest`, `Discussion`, `Release`, `Commit`, ... */
  readonly type: string
  readonly latest_comment_url: string | null
}

/**
 * One notification: GitHub's own answer to "something happened where you are".
 *
 * Notifications are the only inbound signal that needs neither a public
 * address nor a webhook, which is what lets this adapter run behind any NAT.
 * They are thread-sized rather than message-sized, so the comment itself still
 * has to be fetched — that is the whole architecture of this source in one
 * sentence.
 */
export interface GitHubNotification {
  readonly id: string
  readonly unread: boolean
  /** `mention`, `comment`, `subscribed`, `review_requested`, ... */
  readonly reason: string
  /** ISO instant of the thread's last activity. */
  readonly updated_at: string
  readonly subject: GitHubSubject
  readonly repository: GitHubRepository
}

/** One comment on an issue or a pull request. */
export interface GitHubComment {
  readonly id: number
  readonly body: string
  /** Null when the author's account has been deleted. */
  readonly user: GitHubUser | null
  readonly created_at: string
  readonly html_url: string
}

/**
 * An issue or a pull request.
 *
 * GitHub keeps both in one table and one number space, which is why this
 * adapter does not need to tell them apart to address a thread.
 */
export interface GitHubIssue {
  readonly id: number
  readonly number: number
  readonly title: string
  /** The opening: the words the thread was started with, which are not a comment. */
  readonly body: string
  readonly html_url: string
  /** REST address of the thread itself, which is what its comments hang off. */
  readonly url: string
  /** How many comments the thread has collected. Zero means the opening is all there is. */
  readonly comments: number
  /** ISO instant of the thread's last activity; the only field a poll compares. */
  readonly updated_at: string
  /** Present exactly when this "issue" is also a pull request. */
  readonly pull_request?: unknown
  readonly user: GitHubUser | null
}

/** What `/user` says about the token's owner. */
export interface GitHubAccount {
  readonly login: string
  readonly id: number
  readonly name?: string | null
  readonly avatar_url?: string
}
