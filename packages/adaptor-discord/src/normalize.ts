/**
 * MESSAGE_CREATE → InboundEvent.
 *
 * Everything Discord-shaped dies at this layer. Above this line a message is just a
 * trigger with a thread, a sender and some text; nothing downstream knows what channel
 * type 12 is or what webhook_id means.
 *
 * @module @super110/adaptor-discord/normalize
 */

import type { AttachmentRef, HistoryEntry, InboundEvent, ThreadRef } from '@super110/core'
import type { DiscordAttachment, DiscordChannel, DiscordMessage, DiscordUser } from './wire.ts'

/** The kind this source registers as. */
export const DISCORD_KIND = 'discord'

/** The conversation types this adapter is willing to speak in. Numbers come from the official channel object. */
const DM_CHANNEL = 1
const GROUP_DM_CHANNEL = 3
/** The speaking channel types inside a guild: text, announcement, announcement thread, public and private thread. */
const GUILD_SPEAKING_CHANNELS = new Set([0, 5, 10, 11, 12])

/**
 * The message types this adapter counts as somebody speaking.
 *
 * 0 is an ordinary message, 19 is a reply, 21 is the first message in a thread. The rest
 * (joins, pins, renames, voice-room events) also arrive as MESSAGE_CREATE, but they carry
 * no prose and nobody asked anything; reporting them as human speech is how the bot ends
 * up talking to itself whenever somebody joins a room.
 */
const HUMAN_MESSAGE_TYPES = new Set([0, 19, 21])

/** Who the bot is; recognizing an address depends entirely on this. */
export interface DiscordSelf {
  readonly id: string
  /** Display name; an empty string means READY has not arrived yet. */
  readonly name: string
}

export interface NormalizeOptions {
  /** The configured instance name, written onto the thread. */
  readonly instance: string
  readonly self: DiscordSelf
  /**
   * Whether this id is a message we sent ourselves.
   *
   * Discord only inlines the quoted message into referenced_message while the target
   * still exists; once it is deleted only a message_reference pointer is left. And
   * delete-the-last-answer-and-try-again happens to be the most common way people
   * follow up, so the ids this process sent are kept to cover that gap.
   */
  readonly wasSentByUs?: (messageId: string) => boolean
}

/** One person's display name. global_name is the current one; username is only a handle. */
export function nameOf(user: DiscordUser): string {
  const display = user.global_name ?? user.username
  return display === undefined || display === null || display === '' ? user.id : display
}

/**
 * Which kind of conversation this is: a group or a private chat. Types we cannot speak in return undefined.
 *
 * A real MESSAGE_CREATE carries no channel object — only channel_id and, inside a guild,
 * guild_id. So both paths are needed: when the source has learned this channel from a
 * gateway event, use what that says; when it has not, decide from guild_id (present means
 * a guild channel, absent means a DM, since neither DMs nor group DMs carry one). Trusting
 * only the first path would drop every real message during the first seconds after start
 * as a channel we cannot speak in.
 */
function channelKindOf(message: DiscordMessage): 'group' | 'private' | undefined {
  const channel = message.channel
  if (channel !== undefined) {
    if (channel.type === DM_CHANNEL || channel.type === GROUP_DM_CHANNEL) return 'private'
    if (GUILD_SPEAKING_CHANNELS.has(channel.type)) return 'group'
    return undefined
  }
  return message.guild_id === undefined ? 'private' : 'group'
}

/**
 * A conversation's display name.
 *
 * A guild channel's name means nothing on its own (every guild has a #general), so the
 * guild name goes in front. A DM has no name, and undefined is more honest than inventing
 * one: the caller then knows it is a place without a name.
 */
function channelNameOf(message: DiscordMessage): string | undefined {
  const channel: DiscordChannel | undefined = message.channel
  const channelName = channel?.name ?? undefined
  const guildName = message.guild?.name ?? undefined
  if (channelName !== undefined && channelName !== '' && guildName !== undefined && guildName !== '') {
    return guildName + ' / #' + channelName
  }
  if (channelName !== undefined && channelName !== '') return '#' + channelName
  return guildName
}

/**
 * Whether this message addressed the bot.
 *
 * A private chat always does: there is nobody else to answer. Inside a guild only three
 * things count: an @ of the bot, a reply to one of its messages, or a reference to an id
 * this process sent.
 *
 * @param kind - the conversation kind already decided, see channelKindOf. It is not
 *   guessed again here: two decision paths would eventually disagree, and a DM that does
 *   not count as addressing the bot is the hardest kind to notice.
 */
function addressedTo(message: DiscordMessage, kind: 'group' | 'private', options: NormalizeOptions): boolean {
  if (kind === 'private') return true
  if ((message.mentions ?? []).some((user) => user.id === options.self.id)) return true
  if (message.referenced_message?.author.id === options.self.id) return true
  const referenced = message.message_reference?.message_id
  if (referenced !== undefined && options.wasSentByUs?.(referenced) === true) return true
  return false
}

/**
 * Turn <@123> markup into a readable name.
 *
 * Mentions in the body are ids, not names: handed to the model as-is, it reads
 * <@3509949348> plus a run of digits — it can tell neither who is speaking nor that the
 * one addressed is itself. The mentions array already carries the names, so swap them in;
 * ids missing from it (somebody mentioned who is not in this message mentions) stay ids.
 */
function unwrapMentions(content: string, message: DiscordMessage, self: DiscordSelf): string {
  const names = new Map<string, string>()
  for (const user of message.mentions ?? []) names.set(user.id, nameOf(user))
  if (self.id !== '' && self.name !== '') names.set(self.id, self.name)
  return content.replace(/<@!?(\d+)>/g, (_whole, id: string) => '@' + (names.get(id) ?? id))
}

/** Attachment kind: decided by the MIME prefix, and undecidable means a file. */
function attachmentKindOf(contentType: string | undefined): AttachmentRef['kind'] {
  if (contentType === undefined) return 'file'
  if (contentType.startsWith('image/')) return 'image'
  if (contentType.startsWith('audio/')) return 'audio'
  if (contentType.startsWith('video/')) return 'video'
  return 'file'
}

/**
 * One attachment, with its CDN address.
 *
 * The url is safe to carry here, unlike in the telegram adapter: a Discord url is a
 * signed CDN address with no bot token in it, while a Telegram file address starts with
 * /bot<token>/..., so copying it into context copies the credential into context. A
 * signature expires; an expired signature is just a link that will not resolve.
 */
function attachmentRefOf(attachment: DiscordAttachment): AttachmentRef {
  return {
    kind: attachmentKindOf(attachment.content_type),
    url: attachment.url,
    name: attachment.filename,
    ...(attachment.content_type === undefined ? {} : { mediaType: attachment.content_type }),
    ...(attachment.size === undefined ? {} : { bytes: attachment.size }),
  }
}

/**
 * Flatten into prose plus placeholders plus attachments.
 *
 * Discord keeps attachments outside content, so a screenshot with a note is one note and
 * one invisible file. The placeholders are what tells a worker it was handed a picture,
 * instead of leaving it to guess from a sentence reading this is the error.
 */
function flatten(message: DiscordMessage, options: NormalizeOptions): { text: string; attachments: readonly AttachmentRef[] } {
  const parts: string[] = []
  const attachments: AttachmentRef[] = []
  const prose = unwrapMentions(message.content ?? '', message, options.self).trim()
  if (prose !== '') parts.push(prose)
  for (const attachment of message.attachments ?? []) {
    const ref = attachmentRefOf(attachment)
    attachments.push(ref)
    parts.push(ref.kind === 'image' ? '[图片]' : '[文件: ' + (ref.name ?? '未命名') + ']')
  }
  for (const sticker of message.sticker_items ?? []) parts.push('[贴纸: ' + sticker.name + ']')
  for (const embed of message.embeds ?? []) {
    // An embed card is another kind of content that is not in the body: left unnamed, the
    // words inside it might as well never have arrived.
    const label = embed.title ?? embed.description ?? embed.type ?? '未命名'
    parts.push('[嵌入: ' + label + ']')
  }
  return { text: parts.join(' ').trim(), attachments }
}

/** Parse a timestamp. An unparseable one becomes 0, meaning time unknown, not a made-up now. */
function epochOf(timestamp: string | undefined): number {
  if (timestamp === undefined) return 0
  const parsed = Date.parse(timestamp)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Flatten one message the platform handed back — a quoted message, a re-read one.
 *
 * Separate from normalizeMessage because this is not an event: nothing was woken and
 * nothing should be reported upward.
 *
 * @param message - one message object.
 * @param options - instance name and who the bot is (mentions become names).
 * @returns the entry the core reads.
 */
export function historyEntryOf(message: DiscordMessage, options: NormalizeOptions): HistoryEntry {
  const flattened = flatten(message, options)
  return {
    id: message.id,
    at: epochOf(message.timestamp),
    sender: { id: message.author.id, name: nameOf(message.author) },
    text: flattened.text,
    attachments: [...flattened.attachments],
  }
}

/**
 * One message becomes one inbound event.
 *
 * @param message - the MESSAGE_CREATE payload.
 * @param options - instance name, who the bot is, and whether a message is one of ours.
 * @returns the inbound event, or undefined when this is not human speech (a system
 *   message, or a channel we cannot speak in).
 */
export function normalizeMessage(message: DiscordMessage, options: NormalizeOptions): InboundEvent | undefined {
  if (!HUMAN_MESSAGE_TYPES.has(message.type)) return undefined
  const channel = channelKindOf(message)
  if (channel === undefined) return undefined
  const flattened = flatten(message, options)
  // No prose, no attachments, no stickers, no embeds: there is nothing here to read. An
  // empty reply costs a model call, and it makes the bot look like it answers at random.
  if (flattened.text === '' && flattened.attachments.length === 0) return undefined

  const channelName = channel === 'group' ? channelNameOf(message) : undefined
  const thread: ThreadRef = {
    source: DISCORD_KIND,
    instance: options.instance,
    channel,
    channelId: message.channel_id,
    ...(channelName === undefined ? {} : { channelName }),
  }
  const referenced = message.message_reference?.message_id
  return {
    // A snowflake is globally unique, so the message id is the idempotency key by
    // itself: even if a reconnect delivers the same frame twice, the core opens one
    // ticket.
    eventId: message.id,
    thread,
    sender: { id: message.author.id, name: nameOf(message.author) },
    text: flattened.text,
    attachments: [...flattened.attachments],
    addressed: addressedTo(message, channel, options),
    ...(referenced === undefined ? {} : { replyTo: referenced }),
    // A bot (webhook messages included) is not a person asking; answering it is two bots
    // in an endless conversation.
    origin: message.author.bot === true || message.webhook_id !== undefined ? 'bot' : 'person',
  }
}
