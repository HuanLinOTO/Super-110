/**
 * The watchdog: the control loop that assumes nothing is healthy.
 *
 * Everything above this file trusts that a worker will eventually report and a
 * turn will eventually end. A chat bot cannot afford that trust: a wedged worker,
 * a provider that stops answering, or a ticket whose worker died with the process
 * all look identical from the outside — silence. This loop turns silence into a
 * decision, and it runs on its own clock rather than inside any agent's turn, so
 * nothing it repairs can be blocked by the thing it is repairing.
 *
 * @module @super110/core/watchdog/watchdog
 */

import type { Ticket } from '../domain/model.ts'
import type { TicketBoard } from '../dispatch/tickets.ts'
import type { WorkerSpawner } from '../dispatch/spawner.ts'

export interface WatchdogPolicy {
  /** A running ticket with no heartbeat for this long is stalled. */
  readonly heartbeatTimeoutMs: number
  /** Wall clock allowed for one worker turn. */
  readonly workerTurnTimeoutMs: number
  /** A Super turn running longer than this is cancelled. */
  readonly superTurnTimeoutMs: number
}

/** What the sweep decided to do. Returned rather than performed, so it is testable. */
export type WatchdogAction =
  | { readonly kind: 'interrupt-worker'; readonly ticketId: string; readonly reason: string }
  | { readonly kind: 'fail-ticket'; readonly ticketId: string; readonly reason: string }
  | { readonly kind: 'demote'; readonly ticketId: string; readonly to: 'review' | 'dropped'; readonly reason: string }
  | { readonly kind: 'cancel-super'; readonly reason: string }

export interface WatchdogDeps {
  readonly board: TicketBoard
  readonly spawner: Pick<WorkerSpawner, 'interrupt'>
  /** Whether the resident session is currently running a turn. */
  readonly superRunning: () => boolean
  /** When the resident session's current turn started, epoch ms. */
  readonly superTurnStartedAt: () => number | undefined
  readonly cancelSuper: (reason: string) => void
  readonly now?: () => number
}

export class Watchdog {
  constructor(
    private readonly deps: WatchdogDeps,
    private readonly policy: WatchdogPolicy,
  ) {}

  private get now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /**
   * One pass over every open ticket and the resident session.
   *
   * @returns the actions taken this pass; empty means everything looked alive.
   */
  sweep(): WatchdogAction[] {
    const now = this.now
    const actions: WatchdogAction[] = []

    for (const ticket of this.deps.board.list({ status: 'open' })) {
      const action = this.inspectTicket(ticket, now)
      if (action === undefined) continue
      this.apply(ticket, action, now)
      actions.push(action)
    }

    const startedAt = this.deps.superTurnStartedAt()
    if (
      this.deps.superRunning() &&
      startedAt !== undefined &&
      now - startedAt > this.policy.superTurnTimeoutMs
    ) {
      const reason = `super turn exceeded ${this.policy.superTurnTimeoutMs}ms`
      this.deps.cancelSuper(reason)
      actions.push({ kind: 'cancel-super', reason })
    }

    return actions
  }

  private inspectTicket(ticket: Ticket, now: number): WatchdogAction | undefined {
    const running = ticket.assignment?.status === 'running'

    // 1. A running worker that stopped reporting. Its session is interrupted
    //    first — the ticket is not failed, because a wedged turn is often
    //    recoverable and the worker may still hold useful context.
    if (running && now - ticket.heartbeatAt > this.policy.heartbeatTimeoutMs) {
      return {
        kind: 'interrupt-worker',
        ticketId: ticket.id,
        reason: `no heartbeat for ${now - ticket.heartbeatAt}ms`,
      }
    }

    // 2. A worker turn that ran past its wall clock. Same reasoning as above.
    if (running && ticket.assignment?.startedAt !== undefined) {
      const elapsed = now - ticket.assignment.startedAt
      if (elapsed > this.policy.workerTurnTimeoutMs) {
        return {
          kind: 'fail-ticket',
          ticketId: ticket.id,
          reason: `worker turn ran ${elapsed}ms, over the ${this.policy.workerTurnTimeoutMs}ms limit`,
        }
      }
    }

    // 3. A ticket that ran out of the budget it was given. Reaching a limit is
    //    not a failure of the worker; it demotes to a person, who decides.
    const overTime = ticket.budget.wallMs > 0 && now - ticket.createdAt > ticket.budget.wallMs
    const overDeadline = ticket.deadline !== undefined && now > ticket.deadline
    const overTurns = ticket.reports.length >= ticket.budget.maxTurns
    if (overTime || overDeadline || overTurns) {
      const latest = ticket.reports.at(-1)
      const produced = latest !== undefined && (latest.kind === 'ready' || latest.kind === 'progress')
      const reason = overTurns ? 'turn budget exhausted' : overDeadline ? 'deadline passed' : 'time budget exhausted'
      return { kind: 'demote', ticketId: ticket.id, to: produced ? 'review' : 'dropped', reason }
    }

    return undefined
  }

  private apply(ticket: Ticket, action: WatchdogAction, now: number): void {
    const { board, spawner } = this.deps
    switch (action.kind) {
      case 'interrupt-worker':
        if (ticket.workerSessionId !== undefined) spawner.interrupt(ticket.workerSessionId)
        board.report(ticket.id, { kind: 'progress', text: `watchdog: ${action.reason}`, at: now }, now)
        return
      case 'fail-ticket':
        if (ticket.workerSessionId !== undefined) spawner.interrupt(ticket.workerSessionId)
        board.report(ticket.id, { kind: 'failed', text: `watchdog: ${action.reason}`, at: now }, now)
        board.update(
          ticket.id,
          (current) => ({ ...current, assignment: { status: 'ended', endedAt: now, slot: false } }),
          undefined,
          now,
        )
        return
      case 'demote':
        board.report(
          ticket.id,
          {
            kind: action.to === 'review' ? 'ready' : 'dropped',
            text: `watchdog: ${action.reason}`,
            at: now,
          },
          now,
        )
        return
      case 'cancel-super':
        // The cancel itself already happened in sweep(); nothing per-ticket to do.
        return
    }
  }
}
