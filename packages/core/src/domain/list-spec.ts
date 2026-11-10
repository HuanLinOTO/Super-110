/**
 * How a config list spells one conversation.
 *
 * Two forms, one grammar: a bare channel id, or `platform:id` which names the
 * platform too. The second form exists because channel ids are only unique
 * *within* a platform — Telegram's private chat ids are user ids, and a user id
 * is a number a QQ number can also be. A deployment running both would
 * otherwise put one group on the list and open every group with that number.
 *
 * The separator is a colon for the same reason it is one everywhere else: a
 * GitHub channel id has slashes of its own (`owner/repo#12`), so an entry split
 * on the first slash would read `owner` as a platform name.
 *
 * Deliberately free of zod and of anything else: the permission fence answers
 * "may this person speak here" without importing the domain schemas.
 *
 * @module @super110/core/domain/list-spec
 */

/** One conversation as a config list spells it. */
export interface ListSpec {
  /** Platform this entry is limited to; absent means every platform. */
  readonly kind?: string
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
  const cut = trimmed.indexOf(':')
  if (cut < 0) return { channelId: trimmed }
  const kind = trimmed.slice(0, cut)
  const channelId = trimmed.slice(cut + 1)
  // A half-written qualifier is not an address, and an unreadable address is one
  // the bot stays out of: dropping it fails towards silence, not towards talking
  // in a room nobody named.
  if (kind === '' || channelId === '') return undefined
  return { kind, channelId }
}

/**
 * Whether one config list entry names this conversation.
 *
 * @param spec - the entry, in either form.
 * @param thread - where the message actually came from. `source` is absent on
 *   the permission side, which asks about a room without saying which platform
 *   it is on; a qualified entry then matches nothing rather than everything.
 * @returns true when the entry covers that conversation.
 */
export function specNamesThread(
  spec: string,
  thread: { readonly source?: string; readonly channelId: string },
): boolean {
  const parsed = parseListSpec(spec)
  if (parsed === undefined) return false
  if (parsed.kind !== undefined && parsed.kind !== thread.source) return false
  return parsed.channelId === thread.channelId
}
