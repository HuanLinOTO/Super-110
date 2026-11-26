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

/**
 * What a report marks in the work. `blocked` and `decision` mean the worker
 * has stopped until somebody answers; the other two are news it keeps working
 * past.
 */
export const WORKER_MILESTONES = ['progress', 'pr_opened', 'blocked', 'decision'] as const

export type WorkerMilestone = typeof WORKER_MILESTONES[number]

export function waitsForReply(milestone: WorkerMilestone): milestone is 'blocked' | 'decision' {
  return milestone === 'blocked' || milestone === 'decision'
}

export interface WorkerReportInput {
  /** The worker's own session id, taken from `exec.agent.id`. */
  readonly sessionId: string
  readonly text: string
  readonly milestone: WorkerMilestone
}

export interface WorkerReportSink {
  reportFromWorker(input: WorkerReportInput): WorkerReportOutcome
}

export function reportTool(sink: WorkerReportSink) {
  return defineTool({
    name: 'super110_report',
    description:
      '干活途中给上级报一个里程碑，它会立刻看到（会为此醒一轮）。milestone：pr_opened = 开了 PR（text 里带链接）；blocked = 卡住了，缺东西（权限、密钥、环境）才能继续；decision = 要人拍板（text 里写清选项和你的推荐）；progress = 其他上级该知道的新信息。blocked/decision 表示「我停在这儿等答复」，报完就结束这一轮。不要用它交代最终结果——活干完直接结束，结果自己会交上去；也不要每一步都汇报。',
    parameters: {
      text: { type: 'string', required: true, description: '要说的话，一句话说清。' },
      milestone: {
        type: 'string',
        enum: [...WORKER_MILESTONES],
        description: '可选，默认 progress。',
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
      const milestone = args.milestone ?? 'progress'
      const outcome = sink.reportFromWorker({ sessionId, text, milestone })
      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason, message: '你现在没有在进行中的票，没什么可回报的。' } as unknown as JsonValue
      }
      return { ok: true, ticket_id: outcome.ticketId, kind: outcome.kind } as unknown as JsonValue
    },
  })
}
