/**
 * The permission fence: the single deterministic answer to "may this subject do
 * this capability, here".
 *
 * One place decides authority. Callers asking their own questions ("is this an
 * owner?") would each get the group and override rules slightly different, so
 * they ask the fence and compare nothing themselves.
 *
 * Pure on purpose — no ctx, no I/O, nothing from DSH. A fence that can fail on a
 * network call is a fence that can fail open.
 *
 * @module @super110/core/permission/fence
 */

import { specNamesThread } from '../domain/list-spec.ts'
import { CAPABILITIES, DEFAULT_POLICY, ROLE_RANK, isRole, type Capability, type Role } from './roles.ts'

/** The asker, as the platform reported them. */
export interface Subject {
  /** Stable platform id. Empty means the event carried no identity at all. */
  readonly id: string
  /**
   * Platform-supplied labels such as 'owner' or 'admin'. Any other value is
   * ignored: a platform is free to invent roles, the fence only recognizes the
   * two that can raise someone's rank.
   */
  readonly roles?: readonly string[]
}

/** Who is privileged, and what is demanded where. Deployments differ, so it is all policy. */
export interface FencePolicy {
  /** Subject ids that outrank everything. */
  readonly owners?: readonly string[]
  /** Subject ids that may do what admins may do. */
  readonly admins?: readonly string[]
  /**
   * Groups where waking the bot costs more than it does elsewhere.
   *
   * A room can be worth listening to without being worth answering every member
   * in it: a support room wants the bot reachable by staff, not by whoever
   * wanders in.
   */
  readonly adminOnlyGroups?: readonly string[]
  /**
   * Per-capability overrides, keyed by capability name.
   *
   * Values are unvalidated strings because they come from a config file; one
   * that is not a Role is ignored, so a typo falls back to the default instead
   * of taking the whole policy down.
   */
  readonly overrides?: Readonly<Record<string, string>>
}

/** Where the question is being asked. Omitted when the surface has no thread (the panel). */
export interface FenceThread {
  /** Channel kind, e.g. 'group' or 'private'. */
  readonly channel: string
  /** The conversation's id on that platform. */
  readonly channelId: string
  /**
   * Platform the conversation is on, so a list entry naming one is not read as
   * an entry for every platform's group with the same number.
   */
  readonly source?: string
  /** Which configured instance of that platform, for an entry that names one. */
  readonly instance?: string
}

/** What the fence decided, in full — so a caller can log why, not just yes or no. */
export interface Verdict {
  readonly allowed: boolean
  readonly role: Role
  readonly capability: string
  readonly required: Role
  readonly reason: 'ok' | 'role-too-low' | 'unknown-capability'
}

/** Membership test that tolerates an absent list. */
function includes(list: readonly string[] | undefined, value: string): boolean {
  return list !== undefined && list.includes(value)
}

/**
 * Whether one policy entry names this subject on this platform.
 *
 * Two forms. A bare id matches on every platform, which is what a
 * single-platform deployment wants and what every existing config says. A
 * `platform:id` entry matches only where the platform agrees, and that form
 * exists because a subject id is only unique *within* one platform: a QQ number
 * is also a plausible Telegram user id, so a bare entry quietly makes the same
 * person an owner on both — and on none of the platforms whose ids are not
 * numbers at all.
 *
 * @param entry - the config entry, in either form.
 * @param subject - who is asking.
 * @param source - the platform the question is being asked on, when known.
 */
function namesSubject(entry: string, subject: Subject, source: string | undefined): boolean {
  const cut = entry.indexOf(':')
  if (cut < 0) return entry === subject.id
  return entry.slice(0, cut) === source && entry.slice(cut + 1) === subject.id
}

/** Whether any entry of this list names the subject here. */
function listedFor(
  list: readonly string[] | undefined,
  subject: Subject,
  source: string | undefined,
): boolean {
  return list !== undefined && list.some((entry) => namesSubject(entry, subject, source))
}

/**
 * Work out what rank the asker holds.
 *
 * @param subject - the asker.
 * @param policy - the deployment's owners and admins.
 * @param thread - where the ask came from. Only `source` is read: a
 * `platform:id` entry in the owner or admin list is scoped to one platform, and
 * without knowing the platform such an entry can only be left unmatched.
 * @returns the asker's rank.
 */
export function resolveRole(subject: Subject, policy: FencePolicy, thread?: FenceThread): Role {
  // No identity, no standing. Roles are labels attached to somebody; an event
  // that lost its sender must not inherit labels from anywhere.
  if (subject.id.trim() === '') return 'guest'

  // Both owner routes are checked before either admin route: a platform may
  // label an owner 'admin', and that must not demote them.
  if (listedFor(policy.owners, subject, thread?.source)) return 'owner'
  if (includes(subject.roles, 'owner')) return 'owner'

  if (listedFor(policy.admins, subject, thread?.source)) return 'admin'
  if (includes(subject.roles, 'admin')) return 'admin'

  return 'member'
}

/**
 * The rank a capability demands from this subject in this place.
 *
 * Overrides apply first and verbatim — a deployment may tighten or loosen any
 * capability, including loosening one the fence would otherwise guard. Group
 * strictness is then raised on top: a group that demands admins may narrow that
 * further, never widen it, and a loose override cannot punch a hole in it.
 */
function requiredFor(capability: Capability, policy: FencePolicy, thread?: FenceThread): Role {
  const override = policy.overrides?.[capability]
  const base = override !== undefined && isRole(override) ? override : DEFAULT_POLICY[capability]

  if (capability !== 'chat.wake') return base
  if (thread?.channel !== 'group') return base
  if (!(policy.adminOnlyGroups ?? []).some((spec) => specNamesThread(spec, thread))) return base
  return ROLE_RANK[base] >= ROLE_RANK.admin ? base : 'admin'
}

/** Every capability name the fence recognizes, as plain strings. */
const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set<string>(CAPABILITIES)

/** Guard shape of the lookup, so a known name reaches the resolver typed as a Capability. */
function isCapability(value: string): value is Capability {
  return KNOWN_CAPABILITIES.has(value)
}

/**
 * Decide whether the subject may exercise a capability.
 *
 * @param capability - the capability name; unknown names are refused, never guessed.
 * @param subject - the asker.
 * @param policy - the deployment's policy.
 * @param thread - where the ask is coming from, when the surface has one.
 * @returns the verdict, including the role and the bar it was measured against.
 */
export function check(capability: string, subject: Subject, policy: FencePolicy, thread?: FenceThread): Verdict {
  const role = resolveRole(subject, policy, thread)

  // Fail closed on a name the fence does not know: a typo at a call site or a
  // capability added to config before it is implemented must not become a yes.
  if (!isCapability(capability)) {
    return { allowed: false, role, capability, required: 'owner', reason: 'unknown-capability' }
  }

  const required = requiredFor(capability, policy, thread)
  const allowed = ROLE_RANK[role] >= ROLE_RANK[required]
  return { allowed, role, capability, required, reason: allowed ? 'ok' : 'role-too-low' }
}
