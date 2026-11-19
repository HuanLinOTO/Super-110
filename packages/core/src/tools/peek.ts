/**
 * `super110_peek` — what a worker is doing right now.
 *
 * `super110_status` answers a different question: it reports what the ticket
 * says, and a worker that has not reported yet has nothing to say. This one
 * reads the worker's own session log, which is never silent.
 *
 * @module @super110/core/tools/peek
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkerPeekView } from '../service.ts'

export interface PeekToolOptions {
  readonly peek: (ticketId: string) => Promise<WorkerPeekView | undefined>
}

export function peekTool(options: PeekToolOptions) {
  return defineTool({
    name: 'super110_peek',
    description:
      '看某个下属现在在干什么：它最近动过哪些东西、最后一条回报是什么、多久没动静。用户问「它在干什么 / 怎么还没好」，或者你想跟他说进展时用它；拿到之后用一两句话总结给他听，不要把这些行原样贴出去。',
    parameters: {
      ticket_id: { type: 'string', required: true, description: '票据号。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const id = args.ticket_id.trim()
      if (id === '') return { ok: false, reason: 'empty-id', message: 'ticket_id 不能为空。' } as unknown as JsonValue
      const view = await options.peek(id)
      if (view === undefined) {
        return { ok: false, reason: 'not-found', message: '没有票据 ' + id + '。' } as unknown as JsonValue
      }
      return {
        ok: true,
        ticket_id: view.ticketId,
        goal: view.goal,
        stage: view.stage,
        running: view.running,
        quiet_ms: view.quietMs,
        latest_report: view.latestReport ?? null,
        recent: view.recent,
        ...(view.recent.length === 0 ? { note: '会话日志读不到（或它还没写任何东西），只能看票据上最后一条回报。' } : {}),
      } as unknown as JsonValue
    },
  })
}
