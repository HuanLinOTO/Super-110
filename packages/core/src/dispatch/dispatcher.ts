/**
 * Dispatch: turn a goal into a running worker, and a worker's end into a ticket
 * outcome.
 *
 * This class owns the one piece of state nothing else may own — the
 * `AbortController` of each running ticket. It is deliberately **not** the tool
 * call's signal: a subagent activation treats its signal as the canonical
 * cancellation channel, so handing it the turn's signal would cancel the worker
 * the moment a person says anything, which is the exact opposite of the point.
 *
 * @module @super110/core/dispatch/dispatcher
 */

import type { Ticket } from '../domain/model.ts'
import { deriveStage } from '../domain/stage.ts'
import { WorkerPool } from './pool.ts'
import { buildWorkerTask, outcomeOf, type WorkerHandle, type WorkerSpawner } from './spawner.ts'
import { TicketBoard } from './tickets.ts'

export interface DispatchRequest {
  readonly goal: string
  readonly priority?: Ticket['priority']
  readonly fromPerson?: boolean
  readonly deadline?: number
  readonly threads: Ticket['threads']
  readonly originTriggerId: string
  /** The message that started it, for the worker's self-contained task text. */
  readonly trigger?: { text: string; sender: string }
}

export type DispatchResult =
  | { readonly ok: true; readonly ticket: Ticket; readonly slot: 'normal' | 'reserved' }
  | { readonly ok: false; readonly ticket: Ticket; readonly reason: 'queued' }

export interface DispatcherDeps {
  readonly board: TicketBoard
  readonly pool: WorkerPool
  readonly spawner: WorkerSpawner
  /** Called when a worker settles, so the session can tell a person. */
  readonly onSettled?: (ticket: Ticket) => void
  /** Clock injection point. */
  readonly now?: () => number
}

export class Dispatcher {
  private readonly controllers = new Map<string, AbortController>()
  private readonly handles = new Map<string, WorkerHandle>()

  constructor(private readonly deps: DispatcherDeps) {}

  private get now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /**
   * Create a ticket and start (or queue) its worker.
   *
   * @param request - what to achieve and where it came from.
   * @returns the ticket plus whether it started immediately.
   */
  async dispatch(request: DispatchRequest): Promise<DispatchResult> {
    const { board, pool } = this.deps
    const ticket = board.create(
      {
        id: board.nextId(),
        goal: request.goal,
        status: 'open',
        priority: request.priority ?? 'normal',
        budget: { maxTurns: 30, wallMs: 600_000 },
        ...(request.deadline === undefined ? {} : { deadline: request.deadline }),
        threads: request.threads,
        originTriggerId: request.originTriggerId,
      },
      this.now,
    )

    // The ticket remembers what the worker was told, because a resumed or
    // retried worker must receive the same task rather than a reconstruction.
    const task = buildWorkerTask(ticket, request.trigger)
    board.update(ticket.id, (current) => ({ ...current, plan: task }), undefined, this.now)

    const grant = pool.acquire({
      id: ticket.id,
      priority: ticket.priority,
      fromPerson: request.fromPerson ?? false,
    })
    if (!grant.ok) {
      board.update(
        ticket.id,
        (current) => ({ ...current, assignment: { status: 'queued', slot: false } }),
        undefined,
        this.now,
      )
      return { ok: false, ticket: board.get(ticket.id) ?? ticket, reason: 'queued' }
    }

    await this.launch(ticket.id)
    return { ok: true, ticket: board.get(ticket.id) ?? ticket, slot: grant.slot }
  }

  /**
   * Stop one ticket for good.
   *
   * @param id - ticket id.
   * @param reason - recorded on the ticket.
   */
  async cancel(id: string, reason: string): Promise<Ticket> {
    const { board, pool } = this.deps
    this.controllers.get(id)?.abort(new Error(reason))
    this.controllers.delete(id)
    pool.forget(id)
    pool.release(id)
    const handle = this.handles.get(id)
    this.handles.delete(id)
    if (handle) await handle.dispose().catch(() => undefined)
    return board.end(id, 'person', reason, this.now)
  }

  /**
   * Start a ticket again after its worker disappeared.
   *
   * This is what startup recovery needs: a worker is a subagent activation, so
   * nothing about it survives the process that spawned it. The ticket does, and
   * it remembers the exact task the worker was given — so recovery is "run it
   * again with the same task", not a reconstruction from prose.
   *
   * @param id - ticket id.
   * @param note - recorded on the ticket, so the next reader sees why it restarted.
   * @returns the ticket afterwards, or undefined when it does not exist or is closed.
   */
  async retry(id: string, note = 'worker restarted'): Promise<Ticket | undefined> {
    const { board, pool } = this.deps
    const ticket = board.get(id)
    if (!ticket || ticket.status !== 'open') return undefined
    // Already live: a retry must never run a second worker beside the first.
    if (this.controllers.has(id)) return ticket

    pool.forget(id)
    const grant = pool.acquire({ id, priority: ticket.priority, fromPerson: true })
    if (!grant.ok) {
      board.update(id, (current) => ({ ...current, assignment: { status: 'queued', slot: false } }), undefined, this.now)
      return board.get(id)
    }
    board.report(id, { kind: 'progress', text: note, at: this.now }, this.now)
    await this.launch(id)
    return board.get(id)
  }

  /** The ticket's own cancellation signal, when it has a live worker. */
  signalOf(ticketId: string): AbortSignal | undefined {
    return this.controllers.get(ticketId)?.signal
  }

  /**
   * Hand one message to a ticket's running worker.
   *
   * The signal is the ticket's own controller, never a turn's: sendMessage owns
   * the caller only until inbox acceptance, and a turn's signal would tie a
   * worker's inbox to the length of the turn that steered it.
   *
   * @param id - ticket id.
   * @param message - what to say to the worker.
   * @returns whether a live worker took it.
   */
  async tell(
    id: string,
    message: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'closed' | 'no-worker' }> {
    const { board } = this.deps
    const ticket = board.get(id)
    if (ticket === undefined) return { ok: false, reason: 'not-found' }
    if (ticket.status !== 'open') return { ok: false, reason: 'closed' }
    const sessionId = ticket.workerSessionId
    const signal = this.controllers.get(id)?.signal
    if (sessionId === undefined || signal === undefined) return { ok: false, reason: 'no-worker' }
    try {
      await this.deps.spawner.send(sessionId, message, signal)
    } catch {
      // A worker that vanished between the lookup and the send is not a live
      // target; the caller's next move (retry) is the same either way.
      return { ok: false, reason: 'no-worker' }
    }
    // Written down, and it moves the heartbeat: somebody is steering this ticket
    // right now, so the watchdog must not read the silence as a wedge.
    board.report(id, { kind: 'progress', text: '上级指示：' + message, at: this.now }, this.now)
    return { ok: true }
  }

  /** The stage of one ticket, derived from live facts. */
  stageOf(id: string): ReturnType<typeof deriveStage> {
    const ticket = this.deps.board.get(id)
    if (!ticket) return undefined
    const latest = ticket.reports.at(-1)
    return deriveStage({
      status: ticket.status,
      assignment: ticket.assignment,
      latestReport: latest,
      pendingQuestions: 0,
      personSpokeAfterLatestReport: false,
    })
  }

  private async launch(ticketId: string): Promise<void> {
    const { board, spawner } = this.deps
    const ticket = board.get(ticketId)
    if (!ticket) return
    const controller = new AbortController()
    this.controllers.set(ticketId, controller)

    board.update(
      ticketId,
      (current) => ({
        ...current,
        assignment: { status: 'running', startedAt: this.now, slot: true },
      }),
      undefined,
      this.now,
    )

    try {
      const handle = await spawner.spawn({
        ticketId,
        goal: ticket.goal,
        task: ticket.plan ?? buildWorkerTask(ticket),
        signal: controller.signal,
      })
      this.handles.set(ticketId, handle)
      board.update(
        ticketId,
        (current) => ({ ...current, workerSessionId: handle.sessionId }),
        undefined,
        this.now,
      )
      void handle.result.then(
        (result) => this.settle(ticketId, result),
        (error: unknown) => this.settle(ticketId, {
          stopReason: 'error',
          output: '',
          diagnostic: error instanceof Error ? error.message : String(error),
        }),
      )
    } catch (error: unknown) {
      // A worker that never started is a failed ticket, not a queued one: the
      // slot is released and the reason is recorded.
      //
      // Its controller goes too. Leaving it behind made every later retry look
      // like a duplicate of a live run, so a ticket whose first start failed
      // could never be restarted — the exact case retry exists for.
      this.controllers.delete(ticketId)
      this.deps.pool.release(ticketId)
      board.report(
        ticketId,
        {
          kind: 'failed',
          text: `worker failed to start: ${error instanceof Error ? error.message : String(error)}`,
          at: this.now,
        },
        this.now,
      )
      board.update(
        ticketId,
        (current) => ({ ...current, assignment: { status: 'ended', endedAt: this.now, slot: false } }),
        undefined,
        this.now,
      )
      this.deps.onSettled?.(board.get(ticketId) ?? ticket)
    }
  }

  private settle(ticketId: string, result: Parameters<typeof outcomeOf>[0]): void {
    const { board, pool } = this.deps
    this.controllers.delete(ticketId)
    this.handles.delete(ticketId)
    const outcome = outcomeOf(result)
    const report =
      outcome.kind === 'ready'
        ? { kind: 'ready' as const, text: outcome.text, at: this.now }
        : outcome.kind === 'dropped'
          ? { kind: 'dropped' as const, text: outcome.reason, at: this.now }
          : { kind: 'failed' as const, text: outcome.reason, at: this.now }

    const ticket = board.get(ticketId)
    if (!ticket) return
    board.report(ticketId, report, this.now)
    board.update(
      ticketId,
      (current) => ({ ...current, assignment: { status: 'ended', endedAt: this.now, slot: false } }),
      undefined,
      this.now,
    )

    // Handing the slot on can start the next queued ticket, which is a dispatch
    // rather than a resumption, so it goes through launch again.
    const admitted = pool.release(ticketId)
    if (admitted !== undefined) {
      // Admitted work takes the slot that just freed; the reserved slot is for a
      // person's wake and is never handed to queued work.
      void this.launch(admitted.id)
    }
    this.deps.onSettled?.(board.get(ticketId) ?? ticket)
  }
}
