/**
 * OneBot v11 message parsing.
 *
 * Two wire shapes arrive: the CQ-code string (`[CQ:at,qq=123] 在吗`) and the
 * segmented array. Both are flattened here into the same three answers the rest
 * of this project cares about — what was said, whether it addressed the bot, and
 * what non-text content came with it.
 *
 * CQ escaping is not optional: a literal `[CQ:` inside a message would otherwise
 * be re-parsed as markup, and a message containing a URL-encoded comma is common
 * enough in Chinese chat that getting this wrong silently shreds text.
 *
 * @module @super110/adaptor-onebot/cq
 */

import type { AttachmentRef } from '@super110/core'

/** One parsed inbound message. */
export interface ParsedMessage {
  /** Flattened text, with non-text elements replaced by bracketed placeholders. */
  readonly text: string
  /** Whether the message addressed the bot (an at, or a reply to one of its messages). */
  readonly addressed: boolean
  /** Non-text content carried by the message. */
  readonly attachments: readonly AttachmentRef[]
  /** Id of the message this one replies to, when it is a reply. */
  readonly replyTo?: string
}

/** One OneBot v11 message segment. */
export type MessageSegment =
  | { readonly type: 'text'; readonly data: { readonly text?: string } }
  | { readonly type: 'at'; readonly data: { readonly qq?: string | number } }
  | { readonly type: 'reply'; readonly data: { readonly id?: string | number } }
  | { readonly type: 'image'; readonly data: Record<string, unknown> }
  | { readonly type: 'file'; readonly data: Record<string, unknown> }
  | { readonly type: 'record'; readonly data: Record<string, unknown> }
  | { readonly type: 'video'; readonly data: Record<string, unknown> }
  | { readonly type: 'forward'; readonly data: Record<string, unknown> }
  | { readonly type: string; readonly data?: Record<string, unknown> }

const ESCAPES: readonly [RegExp, string][] = [
  [/&#44;/g, ','],
  [/&#91;/g, '['],
  [/&#93;/g, ']'],
  [/&amp;/g, '&'],
]

/** Undo OneBot's CQ escaping. */
export function unescapeCq(input: string): string {
  let out = input
  for (const [pattern, replacement] of ESCAPES) out = out.replace(pattern, replacement)
  return out
}

/** Apply OneBot's CQ escaping, for building an outbound message string. */
export function escapeCq(input: string): string {
  // split/join rather than regex literals: a character-class bracket in a regex
  // is exactly the kind of escaping that silently rots when this file is edited.
  return input
    .split('&')
    .join('&amp;')
    .split('[')
    .join('&#91;')
    .split(']')
    .join('&#93;')
    .split(',')
    .join('&#44;')
}

/** Split `a=1,b=2` into a record, unescaping every value. */
function parseParams(raw: string): Record<string, string> {
  const params: Record<string, string> = {}
  for (const pair of raw.split(',')) {
    if (pair === '') continue
    const index = pair.indexOf('=')
    if (index < 0) {
      params[unescapeCq(pair)] = ''
      continue
    }
    params[unescapeCq(pair.slice(0, index))] = unescapeCq(pair.slice(index + 1))
  }
  return params
}

/** One decoded CQ element. */
export interface CqElement {
  readonly type: string
  readonly data: Record<string, string>
}

/**
 * Decode a CQ-code message string into elements.
 *
 * @param message - the raw `message` field.
 * @returns text elements interleaved with structured ones, in order.
 */
export function decodeCqString(message: string): CqElement[] {
  const elements: CqElement[] = []
  let cursor = 0
  while (cursor < message.length) {
    const start = message.indexOf('[CQ:', cursor)
    if (start < 0) {
      const tail = message.slice(cursor)
      if (tail !== '') elements.push({ type: 'text', data: { text: unescapeCq(tail) } })
      break
    }
    if (start > cursor) {
      elements.push({ type: 'text', data: { text: unescapeCq(message.slice(cursor, start)) } })
    }
    const end = message.indexOf(']', start)
    if (end < 0) {
      // Unterminated markup is text, not a parse failure: dropping it would lose
      // whatever the person actually said.
      elements.push({ type: 'text', data: { text: unescapeCq(message.slice(start)) } })
      break
    }
    const inner = message.slice(start + 4, end)
    const comma = inner.indexOf(',')
    if (comma < 0) elements.push({ type: inner.trim(), data: {} })
    else elements.push({ type: inner.slice(0, comma).trim(), data: parseParams(inner.slice(comma + 1)) })
    cursor = end + 1
  }
  return elements
}

/** Normalize the segmented array form into the same element shape. */
export function normalizeSegments(segments: readonly MessageSegment[]): CqElement[] {
  return segments.map((segment) => ({
    type: segment.type,
    data: Object.fromEntries(
      Object.entries(segment.data ?? {}).map(([key, value]) => [key, String(value ?? '')]),
    ),
  }))
}

/** Placeholder shown to the model in place of content it cannot read. */
function placeholder(type: string, data: Record<string, string>): string {
  switch (type) {
    case 'image':
      return '[图片]'
    case 'record':
      return '[语音]'
    case 'video':
      return '[视频]'
    case 'file':
      return data['name'] === undefined ? '[文件]' : `[文件: ${data['name']}]`
    case 'forward':
      // The id is the only handle on the contents: without it the model knows
      // there is a chat record and has no way to ask for it.
      return data['id'] === undefined ? '[合并转发]' : `[合并转发 id=${data['id']}]`
    case 'face':
      return '[表情]'
    case 'mface':
    case 'marketface':
      return '[表情]'
    case 'at': {
      const qq = data['qq'] ?? ''
      return qq === 'all' ? '@全体成员' : `@${data['name'] ?? qq}`
    }
    default:
      return `[${type}]`
  }
}

/** Turn one attachment-bearing element into a reference the core can carry. */
function attachmentOf(element: CqElement): AttachmentRef | undefined {
  const { type, data } = element
  const url = data['url']
  const file = data['file']
  const kind =
    type === 'image' ? 'image' : type === 'record' ? 'audio' : type === 'video' ? 'video' : type === 'file' ? 'file' : undefined
  if (kind === undefined) return undefined
  return {
    kind,
    ...(url === undefined || url === '' ? {} : { url }),
    ...(file === undefined || file === '' ? {} : { name: file }),
    ...(data['file_size'] === undefined ? {} : { bytes: Number(data['file_size']) }),
  }
}

/**
 * Flatten one message into text, addressing and attachments.
 *
 * @param message - a CQ-code string or a segment array.
 * @param selfId - the bot's own id, used to decide whether the message addressed it.
 * @returns the parsed message.
 */
export function parseMessage(message: string | readonly MessageSegment[], selfId: string): ParsedMessage {
  const elements = typeof message === 'string' ? decodeCqString(message) : normalizeSegments(message)
  const parts: string[] = []
  const attachments: AttachmentRef[] = []
  let addressed = false
  let replyTo: string | undefined

  for (const element of elements) {
    if (element.type === 'text') {
      const text = element.data['text'] ?? ''
      if (text !== '') parts.push(text)
      continue
    }
    if (element.type === 'at') {
      const qq = element.data['qq'] ?? ''
      if (qq === selfId) addressed = true
      parts.push(placeholder('at', element.data))
      continue
    }
    if (element.type === 'reply') {
      const id = element.data['id']
      // A reply to one of our own messages addresses us. OneBot does not say who
      // the target belongs to, so the caller resolves that and may upgrade this.
      if (id !== undefined && id !== '') replyTo = id
      continue
    }
    const attachment = attachmentOf(element)
    if (attachment) attachments.push(attachment)
    parts.push(placeholder(element.type, element.data))
  }

  return {
    text: parts.join('').trim(),
    addressed,
    attachments,
    ...(replyTo === undefined ? {} : { replyTo }),
  }
}
