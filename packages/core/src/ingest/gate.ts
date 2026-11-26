/**
 * The fast path: the deterministic filter that decides whether a message is
 * worth waking the model at all.
 *
 * This is code, not prompt. A bot that sits in twenty-one groups and answers
 * every message in all of them is not being helpful — it is spending a team's
 * attention and its operator's money on traffic nobody addressed to it. The
 * order below matters: cheapest and most categorical answers first.
 *
 * @module @super110/core/ingest/gate
 */

import type { ThreadRef, Trigger } from '../domain/model.ts'
import { threadKey } from '../domain/model.ts'
import { specNamesThread } from '../domain/list-spec.ts'
import { check } from '../permission/fence.ts'

/** How the two lists below are read: the sessions they name are the only ones, or the only ones not. */
export type ListenMode = 'allowlist' | 'denylist'

/** Which conversations the deployment opened to the bot, and who may speak in them. */
export interface IngestPolicy {
  /** Whether {@link IngestPolicy.listen} admits what it names, or excludes it. Absent reads as {@link ListenMode} allowlist. */
  readonly listenMode?: ListenMode
  /**
   * The conversations this deployment opened to the bot.
   *
   * One list for every kind of conversation rather than one per channel kind: a
   * group, a private chat and a GitHub issue are the same decision — is this one
   * of mine — and the address says which it is. One field per channel kind meant
   * a platform with a new kind had to add a new config field before any of its
   * conversations could be named at all.
   *
   * An entry is a bare channel id or the full
   * `source:instance:channel:channelId` address; see `parseListSpec`.
   */
  readonly listen: readonly string[]
  /**
   * Groups where only an administrator may wake the bot.
   *
   * A group can be worth listening to without being worth answering for every
   * member: a support room wants the bot reachable by staff, not by anyone who
   * wanders in. Empty means every member may wake it.
   */
  readonly adminOnlyGroups?: readonly string[]
  /** The bot's owners: privileged everywhere, including in admin-only groups. */
  readonly owners?: readonly string[]
  /** Uids that rank as an administrator. */
  readonly admins?: readonly string[]
  /** Capability to minimum role, overriding the built-in table. */
  readonly permissionPolicy?: Readonly<Record<string, string>>
}

/** Why a message did not wake the model. */
export type DropReason =
  /** The bot's own message came back. Answering it is an infinite loop. */
  | 'self'
  /** A reconnect replayed something already handled. */
  | 'duplicate'
  /** The conversation is not on the configured list. */
  | 'not-listening'
  /** Nobody addressed the bot, and no ticket is following this thread. */
  | 'ambient'
  /** The group is admin-only and the sender is neither an admin nor an owner. */
  | 'not-authorized'

export type IngestDecision = { readonly action: 'wake' } | { readonly action: 'drop'; readonly reason: DropReason }

/**
 * Bounded memory of recently seen trigger ids.
 *
 * Bounded because an unbounded set of every message ever is a slow leak in a
 * process that never restarts. Insertion order is the eviction order.
 */
export class SeenTriggers {
  private readonly ids = new Set<string>()

  constructor(private readonly limit = 4096) {}

  has(id: string): boolean {
    return this.ids.has(id)
  }

  /** Record an id, evicting the oldest once the bound is reached. */
  add(id: string): void {
    if (this.ids.has(id)) return
    this.ids.add(id)
    if (this.ids.size > this.limit) {
      const oldest = this.ids.values().next()
      if (oldest.done !== true) this.ids.delete(oldest.value)
    }
  }

  get size(): number {
    return this.ids.size
  }
}

/** Whether this thread passes the listening list, read the way the deployment chose to read it. */
export function isListenedThread(thread: ThreadRef, policy: IngestPolicy): boolean {
  const listed = (policy.listen ?? []).some((spec) => specNamesThread(spec, thread))
  return policy.listenMode === 'denylist' ? !listed : listed
}

/**
 * Whether this sender may wake the bot in this thread.
 *
 * Admin-only is checked before the follow-up fan-out on purpose: a group that
 * restricts who may *ask* also restricts who may redirect a running job, and
 * deciding that after handing the message to a worker would leave the worker
 * listening to strangers.
 *
 * The decision itself lives in the permission fence rather than here: "may this
 * person wake the bot" is one question with one table of answers, and the panel
 * and the tools ask the same question with a different capability name.
 *
 * @param trigger - the inbound event.
 * @param policy - the listening policy.
 * @returns true when the sender is allowed to wake the bot here.
 */
export function maySpeak(trigger: Trigger, policy: IngestPolicy): boolean {
  return check(
    'chat.wake',
    { id: trigger.sender.id, ...trigger.sender.roles === undefined ? {} : { roles: trigger.sender.roles } },
    {
      owners: policy.owners ?? [],
      admins: policy.admins ?? [],
      adminOnlyGroups: policy.adminOnlyGroups ?? [],
      ...policy.permissionPolicy === undefined ? {} : { overrides: policy.permissionPolicy },
    },
    {
      channel: trigger.thread.channel,
      channelId: trigger.thread.channelId,
      source: trigger.thread.source,
      instance: trigger.thread.instance,
    },
  ).allowed
}

export interface IngestGateInput {
  readonly trigger: Trigger
  readonly policy: IngestPolicy
  readonly seen: SeenTriggers
  /** Active ticket keys: a following ticket outranks every filter below it. */
  readonly followedThreads?: ReadonlySet<string>
  /**
   * Whether this event is calling the bot.
   *
   * Defaults to `trigger.addressed`, which is the snapshot a source computed
   * while normalizing. The orchestrator passes the live source's own answer
   * instead, because "somebody replied to the bot's message" can depend on what
   * that source has sent since — see `Source.admits`.
   */
  readonly called?: (trigger: Trigger) => boolean
}

/**
 * Decide what to do with one inbound trigger.
 *
 * @param input - the trigger, the listening policy, and what is being followed.
 * @returns whether to wake the model, or why not.
 */
export function decideIngest(input: IngestGateInput): IngestDecision {
  const { trigger, policy, seen } = input

  if (trigger.origin === 'bot') return { action: 'drop', reason: 'self' }
  if (seen.has(trigger.id)) return { action: 'drop', reason: 'duplicate' }
  // A wake is the source's own scheduler speaking: there is no person to
  // authorize and no listening list to consult, so only the source that raised
  // it can vouch for it, the same way it vouches for a summons.
  if (trigger.origin === 'wake') {
    return (input.called?.(trigger) ?? trigger.addressed) === true
      ? { action: 'wake' }
      : { action: 'drop', reason: 'not-authorized' }
  }
  if (!isListenedThread(trigger.thread, policy)) return { action: 'drop', reason: 'not-listening' }
  if (!maySpeak(trigger, policy)) return { action: 'drop', reason: 'not-authorized' }

  // A ticket already working this thread gets the message whether or not the bot
  // was addressed: the worker asked for it, so it belongs to the worker.
  if (input.followedThreads?.has(threadKey(trigger.thread)) === true) return { action: 'wake' }

  // Ambient traffic in a listened group is not a request. Later phases keep it
  // in a recent-messages ring so a worker can be given the lead-up; it never
  // wakes the model on its own.
  if ((input.called?.(trigger) ?? trigger.addressed) !== true) return { action: 'drop', reason: 'ambient' }

  return { action: 'wake' }
}
