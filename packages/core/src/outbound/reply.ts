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
  readonly verification?: {
    readonly verdict: 'verified' | 'unverified'
    readonly notes: string
    readonly evidence?: readonly string[]
  }
  readonly workerVerification?: OutboundMessage['workerVerification']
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
 * Not a style preference, and not a bullseye either. The failure this exists
 * for is real: 120 characters in one bubble that a reader has to scan twice.
 * But a ceiling set too low is its own failure — it turns a perfectly readable
 * sixty-character answer into two half-sentences, and dropping the ceiling to
 * fifty is what produced "删掉 .nuxt 和 / node_modules/.cache 重新 build".
 *
 * Eighty is about four rendered lines, which every client this bot runs on
 * shows without scrolling. The prompt asks for far less than this; anything at
 * or under it is left exactly as written.
 */
export const CHAT_CHUNK_CHARS = 80

/** Characters, counted the way a reader counts them. */
function width(text: string): number {
  return [...text].length
}

/**
 * Where one chat message may end.
 *
 * A comma counts. The first version of this only knew sentence-ending marks,
 * which is precisely what a Chinese chat message does not reliably contain —
 * the prompt lets her drop the full stop, so "这个我查了一下，……，……" arrives
 * with commas and nothing else, and a splitter that only breaks on full stops
 * cuts wherever the limit happens to land. That is how "确认具体是哪 / 个主体"
 * gets sent: a word sliced in half by a rule that had nowhere else to cut.
 *
 * The mark stays with the message it ends. One that opens with "，" reads like
 * a dropped word, and one that opens with a space reads like a typo.
 */
const BREAK_AFTER = /(?<=[。！？!?…，、；：])|(?<=\s)/

/**
 * Break one answer into the several messages a person would have sent.
 *
 * Every break lands on punctuation or a space, so nothing is ever cut through
 * the middle of a word. A run with neither — no comma, no space, nothing — is
 * left whole unless it is worse than twice the limit, because a long sentence
 * somebody can still read beats two fragments nobody can.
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
    const done = buffer.trim()
    if (done !== '') chunks.push(done)
    buffer = ''
  }
  const add = (piece: string): void => {
    if (buffer.trim() !== '' && width(buffer + piece) > limit) flush()
    buffer += piece
  }

  for (const piece of flat.split(BREAK_AFTER)) {
    if (piece === '') continue
    // Under twice the limit, sending the run whole beats cutting it. Past
    // twice, nobody is reading it anyway and the cut is the lesser evil.
    if (width(piece) <= limit * 2) {
      add(piece)
      continue
    }
    const chars = [...piece]
    for (let at = 0; at < chars.length; at += limit) add(chars.slice(at, at + limit).join(''))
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

    const chunks = input.thread.replyToMessageId === undefined && isChatChannel(input.thread.source)
      ? splitForChat(text)
      : text === '' ? [] : [text]
    // Attachments ride the last message: the answer first, then the file it was
    // talking about.
    const messages: OutboundMessage[] =
      chunks.length === 0
        ? [{ attachments: [...attachments] }]
        : chunks.map((chunk, index) => ({
            text: chunk,
            ...(index === 0 && input.workerVerification !== undefined ? { workerVerification: input.workerVerification } : {}),
            ...(input.thread.replyToMessageId !== undefined && input.kind === 'progress' ? { progress: true } : {}),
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
