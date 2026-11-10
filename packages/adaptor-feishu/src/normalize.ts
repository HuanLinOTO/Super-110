/**
 * Feishu event push → {@link InboundEvent}.
 *
 * Everything Feishu-shaped dies here. Above this line a message is a trigger
 * with a thread, a sender and some text; nothing downstream knows what a
 * `@_user_1` placeholder or a `merge_forward` is.
 *
 * @module @super110/adaptor-feishu/normalize
 */

import type { AttachmentRef, HistoryEntry, InboundEvent, ThreadRef } from '@super110/core'
import type {
  FeishuApiMessage,
  FeishuEventMessage,
  FeishuEventPayload,
  FeishuFileContent,
  FeishuMention,
  FeishuPostContent,
  FeishuPostElement,
  FeishuTextContent,
} from './wire.ts'

/** The kind this source registers as. */
export const FEISHU_KIND = 'feishu'

/** Who the bot is, as far as recognizing an address depends on it. */
export interface FeishuSelf {
  /** The bot's `open_id`, which is the id a push's @ mentions name it by. */
  readonly openId: string
  /** The bot's `union_id`, when the platform reports one; a second chance at the same question. */
  readonly unionId?: string
  /** How this bot should be named on the health card. */
  readonly name: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: FeishuSelf
  /**
   * Whether one of this process's own messages carries this id.
   *
   * Feishu's reply push names the quoted message but not who wrote it, so
   * "replied to me" cannot be read off the payload the way it can elsewhere.
   * The source keeps the ids it sent and lends the answer here. Absent means the
   * question is unanswerable and a quote never counts as addressing the bot.
   */
  readonly isOwnMessage?: (messageId: string) => boolean
}

/** Placeholders the platform leaves in text where a mention or a file was. */
const MENTION_KEY = /@_user_\d+/g

/**
 * A person's display name.
 *
 * The push carries no name, only ids, so the best honest label is the id itself:
 * inventing "某用户" would read as a real name to a worker that quotes it back.
 */
function nameOfSender(sender: { readonly open_id?: string; readonly union_id?: string; readonly user_id?: string } | undefined): string {
  if (sender === undefined) return ''
  return sender.open_id ?? sender.union_id ?? sender.user_id ?? ''
}

/** Which of the two channel kinds this source speaks in. */
function channelKindOf(chatType: string): 'group' | 'private' | undefined {
  // `topic` is a group with threads; a worker still answers the whole chat, so
  // the two are one channel kind and the thread inside it is not a thread here.
  if (chatType === 'group' || chatType === 'topic') return 'group'
  if (chatType === 'p2p') return 'private'
  return undefined
}

/** Whether one mention names this bot. */
function mentionsBot(mention: FeishuMention, self: FeishuSelf): boolean {
  const id = mention.id
  if (id === undefined) return false
  if (id.open_id !== undefined && id.open_id === self.openId) return true
  return self.unionId !== undefined && id.union_id === self.unionId
}

/**
 * Whether one message addressed the bot: a direct chat, an @, or a reply to
 * something this process itself sent.
 */
function addressedTo(message: FeishuEventMessage, options: NormalizeOptions): boolean {
  // A direct chat is inherently addressed: there is nobody else to answer.
  if (message.chat_type === 'p2p') return true
  for (const mention of message.mentions ?? []) {
    if (mentionsBot(mention, options.self)) return true
  }
  const quoted = message.parent_id ?? message.root_id
  return quoted !== undefined && options.isOwnMessage?.(quoted) === true
}

/**
 * Put real names back where the platform left placeholders.
 *
 * A worker reading `@_user_1 帮我看下` cannot tell whether it was addressed at
 * all; the mention table is the only place the platform says who that was.
 *
 * @param text - the text with `@_user_N` placeholders.
 * @param mentions - the table from the same message.
 * @returns the text with readable names.
 */
function resolveMentions(text: string, mentions: readonly FeishuMention[]): string {
  if (mentions.length === 0) return text
  return text.replace(MENTION_KEY, (placeholder) => {
    const match = mentions.find((mention) => mention.key === placeholder)
    return match?.name === undefined || match.name === '' ? placeholder : '@' + match.name
  })
}

/** Parse one `content` string, or undefined when it is not the JSON the platform promised. */
function parseContent<T>(content: string): T | undefined {
  try {
    const parsed: unknown = JSON.parse(content)
    return parsed !== null && typeof parsed === 'object' ? (parsed as T) : undefined
  } catch {
    return undefined
  }
}

/** One attachment, described from a key the platform holds the bytes behind. */
function keyedAttachment(kind: AttachmentRef['kind'], name: string | undefined, mediaType: string | undefined): AttachmentRef {
  // No `url` and no `path`: the only address Feishu gives out is one obtained by
  // another authenticated call, and copying it into an attachment would spread
  // the credential into every transcript the model's context reaches.
  return {
    kind,
    ...(name === undefined || name === '' ? {} : { name }),
    ...(mediaType === undefined || mediaType === '' ? {} : { mediaType }),
  }
}

/**
 * Flatten one rich-text (`post`) message.
 *
 * A post is paragraphs of inline elements, and dropping it to a bare placeholder
 * would throw away the only case where Feishu carries real formatting: a
 * screenshot with commentary under it.
 */
function flattenPost(post: FeishuPostContent, mentions: readonly FeishuMention[]): { text: string; attachments: AttachmentRef[] } {
  const attachments: AttachmentRef[] = []
  const lines: string[] = []
  const title = post.title ?? ''
  if (title !== '') lines.push(resolveMentions(title, mentions))
  for (const paragraph of post.content ?? []) {
    const parts: string[] = []
    for (const element of paragraph as readonly FeishuPostElement[]) {
      const tag = element.tag ?? ''
      if (tag === 'text') {
        parts.push(resolveMentions(element.text ?? '', mentions))
        continue
      }
      if (tag === 'a') {
        const label = element.text ?? element.href ?? ''
        parts.push(element.href === undefined ? label : label + '(' + element.href + ')')
        continue
      }
      if (tag === 'at') {
        parts.push(element.user_name !== undefined && element.user_name !== '' ? '@' + element.user_name : (element.user_id ?? ''))
        continue
      }
      if (tag === 'img') {
        attachments.push(keyedAttachment('image', undefined, undefined))
        parts.push('[图片]')
        continue
      }
      if (tag === 'media') {
        attachments.push(keyedAttachment('video', element.file_name, undefined))
        parts.push('[视频]')
        continue
      }
      if (tag === 'emotion') {
        parts.push('[表情]')
        continue
      }
      if (tag === 'code_block') {
        parts.push(element.text ?? '[代码]')
        continue
      }
      if (tag === 'hr') {
        parts.push('---')
      }
    }
    const line = parts.join('').trim()
    if (line !== '') lines.push(line)
  }
  return { text: lines.join('\n').trim(), attachments }
}

/**
 * Flatten one message into text plus attachments.
 *
 * The placeholders are what keeps a worker from answering a question about a
 * screenshot it was never told existed.
 *
 * @param messageType - the platform's `message_type` / `msg_type`.
 * @param contentJson - the JSON text the platform put in `content` / `body.content`.
 * @param mentions - the mention table from the same message.
 * @returns the flattened text and the attachments it named.
 */
export function flattenContent(
  messageType: string,
  contentJson: string,
  mentions: readonly FeishuMention[] = [],
): { text: string; attachments: AttachmentRef[] } {
  if (messageType === 'text') {
    const content = parseContent<FeishuTextContent>(contentJson)
    if (content === undefined) return { text: '', attachments: [] }
    return { text: resolveMentions(content.text ?? '', mentions).trim(), attachments: [] }
  }
  if (messageType === 'post') {
    const content = parseContent<FeishuPostContent>(contentJson)
    return content === undefined ? { text: '', attachments: [] } : flattenPost(content, mentions)
  }
  if (messageType === 'image') {
    return { text: '[图片]', attachments: [keyedAttachment('image', undefined, undefined)] }
  }
  if (messageType === 'file') {
    const content = parseContent<FeishuFileContent>(contentJson)
    const name = content?.file_name
    return { text: '[文件: ' + (name === undefined || name === '' ? '未命名' : name) + ']', attachments: [keyedAttachment('file', name, undefined)] }
  }
  if (messageType === 'audio') {
    const content = parseContent<FeishuFileContent>(contentJson)
    return { text: '[语音]', attachments: [keyedAttachment('audio', content?.file_name, undefined)] }
  }
  if (messageType === 'media') {
    // Feishu has no separate video type: a video is a `media` message.
    const content = parseContent<FeishuFileContent>(contentJson)
    return { text: '[视频]', attachments: [keyedAttachment('video', content?.file_name, undefined)] }
  }
  if (messageType === 'sticker') {
    return { text: '[表情]', attachments: [] }
  }
  if (messageType === 'merge_forward') {
    // The contents sit behind an id this adapter does not expand (see
    // `forward` in source.ts); saying so is better than one silent line.
    return { text: '[合并转发]', attachments: [] }
  }
  if (messageType === 'share_chat') return { text: '[群名片]', attachments: [] }
  if (messageType === 'share_user') return { text: '[名片]', attachments: [] }
  if (messageType === 'interactive') return { text: '[卡片]', attachments: [] }
  if (messageType === 'system') return { text: '', attachments: [] }
  // An unknown type is named rather than swallowed: "the platform sent something
  // this adapter does not know" is a fact worth reading in a transcript.
  return { text: '[未支持的消息类型: ' + messageType + ']', attachments: [] }
}

/** Epoch milliseconds out of the string the platform uses for time. */
function atOf(createTime: string | undefined): number {
  const parsed = Number(createTime ?? '')
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now()
}

/**
 * Convert one event push.
 *
 * @param payload - a v2 push the callback already trusted.
 * @param options - instance name and who the bot is.
 * @returns the inbound event, or undefined for anything that is not a request.
 */
export function normalizeEvent(payload: FeishuEventPayload, options: NormalizeOptions): InboundEvent | undefined {
  // Only one event type is a request. Everything else the console may push —
  // read receipts, chat updates — is a fact about the conversation, not
  // somebody asking for something.
  if (payload.header?.event_type !== 'im.message.receive_v1') return undefined
  const message = payload.event?.message
  if (message === undefined) return undefined
  const channel = channelKindOf(message.chat_type)
  if (channel === undefined) return undefined

  const senderId = nameOfSender(payload.event?.sender?.sender_id)
  if (senderId === '') return undefined

  const flattened = flattenContent(message.message_type, message.content, message.mentions)
  // Nothing to answer: an empty text message, or a system notice the platform
  // relays through the same event. Waking a model with no content costs a turn
  // and produces an apology.
  if (flattened.text === '' && flattened.attachments.length === 0) return undefined

  const thread: ThreadRef = {
    source: FEISHU_KIND,
    instance: options.instance,
    channel,
    channelId: message.chat_id,
    // No channelName: the push carries only the chat id, and paying a second
    // API call per message for a display label is not worth it. A worker still
    // has the id, which is what a reply needs.
  }

  const quoted = message.parent_id ?? message.root_id
  return {
    // The platform's message id, which is what a replay repeats. A counter would
    // hand the core a different id for the same words after a restart.
    eventId: message.message_id,
    thread,
    sender: { id: senderId, name: senderId },
    text: flattened.text,
    attachments: flattened.attachments,
    addressed: addressedTo(message, options),
    ...(quoted === undefined || quoted === '' ? {} : { replyTo: quoted }),
    // Another app's message is not a person asking for anything, and answering
    // it is how two bots end up in an infinite conversation.
    origin: payload.event?.sender?.sender_type === 'app' ? 'bot' : 'person',
  }
}

/**
 * Flatten one message the read API handed back.
 *
 * Separate from {@link normalizeEvent} because a read-back message is not an
 * event: it was not addressed to anybody and woke nothing.
 *
 * @param message - one item of `GET /open-apis/im/v1/messages`.
 * @returns the entry the core reads.
 */
export function historyEntryOf(message: FeishuApiMessage): HistoryEntry {
  const flattened = flattenContent(message.msg_type ?? 'text', message.body?.content ?? '', message.mentions)
  const senderId = message.sender?.id ?? ''
  return {
    id: message.message_id,
    at: atOf(message.create_time),
    // The read API reports the sender's id but not their name; the id is the
    // identity anyway, and a made-up label would read as one.
    sender: { id: senderId, name: senderId },
    text: flattened.text,
    attachments: [...flattened.attachments],
  }
}

/**
 * The `HistoryEntry` equivalent of an event push.
 *
 * Used for the ids this source sent itself, so a quote of one's own message can
 * be answered without a round trip.
 *
 * @param message - the message as it was pushed.
 * @returns the entry the core reads.
 */
export function historyEntryOfEvent(message: FeishuEventMessage, sender: { id: string; name: string }): HistoryEntry {
  const flattened = flattenContent(message.message_type, message.content, message.mentions)
  return {
    id: message.message_id,
    at: atOf(message.create_time),
    sender,
    text: flattened.text,
    attachments: [...flattened.attachments],
  }
}

export { nameOfSender }
