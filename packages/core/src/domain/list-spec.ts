/**
 * How a config list spells one conversation.
 *
 * One form, at two lengths. A bare channel id matches that conversation wherever
 * it appears; the full address `source:instance:channel:channelId` matches only
 * the one conversation it names. The long form exists because a channel id is
 * only unique *within* a platform: Telegram's private chat ids are user ids, and
 * a user id is a number a QQ number can also be. The two platforms' group 123 is
 * not the same room, and a bare entry opens both.
 *
 * The address is the same one the panel, the tickets and the tools print, so an
 * operator can copy a conversation out of the UI and paste it into the list.
 *
 * Colons rather than slashes for the reason they are everywhere else here: a
 * GitHub channel id carries slashes of its own (`owner/repo#12`), so a reader
 * splitting on a slash would take `owner` for a platform name. The channel id is
 * what is left after the third colon, so it may contain colons of its own.
 *
 * Deliberately free of zod and of anything else: the permission fence answers
 * "may this person speak here" without importing the domain schemas.
 *
 * @module @super110/core/domain/list-spec
 */

/** One conversation as a config list spells it. */
export interface ListSpec {
  /** Platform this entry is limited to; absent means every platform. */
  readonly source?: string
  /** Instance of that platform; absent means every instance. */
  readonly instance?: string
  /** Channel kind, e.g. 'group' or 'private'; absent means every kind. */
  readonly channel?: string
  /** The conversation's id on that platform. */
  readonly channelId: string
}

/**
 * Read one config list entry.
 *
 * @param spec - the entry as the operator typed it.
 * @returns the parsed address, or undefined when the entry says nothing.
 */
export function parseListSpec(spec: string): ListSpec | undefined {
  const trimmed = spec.trim()
  if (trimmed === '') return undefined
  const parts = trimmed.split(':')
  if (parts.length === 1) return { channelId: trimmed }
  // Two or three parts is a half-written address. Reading them would mean
  // guessing which label was left out, and a guess here decides which rooms the
  // bot talks in. Dropped entries fail towards silence.
  if (parts.length < 4) return undefined
  const source = parts[0] ?? ''
  const instance = parts[1] ?? ''
  const channel = parts[2] ?? ''
  const channelId = parts.slice(3).join(':')
  if (source === '' || instance === '' || channel === '' || channelId === '') return undefined
  return { source, instance, channel, channelId }
}

/**
 * Whether one config list entry names this conversation.
 *
 * @param spec - the entry, at either length.
 * @param thread - where the message actually came from. A part the caller does
 *   not know (the permission fence asks about a room without always naming its
 *   instance) is left unmatched rather than treated as a wildcard: an entry that
 *   names an instance cannot vouch for a question that does not say which one.
 * @returns true when the entry covers that conversation.
 */
export function specNamesThread(
  spec: string,
  thread: {
    readonly source?: string
    readonly instance?: string
    readonly channel?: string
    readonly channelId: string
  },
): boolean {
  const parsed = parseListSpec(spec)
  if (parsed === undefined) return false
  if (parsed.channelId !== thread.channelId) return false
  if (parsed.source !== undefined && parsed.source !== thread.source) return false
  if (parsed.instance !== undefined && parsed.instance !== thread.instance) return false
  if (parsed.channel !== undefined && parsed.channel !== thread.channel) return false
  return true
}
