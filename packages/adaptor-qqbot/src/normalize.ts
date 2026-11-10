/**
 * QQ bot gateway event → {@link InboundEvent}.
 *
 * Everything QQ-shaped dies here. Above this line a message is a trigger with a
 * thread, a sender and some text; nothing downstream knows what
 * `GROUP_AT_MESSAGE_CREATE` is, or that an OpenID is not a QQ number.
 *
 * The identity rule is the one every operator gets wrong: **the id is an OpenID,
 * scoped to one bot.** The same person talking to two bots is two different
 * people as far as every list in this deployment is concerned, and no QQ number
 * is available anywhere in the payload to reconcile them.
 *
 * @module @super110/adaptor-qqbot/normalize
 */

import type { AttachmentRef, InboundEvent, ThreadRef } from '@super110/core'
import type { QqbotAttachment, QqbotMessage, QqbotUser } from './wire.ts'

/** The kind this source registers as. Deliberately not `onebot`. */
export const QQBOT_KIND = 'qqbot'

/** Who the bot is, as far as recognizing its own traffic depends on it. */
export interface QqbotSelf {
  /** The bot's platform id from READY. Not an OpenID and not a QQ number. */
  readonly id: string
  /** How this bot should be named on the health card. */
  readonly name: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: QqbotSelf
}

/**
 * The one id a person has in this conversation.
 *
 * Group traffic fills `member_openid`, single chat fills `user_openid`, and `id`
 * is filled in both — so the order matters: taking `id` first would mix the two
 * scenes' identifiers for the same human into one string, and taking the others
 * first keeps a group member and a private correspondent as separate rows in
 * exactly the way the platform does.
 */
export function senderIdOf(author: QqbotUser | undefined): string {
  if (author === undefined) return ''
  return author.member_openid ?? author.user_openid ?? author.id ?? ''
}

/** A person's display name, or their id when the platform sent none. */
function nameOf(author: QqbotUser | undefined, id: string): string {
  if (author === undefined) return id
  if (author.username !== undefined && author.username !== '') return author.username
  return id
}

/** Where one dispatch event's conversation lives, or undefined when it is not a request. */
interface Scene {
  readonly channel: 'group' | 'private'
  readonly channelId: string
  readonly addressed: boolean
}

/**
 * Read the scene out of one message event.
 *
 * A group and a guild channel both become a `group` thread, because the core's
 * admission gate knows exactly two kinds. That is not a lie as long as the ids
 * stay apart: a group thread's id is a `group_openid`, a channel thread's is a
 * `channel_id`, and the source remembers which ids it has seen as channels so a
 * reply goes back out through the endpoint that id belongs to.
 *
 * `addressed` follows the event, not the text: the platform only sends
 * `*_AT_MESSAGE_CREATE` when the bot was mentioned, and sends every message of a
 * conversation only under the full-message intents, where nothing was addressed.
 */
function sceneOf(event: string, message: QqbotMessage): Scene | undefined {
  const author = message.author
  if (author === undefined) return undefined
  switch (event) {
    case 'C2C_MESSAGE_CREATE': {
      const openid = author.user_openid ?? author.id ?? ''
      return openid === '' ? undefined : { channel: 'private', channelId: openid, addressed: true }
    }
    case 'GROUP_AT_MESSAGE_CREATE': {
      const group = message.group_openid ?? ''
      return group === '' ? undefined : { channel: 'group', channelId: group, addressed: true }
    }
    case 'AT_MESSAGE_CREATE': {
      const channel = message.channel_id ?? ''
      return channel === '' ? undefined : { channel: 'group', channelId: channel, addressed: true }
    }
    // The full-message intents: every message in a conversation, addressed or
    // not. Admitted so a followed ticket can see the lead-up, never a wake-up on
    // its own.
    case 'GROUP_MESSAGE_CREATE': {
      const group = message.group_openid ?? ''
      return group === '' ? undefined : { channel: 'group', channelId: group, addressed: false }
    }
    case 'MESSAGE_CREATE': {
      const channel = message.channel_id ?? ''
      return channel === '' ? undefined : { channel: 'group', channelId: channel, addressed: false }
    }
    default:
      return undefined
  }
}

/** Which attachment kind a MIME type or platform label describes. */
function attachmentKindOf(contentType: string | undefined): AttachmentRef['kind'] {
  if (contentType === undefined) return 'file'
  if (contentType.startsWith('image/')) return 'image'
  if (contentType.startsWith('video/')) return 'video'
  if (contentType.startsWith('audio/') || contentType === 'voice') return 'audio'
  return 'file'
}

/**
 * One attachment, described but not fetched.
 *
 * No `url` and no `path`, deliberately: the address QQ hands out is a signed CDN
 * link with its own expiry, so keeping it would put an address of record into
 * every transcript that stops working long before the transcript does. Name, MIME
 * type and size are what this adapter can honestly say about bytes it has not
 * downloaded.
 */
function attachmentRef(attachment: QqbotAttachment): AttachmentRef {
  return {
    kind: attachmentKindOf(attachment.content_type),
    ...(attachment.filename === undefined || attachment.filename === ''
      ? {}
      : { name: attachment.filename }),
    ...(attachment.content_type === undefined ? {} : { mediaType: attachment.content_type }),
    ...(attachment.size === undefined ? {} : { bytes: attachment.size }),
  }
}

/**
 * Flatten one message into text plus attachments.
 *
 * The platform keeps media out of `content` entirely, so a picture on its own is
 * an empty message. The placeholders are what keeps a worker from answering a
 * question about a screenshot it was never told existed.
 */
function flatten(message: QqbotMessage): { text: string; attachments: readonly AttachmentRef[] } {
  const parts: string[] = []
  const prose = (message.content ?? '').trim()
  if (prose !== '') parts.push(prose)
  const attachments: AttachmentRef[] = []
  for (const attachment of message.attachments ?? []) {
    const ref = attachmentRef(attachment)
    attachments.push(ref)
    if (ref.kind === 'image') parts.push('[图片]')
    else if (ref.kind === 'video') parts.push('[视频]')
    else if (ref.kind === 'audio') parts.push(attachment.asr_refer_text === undefined ? '[语音]' : '[语音: ' + attachment.asr_refer_text + ']')
    else parts.push('[文件: ' + (ref.name ?? '未命名') + ']')
  }
  return { text: parts.join(' ').trim(), attachments }
}


/**
 * Convert one dispatch.
 *
 * @param event - the frame's `t`, e.g. `GROUP_AT_MESSAGE_CREATE`.
 * @param data - the frame's `d`.
 * @param options - instance name and who the bot is.
 * @returns the inbound event, or undefined for anything that is not a request.
 */
export function normalizeDispatch(
  event: string,
  data: unknown,
  options: NormalizeOptions,
): InboundEvent | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const message = data as QqbotMessage
  // Without an id there is no idempotency key, and without one the core would wake
  // again on every redelivery. A message with no id is not admitted at all.
  if (message.id === undefined || message.id === '') return undefined
  const scene = sceneOf(event, message)
  if (scene === undefined) return undefined
  const senderId = senderIdOf(message.author)
  if (senderId === '') return undefined

  const thread: ThreadRef = {
    source: QQBOT_KIND,
    instance: options.instance,
    channel: scene.channel,
    channelId: scene.channelId,
    // No channelName: a group message carries only an OpenID and there is no API
    // to turn it into a name. A worker that needs to say where it is working gets
    // the id, which is at least true.
  }
  const flattened = flatten(message)
  return {
    // The platform's own message id. It is stable across the redelivery the
    // gateway performs after a resume, which is the whole point of using it.
    eventId: message.id,
    thread,
    sender: { id: senderId, name: nameOf(message.author, senderId) },
    text: flattened.text,
    attachments: [...flattened.attachments],
    addressed: scene.addressed,
    // Only what the platform states: another bot's account carries bot: true, and
    // this account never receives its own messages. Everything else is a person.
    origin: message.author?.bot === true ? 'bot' : 'person',
  }
}