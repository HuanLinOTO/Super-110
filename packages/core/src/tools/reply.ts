/**
 * `super110_reply` — the only way Super speaks.
 *
 * Assistant text is never delivered on its own. The old bot learned why the
 * hard way: output nobody controls, in whatever shape the model felt like, at
 * whatever length, arrives as either a wall of text or a fragment. One tool
 * with a validated shape makes the outbound surface a property of this codebase
 * instead of a property of the prompt.
 *
 * @module @super110/core/tools/reply
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ThreadRef } from '../domain/model.ts'
import { attachmentOf } from '../outbound/reply.ts'
import type { ReplyKind, ReplyOrchestrator } from '../outbound/reply.ts'

export interface ReplyToolOptions {
  readonly orchestrator: ReplyOrchestrator
  /** The thread the last wake came from — where a reply goes when none is named. */
  readonly currentThread: () => ThreadRef | undefined
  /** Resolve an explicit `to` hint to a thread this session has seen. */
  readonly resolveThread: (hint: string) => ThreadRef | undefined
  /**
   * Threads whose message has not been answered yet, oldest first.
   *
   * Reported in the refusal message so the model can pick one `reply_to` value
   * instead of guessing which conversation a sentence belongs to.
   */
  readonly awaiting: () => readonly ThreadRef[]
  /** Called after a reply went out, so the conclusion can close the thread. */
  readonly onReplied?: (thread: ThreadRef, kind: ReplyKind) => void
}

export function replyTool(options: ReplyToolOptions) {
  return defineTool({
    name: 'super110_reply',
    description:
      '把话发给用户。这是唯一的发送出口：你自己输出的正文不会发给任何人。用它发阶段性跟进（kind=progress，短句，让用户知道还在动）和每轮结束前的一句话结论（kind=conclusion）。长内容先用 md2img 渲染成图片，再把图片路径放进 attachments。',
    parameters: {
      text: { type: 'string', description: '要说的话。一句话，结论不超过30字，不能换行。' },
      kind: {
        type: 'string',
        enum: ['progress', 'conclusion'],
        description: 'progress=阶段性跟进（即时发出）；conclusion=这一轮的结论（即时发出，每轮一条）。',
      },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: '要一并发出的图片或文件的本机绝对路径，按顺序。',
      },
      to: {
        type: 'string',
        description: '可选。要发到哪个会话：channel_id 或 channel:channel_id。省略则发回最近说话的地方。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const waiting = options.awaiting()
      const explicit = args.to === undefined ? undefined : options.resolveThread(args.to)
      if (args.to !== undefined && explicit === undefined) {
        return {
          ok: false,
          reason: 'unknown-target',
          message:
            'to="' + args.to + '" 不是一个我能发的会话。可用的：' +
            (waiting.length === 0
              ? '（当前没有会话在等你回话）'
              : waiting.map((entry) => entry.channel + ':' + entry.channelId).join('、')),
        }
      }
      // No `to` is only safe when exactly one conversation is waiting. With two
      // groups in flight, "the most recent thread" is a coin flip, and a reply
      // in the wrong group is unrecoverable — the bot has already spoken there.
      const thread = explicit ?? (args.to === undefined ? options.currentThread() : undefined)
      if (!thread) {
        if (waiting.length > 1) {
          return {
            ok: false,
            reason: 'ambiguous-target',
            message:
              '现在有 ' + String(waiting.length) + ' 个会话在等你回话，必须用 to 指定其中一个（就是那条用户消息里的 reply_to）：' +
              waiting.map((entry) => entry.channel + ':' + entry.channelId).join('、'),
            candidates: waiting.map((entry) => ({
              reply_to: entry.channel + ':' + entry.channelId,
              ...(entry.channelName === undefined ? {} : { channel_name: entry.channelName }),
            })),
          }
        }
        return { ok: false, reason: 'no-thread', message: '没有可发送的会话：请用 to 指定 channel:channel_id。' }
      }
      const kind = (args.kind ?? 'conclusion') as ReplyKind
      const result = await options.orchestrator.send({
        thread,
        kind,
        ...(args.text === undefined ? {} : { text: args.text }),
        ...(args.attachments === undefined ? {} : { attachments: args.attachments.map(attachmentOf) }),
      })
      if (!result.ok) return { ok: false, reason: result.rejection.kind, message: result.message }
      // A conclusion closes the conversation's debt; a progress line does not —
      // a person who got "还在查" has not been answered yet.
      options.onReplied?.(thread, kind)
      return {
        ok: true,
        kind,
        channel: thread.channel,
        channel_id: thread.channelId,
        ...(result.receipt.messageId === undefined ? {} : { message_id: result.receipt.messageId }),
      }
    },
  })
}
