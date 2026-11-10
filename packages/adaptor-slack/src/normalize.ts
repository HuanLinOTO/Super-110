/**
 * Slack event → {@link InboundEvent}.
 *
 * Everything Slack-shaped dies here. One line above, a message is a trigger with a
 * thread, a sender and some text; below it nobody knows what `<@U123>` is or what
 * `thread_ts` means.
 *
 * @module @super110/adaptor-slack/normalize
 */

import type { AttachmentRef, HistoryEntry, InboundEvent, ThreadRef } from '@super110/core'
import type { SlackFile, SlackMessageEvent } from './wire.ts'

/** The kind this source registers as. */
export const SLACK_KIND = 'slack'

/** Who the bot is here. Both "is it calling me" and "is it me" hang off this. */
export interface SlackSelf {
  /** User id (`U…`): this is what sits inside `<@U123>`. */
  readonly id: string
  /** Bot id (`B…`): message events for what the Web API posted carry this, not a user. */
  readonly botId: string
  /** Display name, shaped like `@super110`. */
  readonly name: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: SlackSelf
}

/**
 * These subtypes are still "a person said a new sentence".
 *
 * Every other subtype (`channel_join`, `message_changed`, `message_deleted`, …)
 * is not a new question: waking the model on every edit is the fastest way to make
 * a bot look like it is talking to itself. `file_share` and `thread_broadcast` are
 * the exceptions — the first really did send a file, the second put the same
 * sentence in both a thread and the channel, and both deserve one answer.
 */
const SPEAKING_SUBTYPES = new Set(['file_share', 'thread_broadcast', 'bot_message'])

/**
 * Whether this is a new message worth reporting.
 *
 * @param event - one message event.
 * @returns false when this event must not become a wake-up.
 */
export function isNewMessage(event: SlackMessageEvent): boolean {
  if (event.subtype === undefined) return true
  return SPEAKING_SUBTYPES.has(event.subtype)
}

/**
 * Which kind of conversation this is.
 *
 * `channel_type` is trusted first: Slack puts it on message events, while the
 * channel id's prefix is only a convention (`C` channel, `G` private, `D` DM).
 * Only when both are missing does the prefix decide — and guessing wrong merely
 * makes "a DM needs no @" more conservative, it never lets a group message through
 * as a DM.
 *
 * @param event - one message event.
 * @returns `private` or `group`.
 */
export function channelKindOf(event: SlackMessageEvent): 'private' | 'group' {
  if (event.channel_type === 'im') return 'private'
  if (event.channel_type !== undefined) return 'group'
  return event.channel.startsWith('D') ? 'private' : 'group'
}

/**
 * The display name on a message.
 *
 * A Slack event carries only the user id; the real name would cost a
 * `users.info` call per message, buying a string that changes whenever its owner
 * feels like it. The name is for display, the id is the identity.
 *
 * @param event - one message event.
 * @returns the bot's name for a bot, the id for a person.
 */
export function nameOf(event: SlackMessageEvent): string {
  const bot = event.bot_profile?.name
  if (bot !== undefined && bot !== '') return bot
  return event.user ?? event.bot_id ?? 'unknown'
}

/** Whether a bot (this one included) sent the message. */
export function isBotMessage(event: SlackMessageEvent, self: SlackSelf): boolean {
  if (event.bot_id !== undefined || event.app_id !== undefined) return true
  if (event.subtype === 'bot_message') return true
  // A message this bot sent may still come back as an ordinary user event (when it
  // was posted with a user token); recognizing it is what keeps "the bot answers
  // itself" from becoming a loop.
  if (self.botId !== '' && event.bot_id === self.botId) return true
  return self.id !== '' && event.user === self.id
}

/**
 * Whether this message is calling the bot.
 *
 * A DM counts by nature; in a channel it takes an `<@U123>` mention, or Slack's own
 * `app_mention` event. A reply inside a thread without an @ does not count — this
 * adapter does not remember which ts it posted, and guessing would treat the whole
 * thread's chatter as addressed to it.
 *
 * @param event - one message event.
 * @param self - who the bot is.
 * @returns whether it is calling the bot.
 */
export function addressedTo(event: SlackMessageEvent, self: SlackSelf): boolean {
  if (channelKindOf(event) === 'private') return true
  if (event.type === 'app_mention') return true
  if (self.id === '') return false
  const text = event.text ?? ''
  // Slack spells a mention two ways: `<@U123>` and `<@U123|name>`.
  return text.includes('<@' + self.id + '>') || text.includes('<@' + self.id + '|')
}

/**
 * Flatten Slack's mrkdwn into plain words.
 *
 * The model reads text, not Slack's control strings: fed `<@U123>` verbatim it sees
 * a meaningless pile of angle brackets. A link keeps the address itself, because
 * that is the part the model can use.
 *
 * @param text - the raw text.
 * @returns the flattened text.
 */
export function flattenText(text: string): string {
  return text
    // <@U123> / <@U123|name> → @name
    .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_all, id: string, label: string | undefined) =>
      '@' + (label !== undefined && label !== '' ? label : id),
    )
    // <#C123|general> → #general
    .replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_all, id: string, label: string | undefined) =>
      '#' + (label !== undefined && label !== '' ? label : id),
    )
    // <!here> / <!channel> → @here / @channel
    .replace(/<!(here|channel|everyone)(?:\|([^>]*))?>/g, (_all, name: string) => '@' + name)
    // <https://x|label> → label (the address itself is of no use in prose; the label is)
    .replace(/<(https?:\/\/[^>|]+)\|([^>]*)>/g, (_all, _url: string, label: string) => label)
    // &amp; and friends are Slack's escaping of ordinary text.
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim()
}

/**
 * One file, described but not downloaded.
 *
 * No `url`: a Slack file address only resolves with the bot token attached, so
 * putting that address into an attachment would copy the credential into every
 * transcript and every context window. The name, type and size are all this layer
 * can honestly say about bytes it has never held.
 */
function fileRef(file: SlackFile): AttachmentRef {
  const mediaType = file.mimetype ?? ''
  const kind: AttachmentRef['kind'] = mediaType.startsWith('image/')
    ? 'image'
    : mediaType.startsWith('audio/')
      ? 'audio'
      : mediaType.startsWith('video/')
        ? 'video'
        : 'file'
  return {
    kind,
    ...(file.name === undefined ? {} : { name: file.name }),
    ...(mediaType === '' ? {} : { mediaType }),
    ...(file.size === undefined ? {} : { bytes: file.size }),
  }
}

/**
 * Flatten one message into text plus attachments.
 *
 * Slack keeps files in `files` rather than in the text, so an image is completely
 * invisible in the body; the placeholders are what keeps a worker from answering a
 * question about a screenshot it was never told existed.
 */
export function flatten(event: SlackMessageEvent): { text: string; attachments: AttachmentRef[] } {
  const parts: string[] = []
  const prose = flattenText(event.text ?? '')
  if (prose !== '') parts.push(prose)

  const attachments: AttachmentRef[] = []
  for (const file of event.files ?? []) {
    const ref = fileRef(file)
    attachments.push(ref)
    const label = file.name ?? '未命名'
    if (ref.kind === 'image') parts.push('[图片: ' + label + ']')
    else if (ref.kind === 'audio') parts.push('[音频: ' + label + ']')
    else if (ref.kind === 'video') parts.push('[视频: ' + label + ']')
    else parts.push('[文件: ' + label + ']')
  }
  return { text: parts.join(' ').trim(), attachments }
}

/**
 * One message already fetched back from Slack → a history entry.
 *
 * Separate from {@link normalizeEvent} because reading history is not an event: it
 * called nobody and must wake nobody.
 *
 * @param event - one message event.
 * @returns the entry the core reads.
 */
export function historyEntryOf(event: SlackMessageEvent): HistoryEntry {
  const flattened = flatten(event)
  return {
    id: event.ts,
    // Slack's ts is "seconds.microseconds"; treating it as milliseconds is off by
    // three orders of magnitude.
    at: atOf(event.ts),
    sender: { id: event.user ?? event.bot_id ?? 'unknown', name: nameOf(event) },
    text: flattened.text,
    attachments: [...flattened.attachments],
  }
}

/**
 * Turn a Slack timestamp into milliseconds.
 *
 * @param ts - a timestamp shaped like `1700000000.000100`.
 * @returns epoch milliseconds; 0 rather than NaN when it cannot be parsed.
 */
export function atOf(ts: string | undefined): number {
  if (ts === undefined) return 0
  const seconds = Number.parseFloat(ts)
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0
}

/**
 * One event → one inbound event.
 *
 * @param event - one message event.
 * @param options - the instance name and who the bot is.
 * @returns the inbound event; undefined for anything that should wake nobody.
 */
export function normalizeEvent(event: SlackMessageEvent, options: NormalizeOptions): InboundEvent | undefined {
  if (!isNewMessage(event)) return undefined
  const ts = event.ts
  if (ts === undefined || ts === '') return undefined
  const channel = event.channel
  if (channel === undefined || channel === '') return undefined

  const channelKind = channelKindOf(event)
  const thread: ThreadRef = {
    source: SLACK_KIND,
    instance: options.instance,
    channel: channelKind === 'private' ? 'private' : 'group',
    channelId: channel,
  }

  const flattened = flatten(event)
  // An empty message has nothing to answer: no words and no files means reporting
  // it would only buy a wake-up with no content.
  if (flattened.text === '' && flattened.attachments.length === 0) return undefined
  const parent = event.thread_ts === undefined || event.thread_ts === ts ? undefined : event.thread_ts
  return {
    // The idempotency key can only be "channel + ts": when one message matches both
    // the message and app_mention subscriptions, Slack pushes two frames with two
    // different event_ids but the same ts.
    eventId: channel + ':' + ts,
    thread,
    sender: {
      id: event.user ?? event.bot_id ?? 'unknown',
      name: nameOf(event),
    },
    text: flattened.text,
    attachments: [...flattened.attachments],
    addressed: addressedTo(event, options.self),
    // A reply in a thread points at the thread root; this is Slack's version of a
    // quote, and resolving it is the source's job.
    ...(parent === undefined ? {} : { replyTo: parent }),
    // Another bot's message is not a person asking for anything, and answering it
    // is how two bots end up talking to each other.
    origin: isBotMessage(event, options.self) ? 'bot' : 'person',
  }
}
