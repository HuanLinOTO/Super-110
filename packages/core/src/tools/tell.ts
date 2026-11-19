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

export interface TellToolOptions {
  readonly dispatcher: Pick<Dispatcher, 'tell'>
}

export function tellTool(options: TellToolOptions) {
  return defineTool({
    name: 'super110_tell',
    description:
      '给正在干活的下属发一句话：追加要求、纠偏、催进度、回答它的问题都行。它在下一个步骤边界收到，不会打断它当前那一步。它已经跑完就发不到，那种情况用 super110_retry 重来一次。',
    parameters: {
      ticket_id: { type: 'string', required: true, description: '票据号。' },
      message: { type: 'string', required: true, description: '要对它说的话。' },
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
      const outcome = await options.dispatcher.tell(id, message)
      if (outcome.ok) return { ok: true, ticket_id: id, delivered: true } as unknown as JsonValue
      const said =
        outcome.reason === 'not-found'
          ? '没有票据 ' + id + '。'
          : outcome.reason === 'closed'
            ? '票据 ' + id + ' 已经结束了，发不过去。'
            : '票据 ' + id + ' 现在没有在跑的下属，用 super110_retry 重跑一次再发。'
      return { ok: false, reason: outcome.reason, message: said } as unknown as JsonValue
    },
  })
}
