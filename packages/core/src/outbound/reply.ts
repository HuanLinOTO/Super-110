/**
 * The one place a reply becomes a message.
 *
 * Super has exactly one outbound tool, so the shape of what leaves this system
 * is decided here rather than by whatever the model happens to write:
 *
 * - a **progress** line goes out immediately — a person reading a chat needs to
 *   know the work is moving, and waiting is the thing that makes a bot feel
 *   broken;
 * - a **conclusion** ends the turn, and the ticket it answers is closed on the
 *   other side of this call.
 *
 * Length is not *refused* here. The ceiling that used to live in this file
 * (`replyMaxChars` refusing anything longer, `longDocMinChars` demanding a
 * picture instead) turned one deployment's IM habit into a rule for every
 * channel: a pull-request comment needs paragraphs a chat window never will,
 * and a refusal is the one answer that helps nobody.
 *
 * A chat message is still *split*, and that is not the same thing. The prompt
 * asks for short messages and the model does not always obey: a real answer
 * went out as 120 characters with the punctuation optimised away, which nobody
 * can parse on the first read. Splitting keeps every word and delivers it as
 * the several messages a person would have typed, and it costs nothing when the
 * answer was already short.
 *
 * Turn-level de-duplication is deliberately absent: the tool layer cannot see a
 * turn id, and inventing one from timing would be worse than trusting the
 * prompt to ask for one conclusion.
 *
 * @module @super110/core/outbound/reply
 */

import { isChatChannel, type ThreadRef } from '../domain/model.ts'
import type { DeliverReceipt, OutboundAttachment, OutboundAttachmentRef, OutboundMessage } from '../source/contract.ts'
import type { SourceRouter } from './router.ts'

/** Which of the two replies this is. */
export type ReplyKind = 'progress' | 'conclusion'

export interface ReplyInput {
  readonly thread: ThreadRef
  readonly kind: ReplyKind
  readonly text?: string
  readonly attachments?: readonly OutboundAttachmentRef[]
}

/** Extensions that are pictures; everything else goes out as a document. */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])

/**
 * Decide what an attachment is from its path.
 *
 * The one place this judgement is made. A tool result that named a `.pdf`
 * should turn up as a document, not as a broken picture on whatever platform
 * happens to be connected.
 *
 * @param path - local path or URL.
 * @returns the typed attachment.
 */
export function attachmentOf(path: string): OutboundAttachment {
  const trimmed = path.trim()
  const withoutQuery = trimmed.split('?')[0] ?? trimmed
  const dot = withoutQuery.lastIndexOf('.')
  const extension = dot < 0 ? '' : withoutQuery.slice(dot).toLowerCase()
  if (IMAGE_EXTENSIONS.has(extension)) return { kind: 'image', path: trimmed }
  const name = withoutQuery.slice(Math.max(withoutQuery.lastIndexOf('/'), withoutQuery.lastIndexOf('\\')) + 1)
  return name === '' ? { kind: 'file', path: trimmed } : { kind: 'file', path: trimmed, name }
}

/**
 * How many characters one chat message may carry.
 *
 * Not a style preference. The failure this exists for is a real one: 120
 * characters in one bubble with every comma optimised away, which a reader has
 * to scan twice to find where one clause ends. Fifty is about two rendered
 * lines in every client this bot runs on.
 */
export const CHAT_CHUNK_CHARS = 50

/** Characters, counted the way a reader counts them. */
function width(text: string): number {
  return [...text].length
}

/**
 * Break one answer into the several messages a person would have sent.
 *
 * Boundaries in order of preference: after a sentence-ending mark, after a
 * space, then anywhere. The last one only fires on a run with no punctuation at
 * all — which is exactly the shape this was written for.
 *
 * @param text - the answer.
 * @param limit - characters per message.
 * @returns the pieces to send in order; empty when there was nothing to say.
 */
export function splitForChat(text: string, limit = CHAT_CHUNK_CHARS): string[] {
  // A message that already fits goes out untouched — flattening it first would
  // turn "第一句\n第二句" into one line for no reason, and the writer put that
  // break there on purpose.
  const trimmed = text.trim()
  if (trimmed === '') return []
  if (width(trimmed) <= limit) return [trimmed]
  const flat = trimmed.replace(/\r?\n+/g, ' ').replace(/[ \t]{2,}/g, ' ')

  const chunks: string[] = []
  let buffer = ''
  const flush = (): void => {
    const trimmed = buffer.trim()
    if (trimmed !== '') chunks.push(trimmed)
    buffer = ''
  }
  for (const atom of flat.split(/(?<=[。！？!?…~])|(?<=\s)/)) {
    if (atom === '') continue
    if (width(buffer + atom) > limit && buffer.trim() !== '') flush()
    buffer += atom
    // A single run longer than the whole limit, with neither punctuation nor a
    // space to break on. The only honest fallback is to cut it.
    while (width(buffer) > limit) {
      const chars = [...buffer]
      chunks.push(chars.slice(0, limit).join('').trim())
      buffer = chars.slice(limit).join('').replace(/^\s+/, '')
    }
  }
  flush()
  return chunks
}

export type ReplyResult =
  | { readonly ok: true; readonly receipt: DeliverReceipt }
  /** The only refusal left: there was nothing to say. */
  | { readonly ok: false; readonly reason: 'empty'; readonly message: string }

export class ReplyOrchestrator {
  constructor(private readonly router: SourceRouter) {}

  /**
   * Send one reply.
   *
   * @param input - the reply.
   * @returns the receipt, or the empty-reply refusal the caller reports back.
   */
  async send(input: ReplyInput): Promise<ReplyResult> {
    const text = (input.text ?? '').trim()
    const attachments = input.attachments ?? []
    if (text === '' && attachments.length === 0) {
      return { ok: false, reason: 'empty', message: '空回复：text 为空时必须至少带一个 attachments。' }
    }

    const chunks = isChatChannel(input.thread.source)
      ? splitForChat(text)
      : text === '' ? [] : [text]
    // Attachments ride the last message: the answer first, then the file it was
    // talking about.
    const messages: OutboundMessage[] =
      chunks.length === 0
        ? [{ attachments: [...attachments] }]
        : chunks.map((chunk, index) => ({
            text: chunk,
            ...(index === chunks.length - 1 && attachments.length > 0
              ? { attachments: [...attachments] }
              : {}),
          }))

    let receipt: DeliverReceipt | undefined
    for (const message of messages) receipt = await this.router.deliver(input.thread, message)
    return receipt === undefined
      ? { ok: false, reason: 'empty', message: '空回复：text 为空时必须至少带一个 attachments。' }
      : { ok: true, receipt }
  }
}
