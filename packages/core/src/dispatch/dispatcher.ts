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

/** What one {@link Dispatcher.tell} did. */
export type TellOutcome =
  /**
   * The message reached the worker. `woken` is true when its turn had already
   * ended, so this delivery started a new one.
   */
  | { readonly ok: true; readonly woken: boolean }
  | {
      readonly ok: false
      /**
       * Why nothing was delivered. `unresumable` is the one a caller must not
       * retry with the same ticket: its session has no continuation state, so no
       * amount of waiting will make the same worker answer again.
       */
      readonly reason: 'not-found' | 'closed' | 'no-worker' | 'no-slot' | 'unresumable'
    }

export interface DispatcherDeps {
  readonly board: TicketBoard
  readonly pool: WorkerPool
  readonly spawner: WorkerSpawner
  /** Called when a worker settles, so the session can tell a person. */
  readonly onSettled?: (ticket: Ticket) => void
  /** Re-check authorization at the slot boundary, including queued tickets. */
  readonly mayLaunch?: (ticket: Ticket) => boolean
  /** Clock injection point. */
  readonly now?: () => number
}

/**
 * Whether a failed delivery is worth trying again with a different ticket.
 *
 * DSH reports a session it cannot rebuild as `NOT_RESUMABLE`; every other
 * failure (a vanished agent, a full pool) is a state that can change. Read by
 * shape rather than by class so this module does not import the subagent
 * runtime's error type just to compare a string.
 *
 * @param error - what `send` threw.
 * @returns true when the same ticket may be tried later.
 */
function resumable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code !== 'NOT_RESUMABLE'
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
  async cancel(id: string, reason: string, external = false): Promise<Ticket> {
    const { board, pool } = this.deps
    const ticket = board.get(id)
    if (ticket?.external !== undefined && !external) throw new Error('use the authenticated external ticket interface')
    this.controllers.get(id)?.abort(new Error(reason))
    this.controllers.delete(id)
    pool.forget(id)
    const handle = this.handles.get(id)
    this.handles.delete(id)
    if (handle) await handle.dispose().catch(() => undefined)
    // A woken turn has no handle to dispose: the activation settled with the
    // first result, and the turn was started by a message. Without this, cancel
    // would end the ticket while its worker kept working — the one lie this
    // board must never tell.
    if (handle === undefined) {
      const woken = board.get(id)?.workerSessionId
      if (woken !== undefined) this.deps.spawner.interrupt(woken)
    }
    const ended = board.end(id, 'person', reason, this.now)
    if (pool.holds(id)) this.releaseSlot(id)
    return ended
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
  async retry(id: string, note = 'worker restarted', external = false): Promise<Ticket | undefined> {
    const { board, pool } = this.deps
    const ticket = board.get(id)
    if (!ticket || ticket.status !== 'open' || (ticket.external !== undefined && (!external || ticket.assignment?.status !== 'queued'))) return undefined
    if (this.deps.mayLaunch?.(ticket) === false) return ticket
    // Already live: a retry must never run a second worker beside the first.
    if (this.controllers.has(id)) return ticket

    pool.forget(id)
    const grant = pool.acquire({ id, priority: ticket.priority, fromPerson: true })
    if (!grant.ok) {
      if (ticket.external !== undefined) { pool.forget(id); return ticket }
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
   * Hand one message to a ticket's worker, waking it if its turn had ended.
   *
   * Two cases that look alike from the outside and are not:
   *
   * - **still running** — steer it. The message is admitted at its next step
   *   boundary and the activation that is already producing a result will report
   *   when it is done.
   * - **already reported** — the activation settled, the ticket moved to review,
   *   and the *session* is still on disk. The message cold-resumes it, so the
   *   same worker continues with everything it had already read. Handing out a
   *   new ticket instead throws that away, which is what the first version did.
   *
   * The signal is always the ticket's own controller, never a turn's:
   * `sendMessage` owns the caller only until inbox acceptance, and a turn's signal
   * would tie a worker's inbox to the length of the turn that steered it.
   *
   * @param id - ticket id.
   * @param message - what to say to the worker.
   * @returns whether it was delivered, and whether the delivery woke the worker.
   */
  async tell(id: string, message: string, requestKey?: string): Promise<TellOutcome> {
    const { board, pool } = this.deps
    const ticket = board.get(id)
    if (ticket === undefined) return { ok: false, reason: 'not-found' }
    if (ticket.status !== 'open' || (ticket.external !== undefined && requestKey === undefined)) return { ok: false, reason: 'closed' }
    const sessionId = ticket.workerSessionId
    if (sessionId === undefined) return { ok: false, reason: 'no-worker' }

    const live = this.controllers.get(id)
    if (this.deps.mayLaunch?.(ticket) === false || (requestKey !== undefined && live !== undefined)) {
      return { ok: false, reason: 'no-slot' }
    }
    if (live !== undefined) {
      try {
        await this.deps.spawner.send(sessionId, message, live.signal)
      } catch {
        return { ok: false, reason: 'no-worker' }
      }
      // Written down, and it moves the heartbeat: somebody is steering this
      // ticket right now, so the watchdog must not read the silence as a wedge.
      board.report(id, { kind: 'progress', text: '上级指示：' + message, at: this.now }, this.now)
      return { ok: true, woken: false }
    }

    const grant = pool.acquire({ id, priority: ticket.priority, fromPerson: requestKey !== undefined })
    if (!grant.ok) {
      // A follow-up is retried by its owner; do not leave an entry for launch().
      pool.forget(id)
      return { ok: false, reason: 'no-slot' }
    }
    const controller = new AbortController()
    this.controllers.set(id, controller)
    // Counted before the wake line lands, so the watcher can tell what the worker
    // itself said from what this method wrote.
    const before = ticket.reports.length
    const markRunning = (): void => {
      board.update(id, current => ({ ...current, assignment: { status: 'running', startedAt: this.now, slot: true } }), undefined, this.now)
    }
    try {
      // Persist external activity before DSH can run hooks or a fast continuation.
      if (requestKey !== undefined) markRunning()
      await this.deps.spawner.send(
        sessionId,
        requestKey !== undefined ? message : '上级让它接着干：' + message + '\n（干完用 super110_report 写一句结果，然后可以继续待命。）',
        controller.signal,
        requestKey,
      )
    } catch (error: unknown) {
      if (this.controllers.get(id) === controller) this.controllers.delete(id)
      if (pool.holds(id)) this.releaseSlot(id)
      return { ok: false, reason: resumable(error) ? 'no-worker' : 'unresumable' }
    }
    if (controller.signal.aborted || board.get(id)?.status !== 'open') return { ok: false, reason: 'closed' }
    if (requestKey === undefined) markRunning()
    if (requestKey === undefined) board.report(id, { kind: 'progress', text: '上级叫它继续：' + message, at: this.now }, this.now)
    void this.followup(id, sessionId, controller, before + 1, requestKey)
    return { ok: true, woken: true }
  }

  /**
   * Settle a ticket whose worker was woken after its first result.
   *
   * Nothing hands back a result for this turn, so the end is observed on the
   * agent. What the worker said through `super110_report` is on the ticket
   * already; when it said nothing, one honest line says the turn ended rather
   * than letting the ticket sit in `working` until the watchdog times it out.
   *
   * @param id - ticket id.
   * @param sessionId - the worker's session.
   * @param controller - the ticket's own controller for the woken turn.
   * @param reportedFrom - how many reports the ticket had before the wake line.
   */
  private async followup(
    id: string,
    sessionId: string,
    controller: AbortController,
    reportedFrom: number,
    requestKey?: string,
  ): Promise<void> {
    const { board, pool } = this.deps
    const idle = await this.deps.spawner.waitIdle(sessionId, controller.signal, requestKey)
    if (this.controllers.get(id) !== controller) return
    if (requestKey !== undefined) {
      const result = idle ? await this.deps.spawner.publicResult?.(sessionId, requestKey).catch(() => undefined) : undefined
      if (this.controllers.get(id) === controller) {
        this.settle(id, result ?? { stopReason: 'error', output: '' }, controller)
      }
      return
    }
    this.controllers.delete(id)
    const ticket = board.get(id)
    if (ticket === undefined || ticket.status !== 'open') return
    // Never observed running: not evidence the turn ended. The watchdog decides.
    if (!idle) return

    const fresh = ticket.reports.slice(reportedFrom)
    const settled = fresh.some((entry) => entry.kind === 'ready' || entry.kind === 'failed' || entry.kind === 'dropped')
    if (!settled) {
      const said = fresh.filter((entry) => entry.kind === 'progress').at(-1)?.text
      board.report(
        id,
        {
          kind: 'ready',
          text:
            said === undefined
              ? '（这一轮结束了，它没自报结果；super110_peek 能看到它最后做了什么）'
              : '这一轮结束：' + said,
          at: this.now,
        },
        this.now,
      )
    }
    board.update(
      id,
      (current) => ({ ...current, assignment: { status: 'ended', endedAt: this.now, slot: false } }),
      undefined,
      this.now,
    )
    const admitted = pool.release(id)
    if (admitted !== undefined) void this.launch(admitted.id)
    this.deps.onSettled?.(board.get(id) ?? ticket)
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

  private releaseSlot(id: string): void {
    const admitted = this.deps.pool.release(id)
    if (admitted !== undefined) void this.launch(admitted.id)
  }

  private async launch(ticketId: string): Promise<void> {
    const { board, spawner } = this.deps
    const ticket = board.get(ticketId)
    if (!ticket || ticket.status !== 'open' || this.deps.mayLaunch?.(ticket) === false) {
      if (this.deps.pool.holds(ticketId)) this.releaseSlot(ticketId)
      return
    }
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
        ...(ticket.external === undefined || ticket.workerSessionId === undefined ? {} : {
          external: { botId: ticket.external.botId, persona: ticket.external.persona, sessionId: ticket.workerSessionId },
        }),
      })
      if (this.controllers.get(ticketId) !== controller || controller.signal.aborted) {
        await handle.dispose()
        return
      }
      if (ticket.external !== undefined && handle.sessionId !== ticket.workerSessionId) {
        await handle.dispose()
        throw new Error('worker returned a different reserved session')
      }
      this.handles.set(ticketId, handle)
      board.update(
        ticketId,
        (current) => ({ ...current, workerSessionId: handle.sessionId }),
        undefined,
        this.now,
      )
      void handle.result.then(
        (result) => this.settle(ticketId, result, controller),
        (error: unknown) => this.settle(ticketId, {
          stopReason: 'error',
          output: '',
          diagnostic: error instanceof Error ? error.message : String(error),
        }, controller),
      )
    } catch (error: unknown) {
      // A worker that never started is a failed ticket, not a queued one: the
      // slot is released and the reason is recorded.
      //
      // Its controller goes too. Leaving it behind made every later retry look
      // like a duplicate of a live run, so a ticket whose first start failed
      // could never be restarted — the exact case retry exists for.
      if (this.controllers.get(ticketId) !== controller) return
      this.controllers.delete(ticketId)
      this.releaseSlot(ticketId)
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

  private settle(ticketId: string, result: Parameters<typeof outcomeOf>[0], controller: AbortController): void {
    const { board, pool } = this.deps
    if (this.controllers.get(ticketId) !== controller) return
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
      (current) => ({
        ...current,
        assignment: { status: 'ended', endedAt: this.now, slot: false },
        ...(current.external === undefined || outcome.kind !== 'ready' ? {} : {
          external: { botId: current.external.botId, persona: current.external.persona, result: { text: outcome.text.slice(0, 16000), at: this.now } },
        }),
      }),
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
