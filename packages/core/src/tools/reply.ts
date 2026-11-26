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
import { replyAddress, type ThreadRef } from '../domain/model.ts'
import { attachmentOf } from '../outbound/reply.ts'
import type { ReplyInput, ReplyKind, ReplyResult } from '../outbound/reply.ts'

export interface ReplyToolOptions {
  readonly orchestrator: {
    send(input: ReplyInput, tickets?: string | readonly string[]): Promise<ReplyResult | { readonly ok: false; readonly reason: string; readonly message: string }>
  }
  /**
   * The conversation the current turn was woken for — where a reply goes when
   * none is named.
   *
   * Not "the conversation that happens to be waiting": a turn can be woken by a
   * worker reporting back about one group while another group is the one
   * standing in the queue, and that is exactly how an answer ends up in the
   * wrong chat. Undefined when the turn belongs to no single conversation (a
   * panel poke, several tickets at once).
   */
  readonly currentThread: () => ThreadRef | undefined
  /** Resolve an explicit `to` hint against the addressable conversations. */
  readonly resolveThread: (hint: string) => ThreadRef | undefined
  /**
   * Every conversation this deployment may address, seen and configured.
   *
   * Listed in the refusal message so a wrong `to` answers itself: this is the
   * same set `resolveThread` searches, so the model cannot be told a name is
   * unavailable and then offered it in the next sentence.
   */
  readonly addressable: () => readonly ThreadRef[]
  /**
   * Threads whose message has not been answered yet, oldest first.
   *
   * Used only to explain an ambiguous no-`to` reply: "which of the people
   * waiting is this sentence for" is a different question from "where may I
   * speak at all", and conflating the two is what made a refusal unreadable.
   */
  readonly awaiting: () => readonly ThreadRef[]
  /** Called after a reply went out, so the conclusion can close the thread. */
  readonly onReplied?: (thread: ThreadRef, kind: ReplyKind) => void
}

export function replyTool(options: ReplyToolOptions) {
  return defineTool({
    name: 'super110_reply',
    description:
      '把话发给用户。这是唯一的发送出口：你自己输出的正文不会发给任何人。用它发阶段性跟进（kind=progress，让用户知道还在动）和每轮结束前的结论（kind=conclusion）。要发图片或文件就把本机绝对路径放进 attachments；信道另有文件呈现工具时，先用本工具发出答复，再呈现文件。说多长看当前信道的说明。',
    parameters: {
      text: { type: 'string', description: '要说的话。' },
      kind: {
        type: 'string',
        enum: ['progress', 'conclusion'],
        description: 'progress=阶段性跟进（即时发出）；conclusion=这一轮的结论（即时发出，每轮一条）。',
      },
      ticket_id: {
        type: 'string',
        description: '结论或澄清问题出自哪张票。发送 Worker 结果或澄清问题时，请明确指定票据号。',
      },
      ticket_ids: {
        type: 'array',
        items: { type: 'string' },
        description: '同一条用户答复澄清了多张票时，等这些票都有结果后，用一条结论合并交付；这里填写全部票号，不要同时使用 ticket_id。',
      },
      verification_verdict: {
        type: 'string',
        enum: ['verified', 'unverified'],
        description: '交付 Worker 结果时必填。核对了要告诉用户的实质性结论才填 verified；证据不足、核对失败、或有一部分没核实，填 unverified 并说明。',
      },
      verification_notes: {
        type: 'string',
        description: '和 verdict 一起填。用用户的语言说明实际查验了什么、哪些结论仍无法确认；不能只复述 Worker 的自报。',
      },
      verified_evidence: {
        type: 'array',
        items: { type: 'string' },
        description: '你实际查验过的 Worker 证据。文本填 super110_status 显示的准确文件名（用 ticket_ids 合并交付时写成 票号:文件名），上传文件填 ID。远程 Worker 要标 verified 必须引用至少一项。',
      },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: '要一并发出的图片或文件的本机绝对路径，按顺序。',
      },
      to: {
        type: 'string',
        description:
          '可选。要发到哪个会话：完整的 platform:instance:channel:channel_id（就是 reply_to 那个字符串）。'
          + '省略它只表示回给这一轮叫你的那个会话，而且没有别的会话在等；要主动发给别处，必须点名。',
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
        const known = options.addressable()
        return {
          ok: false,
          reason: 'unknown-target',
          message:
            'to="' + args.to + '" 不是我认识的一个会话。能发的会话：' +
            (known.length === 0
              ? '（一个都没有：名单是空的，也没见过任何会话）'
              : known.map(replyAddress).join('、')) +
            '。省略 to 只会发回唯一在等你回话的那个会话。',
        }
      }
      // No `to` means "the conversation this turn is about", which the wake
      // names. It does *not* mean "whoever is waiting": with one group in the
      // queue and a worker reporting from another, those are two different
      // rooms, and a reply in the wrong one is unrecoverable — the bot has
      // already spoken there.
      const turn = options.currentThread()
      const thread = explicit ?? turn
      if (!thread) {
        const known = options.addressable()
        return {
          ok: false,
          reason: 'no-thread',
          message: known.length === 0
            ? '没有可发送的会话：名单是空的，也没见过任何会话。'
            : '这一轮不是某个会话叫起来的（比如从面板戳它），省略 to 无处可回，要发给谁就在 to 里点名：' +
              known.map(replyAddress).join('、'),
        }
      }
      // The turn's own conversation is the default, but only while it is the
      // only one owed an answer. Anything else waiting has to be named: the
      // default is a fact about this turn, not permission to pick a room.
      if (args.to === undefined) {
        const others = waiting.filter((entry) => replyAddress(entry) !== replyAddress(thread))
        if (others.length > 0) {
          const candidates = [thread, ...others]
          return {
            ok: false,
            reason: 'ambiguous-target',
            message:
              '这一轮是 ' + replyAddress(thread) + ' 叫的，但还有其他消息在等你回话：' +
              others.map(replyAddress).join('、') +
              '。要发到哪儿必须用 to 点名（就是那条用户消息里的 reply_to）。',
            candidates: candidates.map((entry) => ({
              reply_to: replyAddress(entry),
              ...(entry.channelName === undefined ? {} : { channel_name: entry.channelName }),
            })),
          }
        }
      }
      const kind = (args.kind ?? 'conclusion') as ReplyKind
      if (args.ticket_ids !== undefined && (args.ticket_id !== undefined || kind !== 'conclusion')) {
        return { ok: false, reason: 'invalid-ticket-selection', message: 'ticket_ids 只用于合并结论，不可与 ticket_id 同用。' }
      }
      const verdict = args.verification_verdict
      const result = await options.orchestrator.send({
        thread,
        kind,
        ...(args.text === undefined ? {} : { text: args.text }),
        ...(args.attachments === undefined ? {} : { attachments: args.attachments.map(attachmentOf) }),
        ...(verdict !== 'verified' && verdict !== 'unverified' ? {} : {
          verification: {
            verdict,
            notes: args.verification_notes?.trim() ?? '',
            ...(args.verified_evidence === undefined ? {} : { evidence: args.verified_evidence }),
          },
        }),
      }, args.ticket_ids?.map((id) => id.trim()) ?? args.ticket_id?.trim())
      if (!result.ok) return { ok: false, reason: result.reason, message: result.message }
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
