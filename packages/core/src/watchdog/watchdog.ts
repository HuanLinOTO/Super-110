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

export function ticketBudgetExhaustion(ticket: Ticket, now: number): string | undefined {
  const since = ticket.assignment?.startedAt ?? ticket.createdAt
  if (ticket.reports.filter((report) => report.at >= since).length >= ticket.budget.maxTurns) return 'turn budget exhausted'
  if (ticket.deadline !== undefined && now > ticket.deadline) return 'deadline passed'
  if (ticket.budget.wallMs > 0 && now - ticket.createdAt > ticket.budget.wallMs) return 'time budget exhausted'
}

export interface WatchdogPolicy {
  /** A running ticket with no heartbeat for this long is stalled. */
  readonly heartbeatTimeoutMs: number
  /** Wall clock allowed for one worker turn. */
  readonly workerTurnTimeoutMs: number
  /** A Super turn running longer than this is cancelled. */
  readonly superTurnTimeoutMs: number
  /**
   * A running worker whose session has not advanced for this long looks stuck.
   *
   * Long on purpose. A worker inside one command produces no events either, and
   * calling that stuck is how a three-minute research task got aborted at sixty
   * seconds twice.
   */
  readonly workerStallTimeoutMs: number
}

/** What the sweep decided to do. Returned rather than performed, so it is testable. */
export type WatchdogAction =
  /**
   * Something worth seeing in the log, with nothing done about it. Silence from
   * a worker is not evidence of a wedge — a worker that is busy does not talk.
   */
  | { readonly kind: 'note'; readonly ticketId: string; readonly reason: string }
  | { readonly kind: 'interrupt-worker'; readonly ticketId: string; readonly reason: string }
  | { readonly kind: 'fail-ticket'; readonly ticketId: string; readonly reason: string }
  | { readonly kind: 'demote'; readonly ticketId: string; readonly to: 'review' | 'dropped'; readonly reason: string }
  | { readonly kind: 'cancel-super'; readonly reason: string }
  /**
   * Settled work is waiting to be told to somebody: a worker finished and nobody
   * has delivered what it produced.
   */
  | { readonly kind: 'wake-super'; readonly ticketIds: readonly string[] }
  /** A running worker's own session stopped advancing. Nothing is touched. */
  | { readonly kind: 'stalled'; readonly ticketId: string; readonly reason: string }
  /** The session moved again, so the earlier warning is stale. */
  | { readonly kind: 'resumed'; readonly ticketId: string }

export interface WatchdogDeps {
  readonly board: TicketBoard
  readonly spawner: Pick<WorkerSpawner, 'interrupt'>
  readonly onWorkerTimeout?: (ticket: Ticket, reason: string) => void
  readonly includeFailures?: boolean
  /** Whether the resident session is currently running a turn. */
  readonly superRunning: () => boolean
  /** When the resident session's current turn started, epoch ms. */
  readonly superTurnStartedAt: () => number | undefined
  readonly cancelSuper: (reason: string) => void
  /**
   * Ask the resident session to look at results nobody has delivered.
   *
   * A finished worker is not an event the resident session can see: the ticket
   * holds the outcome, and Super is the only one who can turn it into words. Left
   * to a poll, the result sits on the board until the next person happens to
   * speak — which on a quiet day is never.
   */
  readonly wakeSuper: (tickets: readonly Ticket[]) => void
  /**
   * How far a worker's own session has got, or undefined when nothing can say.
   *
   * This is what turns "it has not reported" into a fact about the work. A
   * worker in the middle of a command is silent by design — but its session log
   * is not, and that log is the only progress channel a subagent has.
   */
  readonly progressOf: (sessionId: string) => Promise<number | undefined>
  readonly now?: () => number
}

export class Watchdog {
  constructor(
    private readonly deps: WatchdogDeps,
    private readonly policy: WatchdogPolicy,
  ) {}

  /** Results already handed to the resident session, so one outcome wakes it once. */
  private nudged = ''
  /** Last seen session cursor per ticket, so "still moving" is a comparison. */
  private readonly progress = new Map<string, { seq: number; since: number }>()
  /** Tickets already reported as stuck, so the warning is said once. */
  private readonly stalled = new Set<string>()

  private get now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /**
   * One pass over every open ticket and the resident session.
   *
   * @returns the actions taken this pass; empty means everything looked alive.
   */
  async sweep(): Promise<WatchdogAction[]> {
    const now = this.now
    const actions: WatchdogAction[] = []

    for (const ticket of this.deps.board.list({ status: 'open' })) {
      const action = this.inspectTicket(ticket, now)
      if (action !== undefined) {
        this.apply(ticket, action, now)
        actions.push(action)
      }
      const progress = await this.inspectProgress(ticket, now)
      if (progress !== undefined) actions.push(progress)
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

    const nudged = this.nudge(actions)
    if (nudged !== undefined) this.deps.wakeSuper(nudged)

    return actions
  }

  /**
   * Wake the resident session about finished work nobody has delivered.
   *
   * Every other action in this sweep is about something going wrong. This one is
   * about something having gone right: the worker is done, the result is on the
   * board, and no person has seen it. Handling it here rather than in the settle
   * callback keeps two properties — a busy Super is never interrupted mid-turn
   * (the next sweep finds it idle), and three workers finishing together produce
   * one wake-up instead of three.
   *
   * @param actions - the sweep's findings, appended to.
   * @returns the tickets to announce, or undefined when there is nothing new.
   */
  private nudge(actions: WatchdogAction[]): readonly Ticket[] | undefined {
    const waiting = this.deps.board
      .list({ status: 'open' })
      .filter((ticket) => {
        const kind = ticket.reports.at(-1)?.kind
        return ticket.clarificationDelivery === undefined &&
          (kind === 'ready' || (this.deps.includeFailures && kind === 'failed'))
      })
    if (waiting.length === 0) {
      this.nudged = ''
      return undefined
    }
    // Keyed by revision as well as id: a ticket that was restarted and produced a
    // second result is news again, and the same one is not.
    const signature = waiting.map((ticket) => ticket.id + ':' + String(ticket.revision)).join(',')
    if (signature === this.nudged || this.deps.superRunning()) return undefined
    this.nudged = signature
    actions.push({ kind: 'wake-super', ticketIds: waiting.map((ticket) => ticket.id) })
    return waiting
  }

  private inspectTicket(ticket: Ticket, now: number): WatchdogAction | undefined {
    const running = ticket.assignment?.status === 'running'

    // 1. The wall clock is the only honest limit this system has: a worker's
    //    liveness is invisible from here, so the length of its turn decides.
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

    // 2. Silence is reported, never punished.
    //
    //    `heartbeatAt` only moves when a worker reports, and a worker doing a
    //    long job is silent by construction — there is no progress channel from
    //    a subagent back to this board. Interrupting on that silence cancelled
    //    real work in production: a research task that needed three minutes was
    //    aborted at sixty seconds, twice, and each abort looked like a bug in
    //    the worker.
    if (running && now - ticket.heartbeatAt > this.policy.heartbeatTimeoutMs) {
      return { kind: 'note', ticketId: ticket.id, reason: `no report for ${now - ticket.heartbeatAt}ms` }
    }

    if (ticket.clarificationDelivery !== undefined) return undefined

    // 3. A ticket that ran out of the budget it was given. Reaching a limit is
    //    not a failure of the worker; it demotes to a person, who decides. A
    //    finished result already awaits that person and stays the one delivered.
    const latest = ticket.reports.at(-1)
    if (latest?.kind === 'ready') return undefined
    const reason = ticketBudgetExhaustion(ticket, now)
    if (reason !== undefined) {
      const produced = latest?.kind === 'progress'
      return { kind: 'demote', ticketId: ticket.id, to: produced ? 'review' : 'dropped', reason }
    }

    return undefined
  }

  /**
   * Whether a running worker's own session is still moving.
   *
   * The question the heartbeat cannot answer. `heartbeatAt` only moves when a
   * worker reports, and a worker doing a long job is silent by construction — so
   * from here a busy worker and a wedged one look identical. The session log is
   * not silent: every tool call and every step lands in it. Comparing its cursor
   * between two sweeps separates "working" from "stopped", without asking a
   * model and without guessing from prose.
   *
   * @param ticket - one open ticket.
   * @param now - this sweep's clock.
   * @returns a warning the first time it stops, a clearance when it moves again.
   */
  private async inspectProgress(ticket: Ticket, now: number): Promise<WatchdogAction | undefined> {
    const sessionId = ticket.workerSessionId
    if (ticket.assignment?.status !== 'running' || sessionId === undefined) {
      this.progress.delete(ticket.id)
      if (this.stalled.delete(ticket.id)) return { kind: 'resumed', ticketId: ticket.id }
      return undefined
    }

    const seq = await this.deps.progressOf(sessionId)
    // Nothing can say — a deployment without session history, or a session that
    // has not been written yet. Silence from the observer is not evidence.
    if (seq === undefined) return undefined

    const last = this.progress.get(ticket.id)
    if (last === undefined || seq !== last.seq) {
      this.progress.set(ticket.id, { seq, since: now })
      if (this.stalled.delete(ticket.id)) return { kind: 'resumed', ticketId: ticket.id }
      return undefined
    }

    const idle = now - last.since
    if (idle <= this.policy.workerStallTimeoutMs || this.stalled.has(ticket.id)) return undefined
    this.stalled.add(ticket.id)
    return {
      kind: 'stalled',
      ticketId: ticket.id,
      reason: `会话 ${Math.round(idle / 1000)} 秒没有新事件`,
    }
  }

  private apply(ticket: Ticket, action: WatchdogAction, now: number): void {
    const { board, spawner } = this.deps
    switch (action.kind) {
      case 'note':
        // Nothing to do: the sweep's caller logs it. Touching the ticket here
        // would be a fake heartbeat.
        return
      case 'interrupt-worker':
        if (ticket.workerSessionId !== undefined) spawner.interrupt(ticket.workerSessionId)
        board.report(ticket.id, { kind: 'progress', text: `watchdog: ${action.reason}`, at: now }, now)
        return
      case 'fail-ticket':
        board.report(ticket.id, { kind: 'failed', text: `watchdog: ${action.reason}`, at: now }, now)
        board.update(
          ticket.id,
          (current) => ({ ...current, assignment: { status: 'ended', endedAt: now, slot: false } }),
          undefined,
          now,
        )
        if (this.deps.onWorkerTimeout) this.deps.onWorkerTimeout(ticket, action.reason)
        else if (ticket.workerSessionId !== undefined) spawner.interrupt(ticket.workerSessionId)
        return
      case 'demote': {
        const report = { kind: action.to === 'review' ? 'ready' : 'dropped', text: `watchdog: ${action.reason}`, at: now } as const
        board.update(ticket.id, (current) => ({
          ...current,
          workerQuestionResultId: undefined,
          threads: current.workerQuestionResultId === undefined ? current.threads
            : current.threads.map((entry) => ({ ...entry, awaitingFollowup: undefined })),
          reports: [...current.reports, report],
          heartbeatAt: now,
        }), undefined, now)
        return
      }
      case 'cancel-super':
      case 'stalled':
      case 'resumed':
        // Recorded by the caller. Reporting on the ticket here would move its
        // heartbeat, which is the signal this check exists to distrust.
        return
    }
  }
}
