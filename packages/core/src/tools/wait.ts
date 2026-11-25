/**
 * `super110_wait` — block on a ticket instead of ending the turn.
 *
 * The plan preferred reusing `job_output(wait)` from `dsh-tool-jobs`, on the
 * assumption that a deployment always has it. A minimal profile does not: the
 * resident session may have no jobs tool at all, and then "wait for the worker"
 * becomes "ask again later", which is exactly the behaviour that makes a bot
 * feel like it forgot what you asked.
 *
 * So the wait is owned here, and it is a *bounded* wait: a turn that blocks
 * forever is indistinguishable from one that hung, and the watchdog would end up
 * cancelling it anyway.
 *
 * @module @super110/core/tools/wait
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Ticket } from '../domain/model.ts'
import type { TicketBoard } from '../dispatch/tickets.ts'

export interface WaitToolOptions {
  readonly board: TicketBoard
  readonly stageOf: (ticketId: string) => string | undefined
}

/** Reports that mean "a person or a caller should look at this now". */
const SETTLED_KINDS = new Set(['ready', 'blocked', 'failed', 'dropped'])

/** How often the ticket is re-read while waiting. */
const POLL_MS = 500

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 600_000

/** Whether a ticket has reached something worth waking up for. */
export function isSettled(ticket: Ticket): boolean {
  if (ticket.status === 'ended') return true
  const latest = ticket.reports.at(-1)
  if (ticket.clarificationDelivery !== undefined) return ticket.assignment?.status === 'ended' && latest?.kind === 'failed'
  return latest !== undefined && SETTLED_KINDS.has(latest.kind)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

export function waitTool(options: WaitToolOptions) {
  return defineTool({
    name: 'super110_wait',
    description:
      '等一张票据出结果，最多等到 timeout_ms。想在下属干完的第一时间回话（而不是先结束这一轮、等下一条消息）时用它。返回时给出最新报告；超时也会返回，不会无限挂着。',
    parameters: {
      ticket_id: {
        type: 'string',
        description: '可选。要等的票据号；省略时等任意一张有结果的票据。',
      },
      timeout_ms: {
        type: 'number',
        description: '可选。最多等多久，默认 30000，上限 600000。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const started = Date.now()
      const requested = typeof args.timeout_ms === 'number' ? args.timeout_ms : DEFAULT_TIMEOUT_MS
      const limit = Math.min(Math.max(requested, 1_000), MAX_TIMEOUT_MS)
      const id = args.ticket_id?.trim()

      const finish = (ticket: Ticket | undefined, outcome: 'settled' | 'timeout' | 'cancelled' | 'not-found') => {
        const latest = ticket?.reports.at(-1)
        return {
          ok: outcome === 'settled',
          outcome,
          waited_ms: Date.now() - started,
          ticket_id: ticket?.id ?? id ?? null,
          status: ticket?.status ?? null,
          stage: ticket === undefined ? null : (options.stageOf(ticket.id) ?? null),
          latest_report: latest === undefined ? null : { kind: latest.kind, text: latest.text },
        } as unknown as JsonValue
      }

      // A named ticket that is already settled answers immediately — the common
      // case after a fast worker.
      for (;;) {
        const ticket = id === undefined || id === '' ? anySettled(options.board) : options.board.get(id)
        if (id !== undefined && id !== '' && ticket === undefined) return finish(undefined, 'not-found')
        if (ticket !== undefined && isSettled(ticket)) return finish(ticket, 'settled')
        if (exec.signal?.aborted === true) return finish(ticket, 'cancelled')
        if (Date.now() - started >= limit) return finish(ticket, 'timeout')
        await sleep(POLL_MS, exec.signal)
      }
    },
  })
}

/** The first settled open ticket, for the "wait for anything" form. */
function anySettled(board: TicketBoard): Ticket | undefined {
  const open = board.list({ status: 'open' })
  for (const ticket of open) {
    if (isSettled(ticket)) return ticket
  }
  return undefined
}
