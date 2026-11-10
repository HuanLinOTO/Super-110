/**
 * WeCom message callback → {@link InboundEvent}.
 *
 * Everything WeCom-shaped dies here. Above this line a message is a trigger with
 * a thread, a sender and some text; nothing downstream knows what a `mixed`
 * run or an `aeskey` is.
 *
 * Three platform facts shape this file:
 *
 * - there is no structured mention list. In a group the @ is literal text
 *   ("@Bot 帮我看下"), so the bot's display name is the only thing that can tell
 *   being addressed from being named. That is why the name is configuration
 *   rather than something derived;
 * - a voice note arrives as its transcript, so it is words, not an attachment;
 * - an attachment arrives as a pre-signed url plus the key its bytes are
 *   encrypted under. Neither is useful to a consumer that did not download and
 *   decrypt it, so normalization records the kind and drops the address.
 *
 * @module @super110/adaptor-wecom/normalize
 */

import type { AttachmentRef, InboundEvent, ThreadRef } from '@super110/core'
import type { WecomMediaBody, WecomMixedItem, WecomMsgCallbackBody } from './wire.ts'

/** The kind this source registers as. */
export const WECOM_KIND = 'wecom'

/** Who the bot is, as far as recognizing itself depends on it. */
export interface WecomSelf {
  /** The bot id the platform names on every callback as `aibotid`. */
  readonly botId: string
  /** How this bot is named on the health card. */
  readonly name: string
}

export interface NormalizeOptions {
  /** Configured instance name, recorded on the thread. */
  readonly instance: string
  readonly self: WecomSelf
  /**
   * The bot's display name in a chat.
   *
   * Empty means a group message can never be recognized as addressing the bot,
   * which is the honest answer when nobody said what the bot is called: guessing
   * would turn "somebody mentioned a bot" into "somebody talked to this bot".
   */
  readonly botName: string
}

/** Which of the two conversation kinds this source speaks in. */
function channelOf(chatType: string | undefined): 'group' | 'private' | undefined {
  if (chatType === 'single') return 'private'
  if (chatType === 'group') return 'group'
  // Any other value is a conversation kind this adapter has no way to answer in,
  // and guessing one would route a reply into the wrong place.
  return undefined
}

/** One attachment, described but not fetched. */
function mediaRef(kind: AttachmentRef['kind']): AttachmentRef {
  return { kind }
}

/**
 * Flatten one 图文混排 run set.
 *
 * The runs are in the order the sender composed them, so joining them in that
 * order is the difference between "看看这个[图片]对吗" and a pile of parts.
 */
function flattenMixed(items: readonly WecomMixedItem[]): { text: string; attachments: AttachmentRef[] } {
  const parts: string[] = []
  const attachments: AttachmentRef[] = []
  for (const item of items) {
    const type = item.msgtype ?? ''
    if (type === 'text') {
      const words = (item.text?.content ?? '').trim()
      if (words !== '') parts.push(words)
      continue
    }
    if (type === 'voice') {
      // A transcript, not audio: the sender's own words, so it belongs in the
      // text alongside what was typed.
      const words = (item.voice?.content ?? '').trim()
      if (words !== '') parts.push(words)
      continue
    }
    const media = mediaAt(type, item)
    if (media === undefined) continue
    attachments.push(mediaRef(media.kind))
    parts.push(media.placeholder)
  }
  return { text: parts.join(' ').trim(), attachments }
}

/** The kind and placeholder one attachment run contributes. */
function mediaAt(type: string, item: WecomMixedItem): { kind: AttachmentRef['kind']; placeholder: string } | undefined {
  const present = (body: WecomMediaBody | undefined): boolean => body !== undefined && (body.url ?? '') !== ''
  if (type === 'image' && present(item.image)) return { kind: 'image', placeholder: '[图片]' }
  if (type === 'video' && present(item.video)) return { kind: 'video', placeholder: '[视频]' }
  if (type === 'file' && present(item.file)) return { kind: 'file', placeholder: '[文件]' }
  return undefined
}

/**
 * Flatten one callback body into text plus attachments.
 *
 * The placeholders are what keeps a worker from answering a question about a
 * screenshot it was never told existed.
 */
function flatten(body: WecomMsgCallbackBody): { text: string; attachments: AttachmentRef[] } {
  const type = body.msgtype ?? ''
  if (type === 'text') return { text: (body.text?.content ?? '').trim(), attachments: [] }
  if (type === 'voice') {
    // WeCom transcribes on its side; the words arrive instead of the audio.
    return { text: (body.voice?.content ?? '').trim(), attachments: [] }
  }
  if (type === 'image') return { text: '[图片]', attachments: [mediaRef('image')] }
  if (type === 'video') return { text: '[视频]', attachments: [mediaRef('video')] }
  // A file carries only a url and a key — no name, no size, no media type — so
  // the placeholder is all this adapter can honestly say about it.
  if (type === 'file') return { text: '[文件]', attachments: [mediaRef('file')] }
  if (type === 'mixed') return flattenMixed(body.mixed?.msg_item ?? [])
  // A kind this adapter cannot read is still named: a worker seeing
  // "[未知: xxx]" knows something arrived, which beats silence.
  return { text: type === '' ? '' : '[未知: ' + type + ']', attachments: [] }
}

/**
 * Remove this bot's own name from the text.
 *
 * A group message reaches the model as "@十一灵 帮我看下"; the @ is addressed to
 * the bot by definition, so keeping it is one more token that means nothing to
 * the reader. Only the configured name is removed — stripping every @ would eat
 * somebody else's mention, which is content.
 *
 * @param text - the words as the platform sent them.
 * @param botName - the bot's display name; empty removes nothing.
 * @returns the text with this bot's mentions taken out and the gaps tidied.
 */
export function stripBotMention(text: string, botName: string): string {
  if (botName === '') return text.trim()
  const needle = '@' + botName
  if (!text.includes(needle)) return text.trim()
  return text.split(needle).join(' ').replace(/[ \t]+/g, ' ').trim()
}

/**
 * Whether this message addressed the bot.
 *
 * @param body - one callback body.
 * @param botName - the bot's display name.
 * @param channel - which kind of conversation this is.
 * @returns true when a person was talking to the bot.
 */
export function addressedTo(
  body: WecomMsgCallbackBody,
  botName: string,
  channel: 'group' | 'private',
): boolean {
  // A direct chat is inherently addressed: there is nobody else in it.
  if (channel === 'private') return true
  if (botName === '') return false
  const text = (body.text?.content ?? '') + ' ' + (body.voice?.content ?? '')
    + ' ' + (body.mixed?.msg_item ?? []).map((item) => (item.text?.content ?? '')).join(' ')
  return text.includes('@' + botName)
}

/**
 * Convert one message callback.
 *
 * @param body - the body of an `aibot_msg_callback` frame.
 * @param options - instance name, who the bot is, and what it is called.
 * @returns the inbound event, or undefined for anything this adapter cannot answer.
 */
export function normalizeCallback(
  body: WecomMsgCallbackBody,
  options: NormalizeOptions,
): InboundEvent | undefined {
  const channel = channelOf(body.chattype)
  if (channel === undefined) return undefined
  const messageId = body.msgid ?? ''
  const senderId = body.from?.userid ?? ''
  // Without a platform message id there is no idempotency key; without a sender
  // there is nobody to attribute the words to. Both are refusals, not defaults.
  if (messageId === '' || senderId === '') return undefined
  // A direct chat's id is the conversation id, but a payload that omits it can
  // still be answered by addressing the person, which is what the send frame
  // takes for a single chat.
  const chatId = (body.chatid ?? '') === '' ? senderId : (body.chatid ?? '')
  if (chatId === '') return undefined

  const flattened = flatten(body)
  // Nothing to answer: a message with no words and no attachment, such as a
  // callback whose only content is a kind this adapter does not read. Waking a
  // model with no content costs a turn and produces an apology.
  if (flattened.text === '' && flattened.attachments.length === 0) return undefined

  const text = stripBotMention(flattened.text, options.botName)
  const thread: ThreadRef = {
    source: WECOM_KIND,
    instance: options.instance,
    channel,
    channelId: chatId,
    // No channelName: a callback carries the chat id and never its title, and
    // paying an API call per message for a display label is not worth it.
  }

  return {
    // Message ids are unique per conversation, not per tenant, so the chat is
    // part of the identity or two conversations would de-duplicate each other's
    // messages. Both halves are stable, which is what a reconnect replay needs
    // to land on the same key.
    eventId: chatId + ':' + messageId,
    thread,
    // The protocol carries no display name at all, so the id is the name: a
    // made-up label would read as a real one to whoever quotes it back.
    sender: { id: senderId, name: senderId },
    text,
    attachments: [...flattened.attachments],
    addressed: addressedTo(body, options.botName, channel),
    // No replyTo: some implementations of this protocol show a `quote` block,
    // but its shape is not documented anywhere this adapter could verify, and a
    // replyTo that points at an id nothing can resolve would make the core
    // promise words it cannot fetch.
    //
    // No bot detection either: a callback carries no sender-kind flag, so this
    // adapter cannot tell another bot's message from a person's. Direct chat
    // between two bots is not a thing WeCom offers, which is why the gap is
    // survivable rather than ignored.
    origin: 'person',
  }
}
