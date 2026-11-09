/**
 * The permission vocabulary: who can be, and what can be asked for.
 *
 * Kept apart from the fence so a caller that only needs a capability name — a
 * tool wrapper, a config schema, a panel route — does not pull the resolution
 * rules in with it.
 *
 * @module @super110/core/permission/roles
 */

/**
 * Who is asking.
 *
 * A ladder rather than a set of flags: every rule in the fence is "is the asker
 * at least this senior", which one integer comparison answers. Adding a rung in
 * the middle then costs one line instead of a new branch in every rule.
 */
export type Role = 'guest' | 'member' | 'admin' | 'owner'

/**
 * The ladder. `guest` is reserved for events that carry no identity — it is not
 * a rank any platform grants.
 *
 * Frozen because every caller in the process shares these tables: one stray
 * assignment would silently re-rank the whole bot.
 */
export const ROLE_RANK: Record<Role, number> = Object.freeze({
  guest: 0,
  member: 1,
  admin: 2,
  owner: 3,
})

/**
 * Narrow an unvalidated string to a Role.
 *
 * Both config files and platform payloads arrive as strings, so this is the
 * gate they pass through. `Object.hasOwn` rather than `in`: "toString" must not
 * come out as a role.
 */
export function isRole(value: string): value is Role {
  return Object.hasOwn(ROLE_RANK, value)
}

/**
 * The things a person can ask the bot to do.
 *
 * Named after the surface that performs them, not after the person, so a policy
 * reads as "who may stop a ticket" instead of becoming a list of names.
 */
export type Capability =
  /** Get the bot to answer at all. */
  | 'chat.wake'
  /** Hand work to a worker: the expensive one. */
  | 'ticket.dispatch'
  /** Stop or rerun a ticket. */
  | 'ticket.control'
  /** Read and write deployment configuration. */
  | 'panel.settings'
  /** Write operations on the panel board. */
  | 'panel.board.write'

/**
 * Every capability the fence knows about.
 *
 * Anything outside this list fails closed, so a typo in a call site is a refusal
 * rather than a free pass.
 */
export const CAPABILITIES: readonly Capability[] = Object.freeze([
  'chat.wake',
  'ticket.dispatch',
  'ticket.control',
  'panel.settings',
  'panel.board.write',
] as const)

/**
 * What each capability demands when a deployment says nothing.
 *
 * Talking to the bot is what a member is for; steering a running ticket and
 * writing on the board change state other people depend on; reconfiguring the
 * deployment is the operator's alone.
 */
export const DEFAULT_POLICY: Record<Capability, Role> = Object.freeze({
  'chat.wake': 'member',
  'ticket.dispatch': 'member',
  'ticket.control': 'admin',
  'panel.settings': 'owner',
  'panel.board.write': 'admin',
})
