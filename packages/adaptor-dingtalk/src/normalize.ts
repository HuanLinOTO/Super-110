/**
 * DingTalk callback → {@link InboundEvent}.
 *
 * Everything DingTalk-shaped dies here. Above this line a message is a trigger
 * with a thread, a sender and some text; nothing downstream knows what a
 * `downloadCode` or an `isInAtList` is.
 *
 * Two platform facts shape this file:
 *
 * - every id DingTalk hands out is encrypted (`$:LWCP_v1:$…`, `cid…==`), so they
 *   are compared and forwarded as opaque strings and never parsed;
 * - there is no "quoted message" field on a callback, so a reply cannot carry a
 *   pointer to what it answers. That is why {@link normalizeCallback} never sets
 *   `replyTo`: inventing one would make the core promise words it cannot fetch.
 *
 * @module @super110/adaptor-dingtalk/normalize
 */

import type { AttachmentRef, InboundEvent, ThreadRef } from '@super110/core'
import type { DingtalkBotMessage, DingtalkMediaContent } from './wire.ts'

/** The kind this source registers as. */
export const DINGTALK_KIND = 'dingtalk'

/** Who the robot is, as far as recognizing itself in a callback depends on it. */
export interface DingtalkSelf {
  /** Encrypted robot id (`chatbotUserId`), learned from the first callback. */
  readonly id: string
  /** The robot's code, as configured and as callbacks echo it. */
  readonly robotCode: string
  /** How this robot is named on the health card. */
  readonly name: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: DingtalkSelf
}

/** Whether this callback came from a group or from a one-to-one chat. */
function channelOf(body: DingtalkBotMessage): 'group' | 'private' | undefined {
  // `1` is one-to-one and `2` is a group. Any other value is a conversation kind
  // this adapter has no way to answer in, and guessing one would route a reply
  // into the wrong place.
  if (body.conversationType === '1') return 'private'
  if (body.conversationType === '2') return 'group'
  return undefined
}

/**
 * The identity to attribute the message to.
 *
 * `senderStaffId` is the organisation userId a person is actually addressed by,
 * which is also what the one-to-one send API takes; `senderId` is the encrypted
 * fallback that is always present. The first is preferred because an allow-list
 * an operator writes is a list of userIds.
 */
function senderIdOf(body: DingtalkBotMessage): string {
  const staff = body.senderStaffId ?? ''
  if (staff !== '') return staff
  return body.senderId ?? ''
}

/** One attachment, described but not fetched. */
function mediaRef(kind: AttachmentRef['kind'], name?: string): AttachmentRef {
  return name === undefined || name === '' ? { kind } : { kind, name }
}

/**
 * Flatten one rich-text body into words plus placeholders.
 *
 * The picture entries are placeheld rather than fetched: a `downloadCode` is a
 * handle that has to be traded for a short-lived URL through another API call,
 * and an adapter that performs that exchange eagerly would download every picture
 * anybody ever pastes, most of which nothing asks about.
 */
function flattenRichText(content: DingtalkMediaContent): { text: string; attachments: AttachmentRef[] } {
  const parts: string[] = []
  const attachments: AttachmentRef[] = []
  for (const item of content.richText ?? []) {
    if (item.type === 'picture' || item.downloadCode !== undefined) {
      attachments.push(mediaRef('image'))
      parts.push('[图片]')
      continue
    }
    const words = (item.text ?? '').trim()
    if (words !== '') parts.push(words)
  }
  return { text: parts.join(' ').trim(), attachments }
}

/**
 * Flatten one callback body into text plus attachments.
 *
 * A picture with no words is otherwise an invisible message: the placeholders are
 * what keeps a worker from answering a question about a screenshot it was never
 * told existed.
 */
function flatten(body: DingtalkBotMessage): { text: string; attachments: AttachmentRef[] } {
  const type = body.msgtype ?? ''
  const content = body.content
  if (type === 'text') return { text: (body.text?.content ?? '').trim(), attachments: [] }
  if (type === 'richText') {
    return content === undefined ? { text: '[富文本]', attachments: [] } : flattenRichText(content)
  }
  if (type === 'picture') return { text: '[图片]', attachments: [mediaRef('image')] }
  if (type === 'audio') return { text: '[语音]', attachments: [mediaRef('audio')] }
  if (type === 'video') return { text: '[视频]', attachments: [mediaRef('video')] }
  if (type === 'file') {
    const name = content?.fileName
    return { text: '[文件: ' + (name ?? '未命名') + ']', attachments: [mediaRef('file', name)] }
  }
  // A type this adapter does not know is still named: a worker seeing
  // "[未知: markdown]" knows something arrived, which beats silence.
  return { text: type === '' ? '' : '[未知: ' + type + ']', attachments: [] }
}

/**
 * Whether this message addressed the robot.
 *
 * A one-to-one chat is inherently addressed — there is nobody else in it. In a
 * group, DingTalk only delivers callbacks for messages that @-mention the robot
 * at all, and `isInAtList` says whether this particular one did. The `atUsers`
 * comparison is a second opinion for payloads that omit the flag.
 *
 * @param body - one callback body.
 * @param self - who this robot is.
 * @param channel - which kind of conversation this is.
 * @returns true when a person was talking to the robot.
 */
export function addressedTo(
  body: DingtalkBotMessage,
  self: DingtalkSelf,
  channel: 'group' | 'private',
): boolean {
  if (channel === 'private') return true
  if (body.isInAtList === true) return true
  if (self.id === '') return false
  return (body.atUsers ?? []).some((entry) => entry.dingtalkId === self.id)
}

/**
 * Convert one callback body.
 *
 * @param body - the decoded `data` of a CALLBACK frame.
 * @param options - instance name and who the robot is.
 * @returns the inbound event, or undefined for anything this adapter cannot answer.
 */
export function normalizeCallback(
  body: DingtalkBotMessage,
  options: NormalizeOptions,
): InboundEvent | undefined {
  const channel = channelOf(body)
  if (channel === undefined) return undefined
  const messageId = body.msgId ?? ''
  const conversationId = body.conversationId ?? ''
  // Without a platform message id there is no idempotency key, and without a
  // conversation there is nowhere to answer: both are refusals, not defaults.
  if (messageId === '' || conversationId === '') return undefined
  const senderId = senderIdOf(body)
  if (senderId === '') return undefined

  // A one-to-one reply is addressed by userId, so a private message from somebody
  // outside the organisation cannot be answered at all. Reporting it anyway would
  // make the core open a ticket nobody can ever close with an answer.
  if (channel === 'private' && (body.senderStaffId ?? '') === '') return undefined

  const flattened = flatten(body)
  const thread: ThreadRef =
    channel === 'group'
      ? {
          source: DINGTALK_KIND,
          instance: options.instance,
          channel: 'group',
          // The group conversation id doubles as the send API's openConversationId.
          channelId: conversationId,
          ...(body.conversationTitle === undefined || body.conversationTitle === ''
            ? {}
            : { channelName: body.conversationTitle }),
        }
      : {
          source: DINGTALK_KIND,
          instance: options.instance,
          channel: 'private',
          // For a one-to-one chat the send API takes the person's userId, so that
          // is the id the thread has to carry for a reply to be possible.
          channelId: senderId,
        }

  return {
    // DingTalk message ids are unique per conversation, not per tenant, so the
    // conversation is part of the identity or two chats would de-duplicate each
    // other's messages. Both halves are stable, which is what a reconnect replay
    // needs to land on the same key.
    eventId: conversationId + ':' + messageId,
    thread,
    sender: { id: senderId, name: body.senderNick === undefined || body.senderNick === '' ? senderId : body.senderNick },
    text: flattened.text,
    attachments: [...flattened.attachments],
    addressed: addressedTo(body, options.self, channel),
    // A robot's own message is not a person asking for anything, and answering it
    // is how two robots end up in an infinite conversation. Callbacks do not
    // normally carry the robot's own messages, but the contract asks and the field
    // to compare is right there.
    origin: options.self.id !== '' && body.senderId === options.self.id ? 'bot' : 'person',
  }
}

/**
 * What this callback says about the robot's own identity.
 *
 * Learned from the traffic rather than configured: DingTalk puts `chatbotUserId`
 * on every callback, so making an operator copy it into a config row would be a
 * second place for the same fact to be wrong.
 *
 * @param body - one callback body.
 * @returns the robot id and code, when the payload carried them.
 */
export function selfOf(body: DingtalkBotMessage): { id: string; robotCode: string } {
  return { id: body.chatbotUserId ?? '', robotCode: body.robotCode ?? '' }
}
