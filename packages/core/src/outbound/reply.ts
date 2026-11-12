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
 * Length is not judged here. The ceiling that used to live in this file
 * (`replyMaxChars` refusing anything longer, `longDocMinChars` demanding a
 * picture instead) turned one deployment's IM habit into a rule for every
 * channel: a pull-request comment needs paragraphs that a chat window never
 * will, and a refusal is the one answer that helps nobody. How much to say is a
 * property of the conversation, which the model can see and this layer cannot.
 *
 * Turn-level de-duplication is deliberately absent: the tool layer cannot see a
 * turn id, and inventing one from timing would be worse than trusting the
 * prompt to ask for one conclusion.
 *
 * @module @super110/core/outbound/reply
 */

import type { ThreadRef } from '../domain/model.ts'
import type { DeliverReceipt, OutboundAttachment, OutboundAttachmentRef } from '../source/contract.ts'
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

    const message = {
      ...(text === '' ? {} : { text }),
      ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
    }
    const receipt = await this.router.deliver(input.thread, message)
    return { ok: true, receipt }
  }
}
