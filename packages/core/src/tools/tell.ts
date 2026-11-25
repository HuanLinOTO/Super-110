/**
 * `super110_tell` — steering a worker that is already running.
 *
 * Without it the only ways to influence a dispatched ticket were cancel and
 * retry, which throw away everything the worker has done so far.
 *
 * @module @super110/core/tools/tell
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Dispatcher } from '../dispatch/dispatcher.ts'
import type { ThreadRef } from '../domain/model.ts'

export interface TellToolOptions {
  readonly dispatcher: Pick<Dispatcher, 'tell'>
  readonly resolveAnswer?: (address: string) => ThreadRef | undefined
}

export function tellTool(options: TellToolOptions) {
  return defineTool({
    name: 'super110_tell',
    description:
      '给这张票的下属发一句话，必要时唤醒原 worker。只有当用户消息明确回答了这张票的澄清问题，才传该消息的 reply_to；结果会回到该消息所在的会话，支持逐条回复的平台会回复该消息。澄清答复可等待槽位，普通指示没有槽位时需重试。',
    parameters: {
      ticket_id: { type: 'string', required: true, description: '票据号。' },
      message: { type: 'string', required: true, description: '要对它说的话。' },
      reply_to: { type: 'string', description: '明确回答这张票的澄清问题的用户消息所携带的完整 reply_to；普通指示不填。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const id = args.ticket_id.trim()
      if (id === '') return { ok: false, reason: 'empty-id', message: 'ticket_id 不能为空。' } as unknown as JsonValue
      const message = args.message.trim()
      if (message === '') return { ok: false, reason: 'empty-message', message: 'message 不能为空。' } as unknown as JsonValue
      const answer = args.reply_to === undefined ? undefined : options.resolveAnswer?.(args.reply_to.trim())
      if (args.reply_to !== undefined && answer === undefined) {
        return { ok: false, reason: 'unknown-answer', message: 'reply_to 必须是尚未答复的用户消息的完整地址。' } as unknown as JsonValue
      }
      const outcome = await options.dispatcher.tell(id, message, answer)
      if (outcome.ok) {
        return {
          ok: true,
          ticket_id: id,
          woken: outcome.woken,
          ...(outcome.queued ? { queued: true, note: '答复已排队，有槽位后会送给原下属。把这条用户消息的唯一回复留给下属结果，不要先发确认。' } : {}),
          ...(outcome.woken ? { note: '它上一轮已经交过结果，这次是把它叫回来接着干；干完它会自己回报。' } : {}),
        } as unknown as JsonValue
      }
      const said = (): string => {
        switch (outcome.reason) {
          case 'not-found':
            return '没有票据 ' + id + '。'
          case 'closed':
            return '票据 ' + id + ' 已经结束了，发不过去。'
          case 'no-slot':
            return '现在没有空闲槽位，等一张票结束再发。'
          case 'not-awaiting-answer':
            return '这张票没有在该会话中等待澄清答复。'
          case 'answer-claimed':
            return '这条用户消息的唯一回复已归另一张票，不能再次绑定。'
          case 'unresumable':
            return (
              '票据 ' + id + ' 的下属会话叫不回来了（它那一轮没有留下可续跑的状态）。' +
              '要重做就用 super110_retry 按原任务重跑；要换方向就新派一张票，把上一份报告当作背景写进 context。'
            )
          case 'no-worker':
            return '票据 ' + id + ' 现在没有能接话的下属，用 super110_retry 重跑一次再发。'
          default:
            return '发不出去。'
        }
      }
      return { ok: false, reason: outcome.reason, message: said() } as unknown as JsonValue
    },
  })
}
