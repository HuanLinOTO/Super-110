/**
 * Matrix event → {@link InboundEvent}.
 *
 * Everything Matrix-shaped dies here. Above this line a message is a trigger with
 * a thread, a sender and some text; nothing downstream knows what `m.relates_to`
 * is or that a room id contains a server name.
 *
 * @module @super110/adaptor-matrix/normalize
 */

import type { AttachmentRef, HistoryEntry, InboundEvent, ThreadRef } from '@super110/core'
import type { MatrixEvent, MatrixMessageContent } from './wire.ts'

/** The kind this source registers as. */
export const MATRIX_KIND = 'matrix'

/** Who the bot is, as far as recognizing an address depends on it. */
export interface MatrixSelf {
  /** Full user id, `@bot:server`. This is the identity; the display name is not. */
  readonly id: string
  /** How this bot should be named on the health card. */
  readonly name: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: MatrixSelf
  /**
   * Whether this room is a two-person chat.
   *
   * Matrix does not mark a room as direct on the room itself; the `m.direct`
   * account data says so, and the source resolves it before calling here.
   */
  readonly direct: boolean
  /** Room name from `m.room.name`, for a worker that has to name the place. */
  readonly roomName?: string
  /** Display name the sender is currently using, when the room state says. */
  readonly senderName?: string
  /**
   * Whether the message quotes one of the bot's own events.
   *
   * Resolved by the source (room state, a recent-event memory, or one event
   * lookup), because a reply relation carries only an id — the quoted message is
   * not inside the message.
   */
  readonly quotedFromSelf?: boolean
}

/** The localpart of a Matrix id: `@alice:example.org` → `alice`. */
export function localpartOf(userId: string): string {
  const cut = userId.indexOf(':')
  const head = cut < 0 ? userId : userId.slice(0, cut)
  return head.startsWith('@') ? head.slice(1) : head
}

/** A person's display name: the current one, or the localpart of their id. */
function nameOf(userId: string, displayName: string | undefined): string {
  if (displayName !== undefined && displayName !== '') return displayName
  const local = localpartOf(userId)
  return local === '' ? userId : local
}

/** What an `m.room.message` event carries, guarded. */
function contentOf(event: MatrixEvent): MatrixMessageContent {
  return (event.content ?? {}) as MatrixMessageContent
}

/** The id of the event this one replies to, when it is a plain reply. */
export function quotedEventIdOf(event: MatrixEvent): string | undefined {
  const relates = contentOf(event)['m.relates_to']
  if (relates?.rel_type !== undefined && relates.rel_type !== '') {
    // An edit or a thread relation is not a reply; both carry the same shape.
    return undefined
  }
  const quoted = relates?.['m.in_reply_to']?.event_id
  return typeof quoted === 'string' && quoted !== '' ? quoted : undefined
}

/**
 * Whether this event is an edit.
 *
 * An edit is the same words said again; answering it a second time would look
 * like the bot repeating itself.
 */
function isEdit(event: MatrixEvent): boolean {
  return contentOf(event)['m.relates_to']?.rel_type === 'm.replace'
}

/**
 * Whether the message was aimed at the bot.
 *
 * Three honest signals, in decreasing reliability: the room has only the two of
 * us in it, the message carries an explicit mention of the bot's user id, or it
 * quotes one of the bot's own events. A bare `@room` is deliberately not one of
 * them: that is aimed at everybody, and a bot that treats it as a summons talks
 * over the room.
 */
function addressedTo(event: MatrixEvent, options: NormalizeOptions): boolean {
  if (options.direct) return true
  if (options.quotedFromSelf === true) return true
  const content = contentOf(event)
  const mentioned = content['m.mentions']?.user_ids
  if (mentioned?.some((id) => id === options.self.id) === true) return true
  // Clients paste the full user id into the body when the person picks a name
  // from the completion list, and some clients spell the display name instead.
  // Only the id form is checked: a display name is whatever someone typed today.
  const body = content.body ?? ''
  return options.self.id !== '' && body.includes(options.self.id)
}

/** The attachment one media message carries, described but not downloaded. */
function mediaRef(kind: AttachmentRef['kind'], content: MatrixMessageContent): AttachmentRef {
  const name = content.filename ?? content.body
  return {
    kind,
    ...(name === undefined || name === '' ? {} : { name }),
    ...(content.info?.mimetype === undefined ? {} : { mediaType: content.info.mimetype }),
    ...(content.info?.size === undefined ? {} : { bytes: content.info.size }),
  }
}

/**
 * Flatten one message into text plus attachments.
 *
 * Matrix keeps media out of the body entirely — for `m.image` the body is only a
 * filename — so a picture with a caption is a picture and one word. The
 * placeholders below are what keeps a worker from answering a question about a
 * screenshot it was never told existed.
 */
function flatten(event: MatrixEvent): { text: string; attachments: readonly AttachmentRef[] } {
  const content = contentOf(event)
  const body = (content.body ?? '').trim()
  const kind = attachmentKindOf(content.msgtype)
  if (kind === undefined) return { text: body, attachments: [] }
  // For a media message the body is the file's name, which the placeholder
  // already gives. It is a caption only when the event names the file separately
  // and the body says something else.
  const caption = body !== '' && content.filename !== undefined && body !== content.filename ? body : ''
  return { text: [caption, placeholderOf(kind, content)].filter((part) => part !== '').join(' '), attachments: [mediaRef(kind, content)] }
}

/** Which attachment kind a msgtype carries, if any. */
function attachmentKindOf(msgtype: string | undefined): AttachmentRef['kind'] | undefined {
  if (msgtype === 'm.image') return 'image'
  if (msgtype === 'm.file') return 'file'
  if (msgtype === 'm.audio') return 'audio'
  if (msgtype === 'm.video') return 'video'
  return undefined
}

/** What a reader sees in place of bytes this adapter never downloaded. */
function placeholderOf(kind: AttachmentRef['kind'], content: MatrixMessageContent): string {
  if (kind === 'file') return '[文件: ' + (content.filename ?? content.body ?? '未命名') + ']'
  if (kind === 'audio') return '[语音]'
  if (kind === 'video') return '[视频]'
  return '[图片]'
}

/** Whether this event is something a person sent that a source may admit. */
function isMessage(event: MatrixEvent): boolean {
  if (event.type !== 'm.room.message') return false
  if (event.event_id === undefined || event.event_id === '') return false
  if (event.sender === undefined || event.sender === '') return false
  if (event.room_id === undefined || event.room_id === '') return false
  return !isEdit(event)
}

/**
 * Flatten one event the platform handed back — a quoted message, a page of
 * history.
 *
 * Separate from {@link normalizeEvent} because those events are not triggers:
 * nobody addressed anything and nothing woke.
 *
 * @param event - one `m.room.message` event.
 * @returns the entry the core reads.
 */
export function historyEntryOf(event: MatrixEvent): HistoryEntry {
  const flattened = flatten(event)
  const sender = event.sender ?? ''
  return {
    id: event.event_id ?? '',
    at: event.origin_server_ts ?? 0,
    sender: { id: sender, name: nameOf(sender, undefined) },
    text: flattened.text,
    attachments: [...flattened.attachments],
  }
}

/**
 * Convert one event.
 *
 * @param event - one event from a room timeline.
 * @param options - instance name, who the bot is, and what the source resolved.
 * @returns the inbound event, or undefined for anything that is not a message.
 */
export function normalizeEvent(event: MatrixEvent, options: NormalizeOptions): InboundEvent | undefined {
  if (!isMessage(event)) return undefined
  const roomId = event.room_id ?? ''
  const senderId = event.sender ?? ''
  const flattened = flatten(event)
  const channel = options.direct ? 'private' : 'group'
  const roomName = channel === 'group' ? options.roomName : undefined
  const thread: ThreadRef = {
    source: MATRIX_KIND,
    instance: options.instance,
    channel,
    channelId: roomId,
    ...(roomName === undefined || roomName === '' ? {} : { channelName: roomName }),
  }
  const quoted = quotedEventIdOf(event)
  return {
    // `event_id` is assigned by the homeserver and never changes, so a sync
    // window that is asked for twice yields the same key and the core drops the
    // repeat. The room is not part of it because Matrix event ids are already
    // unique across a homeserver, unlike Telegram's per-chat message ids.
    eventId: event.event_id ?? '',
    thread,
    sender: { id: senderId, name: nameOf(senderId, options.senderName) },
    text: flattened.text,
    attachments: [...flattened.attachments],
    addressed: addressedTo(event, options),
    ...(quoted === undefined ? {} : { replyTo: quoted }),
    // Only the bot itself can be proven to be a bot: the Client-Server API has no
    // "this account is a bot" flag, so a second bot in the room reads as a person.
    // Guessing from a display name ending in "bot" would be a heuristic that
    // silently answers some bots and not others; this is the honest half.
    origin: senderId === options.self.id && options.self.id !== '' ? 'bot' : 'person',
  }
}
