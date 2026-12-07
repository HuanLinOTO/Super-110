/**
 * GitHub comment → {@link InboundEvent}.
 *
 * Everything GitHub-shaped dies here. Above this line a comment is a trigger
 * with a thread, a sender and some text; nothing downstream knows what a
 * `pull_request` field is.
 *
 * @module @super110/adaptor-github/normalize
 */

import type { AttachmentRef, HistoryEntry, InboundEvent, ThreadRef } from '@super110/core'
import type { GitHubComment, GitHubIssue, GitHubUser } from './wire.ts'

/** The kind this source registers as.
 * Note that a thread channel is always `issue`: GitHub keeps issues and pull
 * requests in one number space, and the same number cannot be both.
 */
export const GITHUB_KIND = 'github'

/** The channel name every thread from this source reports. */
export const GITHUB_CHANNEL = 'issue'

/** Who the token belongs to, as far as recognizing an address depends on it. */
export interface GitHubSelf {
  /** The account login. This is also what an `@` has to name. */
  readonly login: string
  readonly id: string
  /** How this account should be named on the health card. */
  readonly name: string
  readonly avatar?: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: GitHubSelf
  /**
   * The handle an `@` has to carry to wake the model.
   *
   * Empty means the account's own login. It is a separate setting because a
   * deployment may run this adapter on a shared account and still want the
   * trigger to be its own name.
   */
  readonly mention: string
}

/** `owner/repo#123` — the one address an issue comment can be posted to. */
export function channelIdOf(fullName: string, number: string): string {
  return fullName + '#' + number
}

/** One parsed issue address. */
export interface IssueAddress {
  readonly owner: string
  readonly repo: string
  readonly number: string
}

/**
 * Read back what {@link channelIdOf} wrote.
 *
 * Returns undefined rather than guessing: a thread this source did not build
 * is a thread it must refuse, and half an address would post a comment about
 * somebody's bug under somebody else's repository.
 */
export function parseChannelId(channelId: string): IssueAddress | undefined {
  const hash = channelId.lastIndexOf('#')
  if (hash <= 0) return undefined
  const parts = channelId.slice(0, hash).split('/')
  if (parts.length !== 2) return undefined
  const owner = parts[0] ?? ''
  const repo = parts[1] ?? ''
  const number = channelId.slice(hash + 1)
  if (owner === '' || repo === '' || !/^[0-9]+$/.test(number)) return undefined
  return { owner, repo, number }
}

/** The thread one comment belongs to. */
export function threadOf(options: NormalizeOptions, fullName: string, number: string): ThreadRef {
  return {
    source: GITHUB_KIND,
    instance: options.instance,
    channel: GITHUB_CHANNEL,
    channelId: channelIdOf(fullName, number),
  }
}

function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether one comment body addressed the bot.
 *
 * Only an `@` counts. GitHub has no reply-to-bot marker, and treating every
 * comment in a subscribed thread as addressed would make the bot answer two
 * people talking to each other — which is the fastest way to get muted.
 *
 * The lookahead is what keeps `@web` from matching `@webhook`: GitHub logins
 * are made of letters, digits and hyphens, so any of those continuing the run
 * means the mention was somebody else's name.
 *
 * @param body - markdown as written.
 * @param mention - the handle, without the leading `@`.
 */
export function addressedTo(body: string, mention: string): boolean {
  if (mention === '') return false
  return new RegExp('@' + escapeForRegExp(mention) + '(?![a-zA-Z0-9-])', 'i').test(body)
}

/** A person's display name. A login is the identity; this is only what to print. */
export function nameOf(user: GitHubUser | null): string {
  return user === null ? 'ghost' : user.login
}

/**
 * Flatten one comment.
 *
 * @param comment - as GitHub reported it.
 * @param thread - the conversation it belongs to.
 * @param options - instance, self and trigger handle.
 * @returns the trigger, or undefined when it is this account's own comment.
 */
export function normalizeComment(
  comment: GitHubComment,
  thread: ThreadRef,
  options: NormalizeOptions,
): InboundEvent | undefined {
  // A bot that answers itself is an infinite loop with extra steps. GitHub is
  // also where this adapter *is* a person's account, so the account's own
  // comments are the only ones it can safely treat as its own.
  if (comment.user !== null && comment.user.login.toLowerCase() === options.self.login.toLowerCase()) {
    return undefined
  }
  const mention = options.mention === '' ? options.self.login : options.mention
  const attachments: AttachmentRef[] = []
  return {
    eventId: String(comment.id),
    thread,
    sender: {
      id: comment.user === null ? 'ghost' : String(comment.user.id),
      name: nameOf(comment.user),
    },
    text: comment.body,
    attachments,
    addressed: addressedTo(comment.body, mention),
    origin: 'person',
  }
}

/**
 * One comment as history.
 *
 * @param comment - as GitHub reported it.
 * @returns the entry the model reads when somebody says "这个".
 */
export function historyEntryOf(comment: GitHubComment): HistoryEntry {
  return {
    id: String(comment.id),
    at: Date.parse(comment.created_at),
    sender: {
      id: comment.user === null ? 'ghost' : String(comment.user.id),
      name: nameOf(comment.user),
    },
    text: comment.body,
    attachments: [],
  }
}

/**
 * A thread's opening, when it was addressed to this account.
 *
 * An issue is started with a body, and an `@` written there is the most direct
 * way a person ever asks this bot for something — GitHub sends the mention
 * notification for it. It is not a comment, though: nothing in the comment
 * stream carries it, so a source that only reads comments never hears the one
 * request a fresh thread contains.
 *
 * Only a thread nobody has commented on is read this way. Once people are
 * talking, the opening is context, and handing it over again on the next start
 * would be the bot answering a conversation it already had.
 *
 * @param issue - the thread as GitHub reported it.
 * @param thread - the conversation it belongs to.
 * @param options - instance, self and trigger handle.
 * @returns the trigger, or undefined when the opening is not addressed here.
 */
export function normalizeIssueBody(
  issue: GitHubIssue,
  thread: ThreadRef,
  options: NormalizeOptions,
): InboundEvent | undefined {
  if (issue.comments > 0) return undefined
  // Same rule as a comment: this adapter is a person's account, and a body it
  // wrote itself cannot be a request to itself.
  if (issue.user !== null && issue.user.login.toLowerCase() === options.self.login.toLowerCase()) {
    return undefined
  }
  const mention = options.mention === '' ? options.self.login : options.mention
  if (!addressedTo(issue.body, mention)) return undefined
  return {
    // Prefixed so an opening and the first comment of the same thread cannot
    // ever share an id: the two id spaces are unrelated.
    eventId: 'issue:' + String(issue.id),
    thread,
    sender: {
      id: issue.user === null ? 'ghost' : String(issue.user.id),
      name: nameOf(issue.user),
    },
    text: issue.body,
    attachments: [],
    addressed: true,
    origin: 'person',
  }
}
