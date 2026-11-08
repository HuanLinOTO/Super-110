/**
 * The one place a reply becomes a message.
 *
 * Super has exactly one outbound tool, so the shape of what leaves this system
 * is decided here rather than by whatever the model happens to write:
 *
 * - a **progress** line is short and goes out immediately — a person reading a
 *   chat needs to know the work is moving, and waiting is the thing that makes
 *   a bot feel broken;
 * - a **conclusion** is one line, also immediate. The merged-forward "process
 *   card" the old bot sent is gone: it cost a message per step and read as
 *   machine narration. Long content goes out as one rendered picture instead.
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

export interface ReplyPolicy {
  /** Hard ceiling on either kind of reply. */
  readonly replyMaxChars: number
  /** Body text beyond this must be rendered to a picture first. */
  readonly longDocMinChars: number
  /**
   * Where this deployment may send, as `channel:channelId`.
   *
   * A listening list says what the bot hears; this says what it may address.
   * They are usually the same list, but not always — a bot under test listens
   * in one place and must not be able to speak in another even if the model
   * asks. Undefined or empty means "anywhere it already listens".
   */
  readonly allowedTargets?: readonly string[]
}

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

/** Why a reply was refused before it could reach anyone. */
export type ReplyRejection =
  | { readonly kind: 'empty' }
  | { readonly kind: 'too-long'; readonly chars: number; readonly limit: number }
  | { readonly kind: 'needs-picture'; readonly chars: number; readonly threshold: number }
  | { readonly kind: 'target-denied'; readonly target: string; readonly allowed: readonly string[] }

export type ReplyResult =
  | { readonly ok: true; readonly receipt: DeliverReceipt }
  | { readonly ok: false; readonly rejection: ReplyRejection; readonly message: string }

export class ReplyOrchestrator {
  constructor(
    private readonly router: SourceRouter,
    private readonly policy: ReplyPolicy,
  ) {}

  /**
   * Judge one reply without sending it. Exposed so a tool result can explain a
   * refusal to the model instead of the model guessing why nothing appeared.
   *
   * @param input - the reply as the model asked for it.
   * @returns a rejection, or `undefined` when it may go out.
   */
  inspect(input: ReplyInput): ReplyRejection | undefined {
    const text = (input.text ?? '').trim()
    const hasAttachments = (input.attachments?.length ?? 0) > 0
    if (text === '' && !hasAttachments) return { kind: 'empty' }

    // Checked first among the placement rules: a reply that may not go to this
    // thread at all is refused before it is judged for length, so the model is
    // told the real reason instead of being asked to shorten a message that was
    // never going to be sent.
    const allowed = this.policy.allowedTargets
    if (allowed !== undefined && allowed.length > 0) {
      const target = `${input.thread.channel}:${input.thread.channelId}`
      // A bare id is accepted as "this conversation, whatever its kind": an
      // operator naming a test group should not have to remember the prefix.
      if (!allowed.includes(target) && !allowed.includes(input.thread.channelId)) {
        return { kind: 'target-denied', target, allowed }
      }
    }

    if (text !== '') {
      const chars = [...text].length
      // A body this long is not a sentence anyone reads in a chat window; it is
      // the retired wall-of-text that the process card used to absorb, and the
      // only replacement is one rendered picture.
      if (!hasAttachments && chars > this.policy.longDocMinChars) {
        return { kind: 'needs-picture', chars, threshold: this.policy.longDocMinChars }
      }
      // Anything over the ceiling is either shortened or turned into a picture.
      if (chars > this.policy.replyMaxChars) {
        return { kind: 'too-long', chars, limit: this.policy.replyMaxChars }
      }
      // A conclusion that wraps reads as a report, and the point of the ceiling
      // is that it does not wrap.
      if (text.includes('\n')) {
        return { kind: 'too-long', chars, limit: this.policy.replyMaxChars }
      }
    }

    return undefined
  }

  /** Human-readable account of a rejection, phrased so the model can act on it. */
  explain(rejection: ReplyRejection): string {
    switch (rejection.kind) {
      case 'empty':
        return '空回复：text 为空时必须至少带一个 attachments。'
      case 'too-long':
        return `太长了：${rejection.chars} 字，单条上限 ${rejection.limit} 字且不能换行。缩成一句话，或改用 md2img 出图。`
      case 'needs-picture':
        return `正文 ${rejection.chars} 字超过 ${rejection.threshold} 字的阈值：先用 md2img 渲染成图片，再把图片路径放进 attachments 发出来。`
      case 'target-denied':
        return `这个部署不允许往 ${rejection.target} 发消息（允许：${rejection.allowed.join(', ')}）。换一个 to，或者只在这里说。`
    }
  }

  /**
   * Send one reply.
   *
   * @param input - the reply.
   * @returns the receipt, or a rejection the caller reports back to the model.
   */
  async send(input: ReplyInput): Promise<ReplyResult> {
    const rejection = this.inspect(input)
    if (rejection) return { ok: false, rejection, message: this.explain(rejection) }

    const text = (input.text ?? '').trim()
    const message = {
      ...(text === '' ? {} : { text }),
      ...(input.attachments === undefined || input.attachments.length === 0
        ? {}
        : { attachments: [...input.attachments] }),
    }
    const receipt = await this.router.deliver(input.thread, message)
    return { ok: true, receipt }
  }
}
