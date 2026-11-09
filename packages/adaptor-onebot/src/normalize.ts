/**
 * OneBot v11 event → {@link InboundEvent}.
 *
 * Everything platform-specific dies here. Above this line a message is a
 * trigger with a thread, a sender and some text; nothing downstream knows what
 * a `raw_message` is. That boundary is the whole reason a second platform is a
 * new package rather than a refactor.
 *
 * @module @super110/adaptor-onebot/normalize
 */

import type { HistoryEntry, InboundEvent, ThreadRef } from '@super110/core'
import { parseMessage, type MessageSegment } from './cq.ts'

/** The subset of a OneBot v11 event this source reads. */
export interface OneBotEvent {
  readonly post_type?: string
  readonly message_type?: string
  readonly sub_type?: string
  readonly time?: number
  readonly self_id?: number | string
  readonly message_id?: number | string
  readonly user_id?: number | string
  readonly group_id?: number | string
  readonly message?: string | readonly MessageSegment[]
  readonly raw_message?: string
  readonly sender?: {
    readonly user_id?: number | string
    readonly nickname?: string
    readonly card?: string
    readonly role?: string
  }
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  /**
   * Ids of messages this bot sent, so a reply to one is recognized as addressing
   * it. OneBot's `reply` segment carries an id but not its author.
   */
  readonly ownMessageIds: ReadonlySet<string>
  /** Cached group name, when the source has looked one up. */
  readonly groupName?: string
}

function id(value: number | string | undefined): string {
  return value === undefined ? '' : String(value)
}

/**
 * Flatten one message the platform handed back — a quoted message, a history
 * row — into the shape the core reads.
 *
 * Separate from {@link normalizeEvent} because a fetched message is not an
 * event: it has no `post_type` and no `self_id`, so the event path would have
 * to invent both before it could run.
 *
 * @param event - one message object, as `get_msg` or a history action returns it.
 * @param selfId - the bot's own id, so an @ is placeheld with the right name.
 * @returns the entry, or undefined when the object carries no message id.
 */
export function historyEntryOf(event: OneBotEvent, selfId: string): HistoryEntry | undefined {
  const messageId = id(event.message_id)
  if (messageId === '') return undefined
  const payload = event.message ?? event.raw_message ?? ''
  const parsed = parseMessage(payload, selfId)
  const senderId = id(event.sender?.user_id ?? event.user_id)
  return {
    id: messageId,
    // OneBot reports seconds; everything above this line counts milliseconds.
    at: (event.time ?? Math.floor(Date.now() / 1000)) * 1000,
    sender: {
      id: senderId,
      name: event.sender?.card !== undefined && event.sender.card !== '' ? event.sender.card : (event.sender?.nickname ?? senderId),
    },
    text: parsed.text,
    attachments: [...parsed.attachments],
  }
}

/**
 * Expand a merged-forward payload into the messages it contains.
 *
 * The node shape differs between implementations — one reports
 * `{ sender, content }`, another hands back whole message objects — so this
 * reads both rather than picking one and failing on the other. A node it
 * cannot read is skipped, not turned into an error: half a chat record is
 * worth more than none.
 *
 * @param data - the `data` field of a `get_forward_msg` response.
 * @param selfId - the bot's own id, so an @ is placeheld with the right name.
 * @returns the messages, oldest first.
 */
export function forwardEntriesOf(data: unknown, selfId: string): HistoryEntry[] {
  const nodes = (data as { messages?: unknown } | undefined)?.messages
  if (!Array.isArray(nodes)) return []
  const out: HistoryEntry[] = []
  for (const [index, raw] of nodes.entries()) {
    const node = raw as {
      readonly sender?: { readonly user_id?: number | string; readonly nickname?: string; readonly card?: string }
      readonly content?: unknown
      readonly message?: unknown
      readonly time?: number
    }
    const payload = node.content ?? node.message
    if (payload === undefined) continue
    const parsed = parseMessage(payload as string | readonly MessageSegment[], selfId)
    if (parsed.text === '' && parsed.attachments.length === 0) continue
    const senderId = id(node.sender?.user_id)
    out.push({
      // A forward node carries no message id anyone can look up, and inventing
      // one would let a caller quote a message that does not exist.
      id: `forward:${index}`,
      at: (node.time ?? Math.floor(Date.now() / 1000)) * 1000,
      sender: {
        id: senderId,
        name: node.sender?.card !== undefined && node.sender.card !== '' ? node.sender.card : (node.sender?.nickname ?? senderId),
      },
      text: parsed.text,
      attachments: [...parsed.attachments],
    })
  }
  return out
}

/**
 * Convert one event.
 *
 * @param event - the raw OneBot event.
 * @param options - instance name and the ids of our own recent messages.
 * @returns the inbound event, or `undefined` for anything that is not a message.
 */
export function normalizeEvent(event: OneBotEvent, options: NormalizeOptions): InboundEvent | undefined {
  if (event.post_type !== 'message') return undefined
  const messageType = event.message_type
  if (messageType !== 'group' && messageType !== 'private') return undefined

  const selfId = id(event.self_id)
  const senderId = id(event.sender?.user_id ?? event.user_id)
  const messageId = id(event.message_id)
  if (selfId === '' || senderId === '' || messageId === '') return undefined

  const payload = event.message ?? event.raw_message ?? ''
  const parsed = parseMessage(payload, selfId)

  // A reply to one of our own messages is a request addressed to us, exactly as
  // an @ is. Without this the most common way people talk to a bot in a busy
  // group — quoting its last answer — would be treated as ambient chatter.
  const quotedUs = parsed.replyTo !== undefined && options.ownMessageIds.has(parsed.replyTo)

  const thread: ThreadRef =
    messageType === 'group'
      ? {
          source: 'onebot',
          instance: options.instance,
          channel: 'group',
          channelId: id(event.group_id),
          // The group's own name, not the sender's card: a card is a display name
          // someone can change at will, and the worker needs to name the place.
          ...(options.groupName === undefined ? {} : { channelName: options.groupName }),
        }
      : {
          source: 'onebot',
          instance: options.instance,
          channel: 'private',
          channelId: senderId,
        }

  // A private chat is inherently addressed: there is nobody else to answer.
  const addressed = messageType === 'private' ? true : parsed.addressed || quotedUs

  return {
    eventId: messageId,
    thread,
    sender: {
      id: senderId,
      name: event.sender?.card !== undefined && event.sender.card !== '' ? event.sender.card : (event.sender?.nickname ?? senderId),
      ...(event.sender?.role === undefined ? {} : { roles: [event.sender.role] }),
    },
    text: parsed.text,
    attachments: [...parsed.attachments],
    addressed,
    ...(parsed.replyTo === undefined ? {} : { replyTo: parsed.replyTo }),
    origin: senderId === selfId ? 'bot' : 'person',
  }
}
