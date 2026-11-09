/**
 * Telegram Update → {@link InboundEvent}.
 *
 * Everything Telegram-shaped dies here. Above this line a message is a trigger
 * with a thread, a sender and some text; nothing downstream knows what a
 * `text_mention` entity is.
 *
 * @module @super110/adaptor-telegram/normalize
 */

import type { AttachmentRef, HistoryEntry, InboundEvent, ThreadRef } from '@super110/core'
import type { TelegramChat, TelegramEntity, TelegramFilePayload, TelegramMessage, TelegramUpdate, TelegramUser } from './wire.ts'

/** The kind this source registers as. */
export const TELEGRAM_KIND = 'telegram'

/** Who the bot is, as far as recognizing an address depends on it. */
export interface TelegramSelf {
  readonly id: string
  /** Without the leading `@`; empty when the bot has no username. */
  readonly username: string
  /** How this bot should be named on the health card. */
  readonly name: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: TelegramSelf
}

/** A person's display name: Telegram splits it in two and neither half is an identity. */
export function nameOf(user: TelegramUser): string {
  const parts = [user.first_name, user.last_name].filter((part): part is string => part !== undefined && part !== '')
  return parts.length === 0 ? String(user.id) : parts.join(' ')
}

/** A conversation's display name. */
function chatNameOf(chat: TelegramChat): string | undefined {
  if (chat.title !== undefined && chat.title !== '') return chat.title
  if (chat.username !== undefined && chat.username !== '') return chat.username
  if (chat.first_name !== undefined && chat.first_name !== '') {
    return [chat.first_name, chat.last_name].filter((part) => part !== undefined && part !== '').join(' ')
  }
  return undefined
}

/**
 * Which of the four Telegram conversation kinds this source speaks in.
 *
 * A channel is left out: posts there arrive without a `from`, so nobody asked
 * anything and there is no one to answer. Returning undefined is how a broadcast
 * stays a broadcast.
 */
function channelKindOf(type: string): 'group' | 'private' | undefined {
  if (type === 'private') return 'private'
  if (type === 'group' || type === 'supergroup') return 'group'
  return undefined
}

/** Whether one message addressed the bot, by username, by user id, or by quoting it. */
function addressedTo(message: TelegramMessage, self: TelegramSelf): boolean {
  // A private chat is inherently addressed: there is nobody else to answer.
  if (message.chat.type === 'private') return true
  if (message.reply_to_message?.from !== undefined && String(message.reply_to_message.from.id) === self.id) return true

  const text = message.text ?? message.caption ?? ''
  const entities: readonly TelegramEntity[] = [...(message.entities ?? []), ...(message.caption_entities ?? [])]
  for (const entity of entities) {
    // `text_mention` is the API's answer for a user who has no username: it
    // carries the user object instead of text to match.
    if (entity.type === 'text_mention') {
      if (entity.user !== undefined && String(entity.user.id) === self.id) return true
      continue
    }
    // A command aimed at one bot is spelled `/start@name`; a bare `/start` in a
    // group belongs to nobody in particular.
    if (entity.type !== 'mention' && entity.type !== 'bot_command') continue
    if (self.username === '') continue
    const slice = text.slice(entity.offset, entity.offset + entity.length)
    if (slice.toLowerCase().endsWith('@' + self.username.toLowerCase())) return true
  }
  return false
}

/** The largest size the API already stored, so a picture is not reported twice. */
function largestPhoto(message: TelegramMessage): AttachmentRef | undefined {
  const sizes = message.photo
  if (sizes === undefined || sizes.length === 0) return undefined
  const biggest = sizes.reduce((left, right) => (right.width * right.height > left.width * left.height ? right : left))
  return { kind: 'image', ...(biggest.file_size === undefined ? {} : { bytes: biggest.file_size }) }
}

/**
 * One attachment, described but not fetched.
 *
 * No `url` and no `path`, deliberately: the only address Telegram gives out is
 * obtained by a `getFile` call and is prefixed with the bot token. Putting that
 * in an attachment would copy the credential into every transcript and every
 * consent screen the model's context reaches. A size and a name are what this
 * adapter can honestly say about bytes it has not downloaded.
 */
function fileRef(kind: AttachmentRef['kind'], file: TelegramFilePayload): AttachmentRef {
  return {
    kind,
    ...(file.file_name === undefined ? {} : { name: file.file_name }),
    ...(file.mime_type === undefined ? {} : { mediaType: file.mime_type }),
    ...(file.file_size === undefined ? {} : { bytes: file.file_size }),
  }
}

/**
 * Flatten one message into text plus attachments.
 *
 * Telegram keeps attachments out of `text` entirely, so a picture with a caption
 * is a caption and an invisible file. The placeholders below are what keeps a
 * worker from answering a question about a screenshot it was never told existed.
 */
function flatten(message: TelegramMessage): { text: string; attachments: readonly AttachmentRef[] } {
  const parts: string[] = []
  const attachments: AttachmentRef[] = []
  const prose = (message.text ?? message.caption ?? '').trim()
  if (prose !== '') parts.push(prose)

  const photo = largestPhoto(message)
  if (photo !== undefined) {
    attachments.push(photo)
    parts.push('[图片]')
  }
  if (message.document !== undefined) {
    attachments.push(fileRef('file', message.document))
    parts.push('[文件: ' + (message.document.file_name ?? '未命名') + ']')
  }
  const voice = message.voice
  if (voice !== undefined) {
    attachments.push(fileRef('audio', voice))
    parts.push('[语音]')
  }
  const audio = message.audio
  if (audio !== undefined) {
    attachments.push(fileRef('audio', audio))
    parts.push('[音频: ' + (audio.file_name ?? audio.mime_type ?? '未命名') + ']')
  }
  const video = message.video
  if (video !== undefined) {
    attachments.push(fileRef('video', video))
    parts.push('[视频]')
  }
  const animation = message.animation
  if (animation !== undefined) {
    attachments.push(fileRef('video', animation))
    parts.push('[动图]')
  }
  if (message.sticker !== undefined) {
    // A sticker is a picture with no words; the name is all a reader can be given.
    parts.push('[贴纸]')
  }

  return { text: parts.join(' ').trim(), attachments }
}

/**
 * Flatten one message the platform handed back — a quoted message, a cached one.
 *
 * Separate from {@link normalizeUpdate} because a quoted message is not an
 * event: it was not addressed to anybody and woke nothing.
 *
 * @param message - one message object.
 * @returns the entry the core reads.
 */
export function historyEntryOf(message: TelegramMessage): HistoryEntry {
  const flattened = flatten(message)
  const senderId = message.from === undefined ? '' : String(message.from.id)
  return {
    id: String(message.message_id),
    at: message.date * 1000,
    sender: { id: senderId, name: message.from === undefined ? senderId : nameOf(message.from) },
    text: flattened.text,
    attachments: [...flattened.attachments],
  }
}

/**
 * Convert one update.
 *
 * @param update - one entry of a `getUpdates` answer.
 * @param options - instance name and who the bot is.
 * @returns the inbound event, or undefined for anything that is not a request.
 */
export function normalizeUpdate(update: TelegramUpdate, options: NormalizeOptions): InboundEvent | undefined {
  // An edited message is the same words said again, and answering it a second
  // time would look like the bot repeating itself.
  const message = update.message
  if (message === undefined) return undefined
  const channel = channelKindOf(message.chat.type)
  if (channel === undefined) return undefined
  const from = message.from
  if (from === undefined) return undefined

  const senderId = String(from.id)
  const chatId = String(message.chat.id)
  const chatName = channel === 'group' ? chatNameOf(message.chat) : undefined
  const thread: ThreadRef = {
    source: TELEGRAM_KIND,
    instance: options.instance,
    channel,
    channelId: chatId,
    ...(chatName === undefined ? {} : { channelName: chatName }),
  }

  const flattened = flatten(message)
  return {
    // Message ids are unique per chat, not per platform, so the chat has to be
    // part of the identity or two conversations would de-duplicate each other.
    eventId: chatId + ':' + String(message.message_id),
    thread,
    sender: { id: senderId, name: nameOf(from) },
    text: flattened.text,
    attachments: [...flattened.attachments],
    addressed: addressedTo(message, options.self),
    ...(message.reply_to_message === undefined
      ? {}
      : { replyTo: String(message.reply_to_message.message_id) }),
    // Another bot's message is not a person asking for anything, and answering it
    // is how two bots end up in an infinite conversation.
    origin: from.is_bot ? 'bot' : 'person',
  }
}
