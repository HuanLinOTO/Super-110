/**
 * Live previews of a conclusion while the model is still writing it.
 *
 * The answer a person waits for is the `text` argument of `super110_reply`,
 * and the model streams that argument as raw JSON long before the tool runs.
 * This follows the resident session's assistant stream, decodes the text so
 * far, and hands it to the source of the conversation the reply will land in.
 * The tool call itself stays the only delivery: a preview is never an answer.
 *
 * @module @super110/core/outbound/reply-draft
 */

import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { ThreadRef } from '../domain/model.ts'
import { partialStringFields } from './partial-json.ts'

/** The tool whose `text` argument is previewed. */
export const REPLY_TOOL = 'super110_reply'

export interface ReplyDraftOptions {
  /**
   * Where a conclusion with this `to` argument would be delivered, or
   * undefined while that cannot be known. `to` is undefined when the
   * arguments have not named a target.
   */
  readonly target: (to: string | undefined) => ThreadRef | undefined
  /** Show the conclusion text so far in its conversation. */
  readonly draft: (thread: ThreadRef, text: string) => void
}

interface PendingCall {
  name?: string
  args: string
  shown?: string
}

/** Follows one agent's assistant stream and previews each reply it writes. */
export class ReplyDrafts {
  private attempt: string | undefined
  private readonly calls = new Map<number, PendingCall>()

  constructor(private readonly options: ReplyDraftOptions) {}

  /** Feed one frame of the agent's assistant stream. */
  observe(frame: AssistantStreamFrame): void {
    if (frame.type !== 'chunk') {
      // A new attempt starts from nothing, and an ended one has nothing left to show.
      this.calls.clear()
      this.attempt = frame.type === 'start' ? frame.attemptId : undefined
      return
    }
    if (frame.attemptId !== this.attempt) {
      this.calls.clear()
      this.attempt = frame.attemptId
    }
    const { chunk } = frame
    if (chunk.type !== 'tool-call-delta') return
    let call = this.calls.get(chunk.index)
    if (call === undefined) {
      call = { args: '' }
      this.calls.set(chunk.index, call)
    }
    if (chunk.name !== undefined) call.name = chunk.name
    call.args += chunk.argumentsDelta
    if (call.name === REPLY_TOOL) this.preview(call)
  }

  private preview(call: PendingCall): void {
    const fields = partialStringFields(call.args)
    // A progress line is not the answer; an unfinished kind may still become one.
    const kind = fields.get('kind')
    if (kind !== undefined && !(kind.complete && kind.value === 'conclusion')) return
    const to = fields.get('to')
    if (to !== undefined && !to.complete) return
    const text = fields.get('text')?.value
    if (text === undefined || text.trim() === '' || text === call.shown) return
    const thread = this.options.target(to?.value)
    if (thread === undefined) return
    call.shown = text
    this.options.draft(thread, text)
  }
}
