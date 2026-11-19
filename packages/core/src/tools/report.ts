/**
 * `super110_report` — the worker's own mouth.
 *
 * A worker used to have exactly one moment to speak: the end of its run. A
 * question it needed answered mid-work could only travel as prose inside the
 * final report, which arrived after the work had already gone the wrong way.
 *
 * @module @super110/core/tools/report
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** What one report did. */
export type WorkerReportOutcome =
  | { readonly ok: true; readonly ticketId: string; readonly kind: 'progress' | 'blocked' }
  | { readonly ok: false; readonly reason: 'no-ticket' }

export interface WorkerReportInput {
  /** The worker's own session id, taken from `exec.agent.id`. */
  readonly sessionId: string
  readonly text: string
  /** Whether the worker has stopped and needs an answer to continue. */
  readonly needReply: boolean
}

export interface WorkerReportSink {
  reportFromWorker(input: WorkerReportInput): WorkerReportOutcome
}

export function reportTool(sink: WorkerReportSink) {
  return defineTool({
    name: 'super110_report',
    description:
      '跟上级说一句话，它会立刻看到（会为此醒一轮）。干活途中要补充信息、发现方向不对、要人拍板时用它：need_reply=true 表示「我停在这儿等答复」。不要用它交代结果——活干完直接结束，结果自己会交上去；也不要每一步都汇报，只在你确实带来新信息时用。',
    parameters: {
      text: { type: 'string', required: true, description: '要说的话，一句话说清。' },
      need_reply: {
        type: 'boolean',
        description: '可选。默认 false；没有答复就没法继续做时才写 true。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const sessionId = exec.agent === undefined ? '' : String(exec.agent.id)
      if (sessionId === '') {
        return { ok: false, reason: 'no-session', message: '这个工具只在某张票的下属会话里可用。' } as unknown as JsonValue
      }
      const text = args.text.trim()
      if (text === '') return { ok: false, reason: 'empty-text', message: 'text 不能为空。' } as unknown as JsonValue
      const outcome = sink.reportFromWorker({ sessionId, text, needReply: args.need_reply === true })
      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason, message: '你现在没有在进行中的票，没什么可回报的。' } as unknown as JsonValue
      }
      return { ok: true, ticket_id: outcome.ticketId, kind: outcome.kind } as unknown as JsonValue
    },
  })
}
