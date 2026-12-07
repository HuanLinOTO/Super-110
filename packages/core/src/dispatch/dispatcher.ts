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

import { replyAddress, type ThreadRef, type Ticket, type WorkerArtifact, type WorkerFile } from '../domain/model.ts'
import { deriveStage } from '../domain/stage.ts'
import { WorkerPool } from './pool.ts'
import { buildWorkerTask, outcomeOf, WorkerCreateSkippedError, type WorkerHandle, type WorkerJob, type WorkerSpawner, type WorkerTaskContinuation } from './spawner.ts'
import { TicketBoard } from './tickets.ts'
import { errorMessage } from '../error.ts'
import { ticketBudgetExhaustion } from '../watchdog/watchdog.ts'

export interface DispatchRequest {
  readonly goal: string
  readonly priority?: Ticket['priority']
  readonly fromPerson?: boolean
  readonly deadline?: number
  readonly threads: Ticket['threads']
  readonly originTriggerId: string
  /** The message that started it, for the worker's self-contained task text. */
  readonly trigger?: { text: string; sender: string }
  readonly originalRequest?: string
  readonly announcement?: string
  readonly title?: string
  /** Checks the delivered result must pass; the worker sees them in its task. */
  readonly acceptance?: readonly string[]
  /** The deliverable is an interface a person operates. */
  readonly interactive?: boolean
  readonly continuation?: WorkerTaskContinuation
}

export type DispatchResult =
  | { readonly ok: true; readonly ticket: Ticket; readonly slot: 'normal' | 'reserved' }
  | { readonly ok: false; readonly ticket: Ticket; readonly reason: 'queued' }

function workerPresentation(ticket: Ticket): Pick<WorkerJob, 'title' | 'commandId'> {
  return {
    ...(ticket.title === undefined ? {} : { title: ticket.title }),
    ...(ticket.originCommandId === undefined ? {} : { commandId: ticket.originCommandId }),
  }
}

/** What one {@link Dispatcher.tell} did. */
export type TellOutcome =
  /**
   * The message reached the worker or a clarification answer was queued.
   * `woken` is true when delivery started a new turn.
   */
  | { readonly ok: true; readonly woken: boolean; readonly queued?: true }
  | {
      readonly ok: false
      /**
       * Why nothing was delivered. `unresumable` is the one a caller must not
       * retry with the same ticket: its session has no continuation state, so no
       * amount of waiting will make the same worker answer again.
       */
      readonly reason: 'not-found' | 'closed' | 'no-worker' | 'no-slot' | 'unresumable' | 'not-awaiting-answer' | 'answer-claimed'
    }

export interface DispatcherDeps {
  readonly board: TicketBoard
  readonly pool: WorkerPool
  readonly spawner: WorkerSpawner
  readonly beforeSpawn?: () => Promise<void>
  /** Called when a worker settles, so the session can tell a person. */
  readonly onSettled?: (ticket: Ticket) => void
  /** Called when a ticket stops for good, so Super can decide to resume it. */
  readonly onTerminated?: (ticket: Ticket, reason: string) => void
  readonly onQueuedAnswerFailed?: (ticketId: string, answer: ThreadRef) => void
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

function remoteRequestId(ticket: Ticket): string {
  return ticket.remoteWorkerAttempt ? ticket.id + ':' + ticket.remoteWorkerAttempt : ticket.id
}

const clarificationPrefix = 'Clarification — Q: '

export function firstClarificationOffset(ticket: Ticket): number | undefined {
  if (ticket.firstClarificationOffset !== undefined) return ticket.firstClarificationOffset
  const offset = ticket.plan?.indexOf('\n\n' + clarificationPrefix) ?? -1
  return offset < 0 ? undefined : offset + 2
}

export class Dispatcher {
  private readonly controllers = new Map<string, AbortController>()
  private readonly handles = new Map<string, WorkerHandle>()
  private readonly remoteStarts = new Map<string, Promise<WorkerHandle>>()
  private readonly remoteCancellations = new Map<string, Promise<Ticket>>()
  private readonly remoteStops = new Map<string, Promise<string | undefined>>()
  private detached = false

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
    const { board, pool, spawner } = this.deps
    const id = board.nextId()
    const task = buildWorkerTask({ ...request, id }, request.trigger, request.originalRequest, spawner.taskByteLimit, request.continuation)
    const originCommandId = spawner.remote
      ? request.threads.find(({ thread, contextOnly }) => !contextOnly && thread.channel === 'session' && thread.replyToMessageId !== undefined)?.thread.replyToMessageId
      : undefined

    const ticket = board.create(
      {
        id,
        goal: request.goal,
        status: 'open',
        priority: request.priority ?? 'normal',
        budget: { maxTurns: 30, wallMs: 600_000 },
        ...(request.deadline === undefined ? {} : { deadline: request.deadline }),
        threads: request.threads,
        originTriggerId: request.originTriggerId,
        ...(originCommandId === undefined ? {} : { originCommandId }),
        ...(request.originalRequest === undefined ? {} : { originalRequest: request.originalRequest }),
        ...(request.announcement === undefined ? {} : { announcement: request.announcement }),
        ...(request.title === undefined ? {} : { title: request.title }),
        ...(request.acceptance === undefined ? {} : { acceptance: [...request.acceptance] }),
        ...(request.interactive === true ? { interactive: true as const } : {}),
        plan: task,
      },
      this.now,
    )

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
  async cancel(id: string, reason: string, by: 'person' | 'watchdog' = 'person'): Promise<Ticket> {
    const { board, pool, spawner } = this.deps
    const ticket = board.get(id)
    if (spawner.cancelAttempt && ticket !== undefined) {
      if (ticket.status === 'ended') return ticket
      const existing = this.remoteCancellations.get(id)
      if (existing !== undefined) return existing
      const cancellation = this.cancelRemote(ticket, reason, by)
      this.remoteCancellations.set(id, cancellation)
      try {
        return await cancellation
      } finally {
        this.remoteCancellations.delete(id)
      }
    }
    this.controllers.get(id)?.abort(new Error(reason))
    this.controllers.delete(id)
    pool.forget(id)
    this.release(id)
    const handle = this.handles.get(id)
    this.handles.delete(id)
    if (handle) await handle.dispose().catch(() => undefined)
    // A woken turn has no handle to dispose: the activation settled with the
    // first result, and the turn was started by a message. Without this, cancel
    // would end the ticket while its worker kept working — the one lie this
    // board must never tell.
    if (handle === undefined) {
      const woken = board.get(id)?.workerSessionId
      if (woken !== undefined) await this.deps.spawner.interrupt(woken)
    }
    const stopped = board.end(id, by, reason, this.now)
    this.deps.onTerminated?.(stopped, reason)
    return stopped
  }

  private async cancelRemote(ticket: Ticket, reason: string, by: 'person' | 'watchdog'): Promise<Ticket> {
    const { id } = ticket
    const { board, pool } = this.deps
    try {
      const sessionId = await this.stopRemoteAttempt(ticket)
      if (sessionId !== undefined && board.get(id)?.workerSessionId !== sessionId) {
        board.update(id, (current) => ({ ...current, workerSessionId: sessionId }), undefined, this.now)
      }
    } finally {
      this.controllers.get(id)?.abort(new Error(reason))
      this.controllers.delete(id)
      this.handles.delete(id)
      const assignment = board.get(id)?.assignment
      if (assignment?.slot) {
        board.update(id, (current) => ({ ...current, assignment: { ...assignment, slot: false } }), undefined, this.now)
      }
      pool.forget(id)
      this.release(id)
    }
    const stopped = board.end(id, by, reason, this.now)
    this.deps.onTerminated?.(stopped, reason)
    return stopped
  }

  private async stopRemoteAttempt(ticket: Ticket): Promise<string | undefined> {
    const requestId = remoteRequestId(ticket)
    const existing = this.remoteStops.get(requestId)
    if (existing !== undefined) return existing
    const stop = this.cancelRemoteSession(ticket, requestId)
    this.remoteStops.set(requestId, stop)
    try {
      return await stop
    } finally {
      this.remoteStops.delete(requestId)
    }
  }

  private async cancelRemoteSession(ticket: Ticket, requestId: string): Promise<string | undefined> {
    const { id } = ticket
    const pending = this.remoteStarts.get(id)
    if (pending === undefined && ticket.workerSessionId === undefined && this.controllers.has(id)) return undefined
    const started = await pending?.then(
      (handle) => ({ sessionId: handle.sessionId, createSkipped: false }),
      (error: unknown) => ({ sessionId: undefined, createSkipped: error instanceof WorkerCreateSkippedError }),
    )
    const current = this.deps.board.get(id)
    const sessionId = started?.sessionId ?? current?.workerSessionId
    if (sessionId === undefined && (ticket.remoteWorkerAttempt === undefined || current?.remoteWorkerCreateSkipped ||
        started?.createSkipped)) return undefined
    return this.deps.spawner.cancelAttempt?.({
      ticketId: id, requestId, goal: ticket.goal,
      ...workerPresentation(ticket),
      task: ticket.plan ?? buildWorkerTask(ticket), signal: new AbortController().signal,
    }, sessionId)
  }

  /**
   * Start a ticket again, whether its worker vanished or a person stopped it.
   *
   * This is what startup recovery needs: a worker is a subagent activation, so
   * nothing about it survives the process that spawned it. The ticket does, and
   * it remembers the exact task the worker was given — so recovery is "run it
   * again with the same task", not a reconstruction from prose.
   *
   * A ticket a person called off is resumable on purpose: its id, history,
   * acceptance criteria and worker session are all still there, and throwing
   * them away because somebody said "stop for now" is how a person ends up
   * typing the same request twice.
   *
   * @param id - ticket id.
   * @param note - recorded on the ticket, so the next reader sees why it restarted.
   * @returns the ticket afterwards, or undefined when it does not exist.
   */
  async retry(id: string, note = 'worker restarted', reattach = false): Promise<Ticket | undefined> {
    const { board, pool } = this.deps
    let ticket = board.get(id)
    if (!ticket) return undefined
    // Already live: a retry must never run a second worker beside the first.
    if (this.controllers.has(id) || this.remoteCancellations.has(id)) return ticket
    let resumed = false
    if (ticket.status === 'ended') {
      ticket = board.update(id, (current) => ({
        ...current,
        status: 'open',
        ended: undefined,
        budgetSince: this.now,
        assignment: { status: 'queued', slot: false },
      }), undefined, this.now)
      resumed = true
    }
    if (ticket.clarificationDelivery !== undefined) {
      if (!pool.waiting.includes(id) && !pool.holds(id)) await this.deliverClarification(ticket, true)
      return board.get(id)
    }

    if (this.deps.spawner.remote) {
      if (reattach && ticket.remoteWorkerAttempt === undefined &&
          (ticket.assignment?.status === 'running' || ticket.workerSessionId !== undefined)) {
        board.update(id, (current) => ({ ...current, remoteWorkerAttempt: 0 }), undefined, this.now)
      } else if (!reattach && (resumed || ticket.assignment?.status === 'ended')) {
        await this.stopRemoteAttempt(ticket)
        const current = board.get(id)
        if (current?.status !== 'open' || this.controllers.has(id) || this.remoteCancellations.has(id) ||
            this.detached || current.remoteWorkerAttempt !== ticket.remoteWorkerAttempt) return current
        board.update(id, (current) => ({
          ...current,
          remoteWorkerAttempt: (current.remoteWorkerAttempt ?? 0) + 1,
          remoteWorkerCreateSkipped: undefined,
          workerSessionId: undefined,
          workerResultId: undefined,
          workerQuestionResultId: undefined,
          threads: current.workerQuestionResultId === undefined
            ? current.threads : current.threads.map((entry) => ({ ...entry, awaitingFollowup: undefined })),
          workerArtifacts: undefined,
          workerFiles: undefined,
          reports: [...current.reports, { kind: 'progress', text: note, at: this.now }],
        }), undefined, this.now)
      }
    }

    pool.forget(id)
    const grant = pool.acquire({ id, priority: ticket.priority, fromPerson: true })
    if (!grant.ok) {
      board.update(id, (current) => ({ ...current, assignment: { status: 'queued', slot: false } }), undefined, this.now)
      return board.get(id)
    }
    if (!this.deps.spawner.remote) board.report(id, { kind: 'progress', text: note, at: this.now }, this.now)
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
   * @param answer - the correlated user message that explicitly answers the ticket's clarification.
   * @returns whether it was delivered, and whether the delivery woke the worker.
   */
  async tell(id: string, message: string, answer?: ThreadRef): Promise<TellOutcome> {
    const { board } = this.deps
    const ticket = board.get(id)
    if (ticket === undefined) return { ok: false, reason: 'not-found' }
    if (ticket.status !== 'open') return { ok: false, reason: 'closed' }
    if (this.remoteStops.has(remoteRequestId(ticket)) || this.remoteCancellations.has(id)) return { ok: false, reason: 'no-worker' }
    if (this.questionAnswer(ticket, answer) !== undefined && ticket.clarificationDelivery === undefined &&
        ticketBudgetExhaustion(ticket, this.now) !== undefined) return { ok: false, reason: 'not-awaiting-answer' }
    if (answer !== undefined && !board.awaitsFollowup(id, answer)) return { ok: false, reason: 'not-awaiting-answer' }
    if (ticket.clarificationDelivery !== undefined) {
      if (answer === undefined || replyAddress(ticket.clarificationDelivery.thread) !== replyAddress(answer) ||
        this.controllers.has(id) || this.deps.pool.holds(id)) return { ok: false, reason: 'no-slot' }
      if (this.deps.pool.waiting.includes(id)) return { ok: true, woken: false, queued: true }
      return this.deliverClarification(ticket, false)
    }
    const sessionId = ticket.workerSessionId
    if (sessionId === undefined) return { ok: false, reason: 'no-worker' }
    if (answer === undefined) return this.send(ticket, sessionId, message)

    if (this.questionAnswer(ticket, answer) === undefined && board.hasReplyClaim(id, answer)) {
      return { ok: false, reason: 'answer-claimed' }
    }
    const question = board.followupQuestion(id, answer)?.text
    if (question === undefined) return { ok: false, reason: 'not-awaiting-answer' }
    const task = (ticket.plan ?? buildWorkerTask(ticket)) + '\n\n'
    const pending = board.update(id, (current) => ({
      ...current,
      plan: task + clarificationPrefix + question + '\nA: ' + message,
      firstClarificationOffset: firstClarificationOffset(current) ?? task.length,
      clarificationDelivery: { thread: answer, planOffset: task.length },
    }), undefined, this.now)
    return this.deliverClarification(pending, false)
  }

  private async send(ticket: Ticket, sessionId: string, message: string, answer?: ThreadRef): Promise<TellOutcome> {
    const { board, pool } = this.deps
    const id = ticket.id
    const live = this.controllers.get(id)
    if (live !== undefined) {
      const before = ticket.reports.length
      try {
        await this.deps.spawner.send(sessionId, message, live.signal, this.questionAnswer(ticket, answer))
      } catch (error) {
        if (this.questionUnavailable(error)) return { ok: false, reason: 'not-awaiting-answer' }
        return { ok: false, reason: 'no-worker' }
      }
      // Written down, and it moves the heartbeat: somebody is steering this
      // ticket right now, so the watchdog must not read the silence as a wedge.
      if (answer !== undefined) board.acceptFollowup(id)
      if (board.get(id)?.reports.length === before) {
        board.report(id, { kind: 'progress', text: answer === undefined ? '上级指示：' + message : '下属已接收澄清答复。', at: this.now }, this.now)
      }
      return { ok: true, woken: false }
    }

    const grant = pool.acquire({ id, priority: ticket.priority, fromPerson: false, queue: answer !== undefined })
    if (!grant.ok) {
      if (answer === undefined) return { ok: false, reason: 'no-slot' }
      board.update(id, (current) => ({ ...current, assignment: { status: 'queued', slot: false } }), undefined, this.now)
      return { ok: true, woken: false, queued: true }
    }
    return this.resume(ticket, sessionId, message, answer)
  }

  private questionAnswer(ticket: Ticket, answer?: ThreadRef) {
    const resultId = ticket.workerQuestionResultId
    const commandId = answer?.replyToMessageId
    return resultId !== undefined && resultId === ticket.workerResultId && commandId !== undefined
      ? { resultId, commandId } : undefined
  }

  private questionUnavailable(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === 'WORKER_QUESTION_UNAVAILABLE'
  }

  private async resume(ticket: Ticket, sessionId: string, message: string, answer?: ThreadRef): Promise<TellOutcome> {
    const { id } = ticket
    const before = ticket.reports.length
    const { board } = this.deps
    const { spawner } = this.deps
    const controller = new AbortController()
    this.controllers.set(id, controller)
    try {
      await spawner.send(
        sessionId,
        '上级让它接着干：' + message + (spawner.remote ? '' : '\n（干完用 super110_report 写一句结果，然后可以继续待命。）'),
        controller.signal,
        this.questionAnswer(ticket, answer),
      )
    } catch (error: unknown) {
      if (this.controllers.get(id) !== controller) return { ok: false, reason: 'closed' }
      this.controllers.delete(id)
      if (this.questionUnavailable(error)) {
        this.release(id)
        return { ok: false, reason: 'not-awaiting-answer' }
      }
      const canResume = resumable(error)
      if (canResume || answer === undefined) this.release(id)
      return { ok: false, reason: canResume ? 'no-worker' : 'unresumable' }
    }
    if (this.controllers.get(id) !== controller) return { ok: false, reason: 'closed' }
    board.update(
      id,
      (current) => ({ ...current, assignment: { status: 'running', startedAt: this.now, slot: true } }),
      undefined,
      this.now,
    )
    if (answer !== undefined) board.acceptFollowup(id)
    const logWake = board.get(id)?.reports.length === before
    if (logWake) board.report(id, { kind: 'progress', text: answer === undefined ? '上级叫它继续：' + message : '下属已接收澄清答复。', at: this.now }, this.now)
    if (!spawner.remote) void this.followup(id, sessionId, controller, before + Number(logWake))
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
  ): Promise<void> {
    const { board } = this.deps
    const idle = await this.deps.spawner.waitIdle(sessionId, controller.signal)
    if (this.controllers.get(id) !== controller) return
    this.controllers.delete(id)
    const ticket = board.get(id)
    if (ticket === undefined || ticket.status !== 'open') return
    // Never observed running: not evidence the turn ended. The watchdog decides.
    if (!idle) return

    const fresh = ticket.reports.slice(reportedFrom)
    const settled = fresh.some((entry) => entry.kind === 'ready' || entry.kind === 'failed' || entry.kind === 'dropped') ||
      fresh.at(-1)?.kind === 'blocked'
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
    this.release(id)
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
      latestReport: ticket.clarificationDelivery !== undefined && ticket.assignment?.status === 'queued' ? undefined : latest,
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

    const running = board.update(
      ticketId,
      (current) => ({
        ...current,
        ...(spawner.remote ? { remoteWorkerAttempt: current.remoteWorkerAttempt ?? 1 } : {}),
        assignment: { status: 'running', startedAt: this.now, slot: true },
      }),
      undefined,
      this.now,
    )

    let start: Promise<WorkerHandle> | undefined
    try {
      await this.deps.beforeSpawn?.()
      if (this.controllers.get(ticketId) !== controller || this.remoteCancellations.has(ticketId)) return
      start = spawner.spawn({
        ticketId,
        ...(spawner.remote ? { requestId: remoteRequestId(running) } : {}),
        ...(running.workerSessionId === undefined ? {} : { existingSessionId: running.workerSessionId }),
        goal: ticket.goal,
        ...workerPresentation(ticket),
        ...(ticket.announcement === undefined ? {} : { announcement: ticket.announcement }),
        ...(ticket.originalRequest === undefined ? {} : { originalRequest: ticket.originalRequest }),
        task: ticket.plan ?? buildWorkerTask(ticket),
        signal: controller.signal,
      })
      if (spawner.remote) this.remoteStarts.set(ticketId, start)
      const handle = await start
      if (this.controllers.get(ticketId) !== controller) {
        if (!this.detached) await handle.dispose().catch(() => undefined)
        return
      }
      this.handles.set(ticketId, handle)
      board.update(
        ticketId,
        (current) => ({ ...current, workerSessionId: handle.sessionId }),
        undefined,
        this.now,
      )
      if (ticket.clarificationDelivery !== undefined) {
        board.acceptFollowup(ticketId)
        if (board.get(ticketId)?.reports.length === ticket.reports.length) {
          board.report(ticketId, { kind: 'progress', text: '新下属已接收原任务和澄清答复。', at: this.now }, this.now)
        }
      }
      void handle.result?.then(
        (result) => this.settle(ticketId, controller, result),
        (error: unknown) => this.settle(ticketId, controller, {
          stopReason: 'error',
          output: '',
          diagnostic: errorMessage(error),
        }),
      )
    } catch (error: unknown) {
      if (this.controllers.get(ticketId) !== controller) return
      // A session that cannot be rebuilt is not a ticket that cannot run: drop
      // the pointer and let the same task start a fresh worker instead of
      // failing a resume on the first try.
      const resuming = board.get(ticketId)
      if (!spawner.remote && !resumable(error) && resuming?.workerSessionId !== undefined) {
        board.update(ticketId, (current) => ({ ...current, workerSessionId: undefined }), undefined, this.now)
        this.controllers.delete(ticketId)
        await this.launch(ticketId)
        return
      }
      // A worker that never started is a failed ticket, not a queued one: the
      // slot is released and the reason is recorded.
      //
      // Its controller goes too. Leaving it behind made every later retry look
      // like a duplicate of a live run, so a ticket whose first start failed
      // could never be restarted — the exact case retry exists for.
      this.controllers.delete(ticketId)
      this.release(ticketId)
      board.report(
        ticketId,
        {
          kind: 'failed',
          text: `worker failed to start: ${errorMessage(error)}`,
          at: this.now,
        },
        this.now,
      )
      board.update(
        ticketId,
        (current) => ({
          ...current,
          ...(spawner.remote && error instanceof WorkerCreateSkippedError ? { remoteWorkerCreateSkipped: true as const } : {}),
          assignment: { status: 'ended', endedAt: this.now, slot: false },
        }),
        undefined,
        this.now,
      )
      this.deps.onSettled?.(board.get(ticketId) ?? ticket)
      if (ticket.clarificationDelivery !== undefined) this.deps.onQueuedAnswerFailed?.(ticketId, ticket.clarificationDelivery.thread)
    } finally {
      if (start !== undefined && this.remoteStarts.get(ticketId) === start) this.remoteStarts.delete(ticketId)
    }
  }

  /**
   * The ticket a remote worker's event belongs to; 'stale' for an earlier
   * attempt's event, which is settled by dropping it.
   */
  remoteTicket(requestId: string, sessionId: string): Ticket | 'stale' | undefined {
    const { board, spawner } = this.deps
    if (!spawner.remote) return undefined
    const attempt = /^(.+):([1-9]\d*)$/.exec(requestId)
    const ticket = board.get(attempt?.[1] ?? requestId)
    if (ticket === undefined) return undefined
    if (remoteRequestId(ticket) !== requestId) {
      return Number(attempt?.[2] ?? 0) < (ticket.remoteWorkerAttempt ?? 0) ? 'stale' : undefined
    }
    return ticket.workerSessionId === sessionId ? ticket : undefined
  }

  receiveRemoteResult(
    requestId: string, sessionId: string, resultId: string, status: 'completed' | 'failed' | 'blocked', body: string,
    onBlocked: (ticket: Ticket) => void,
    artifacts?: WorkerArtifact[],
    files?: WorkerFile[],
    milestone?: 'blocked' | 'decision',
  ): boolean {
    const ticket = this.remoteTicket(requestId, sessionId)
    if (ticket === undefined) return false
    if (ticket === 'stale') return true
    const { board } = this.deps
    const { id } = ticket
    if (ticket.status !== 'open' || ticket.workerResultId === resultId) return true
    if (this.remoteCancellations.has(id)) return false
    if (ticket.assignment?.status === 'ended' && !this.controllers.has(id)) return true
    if (ticket.assignment?.status !== 'running' && !this.controllers.has(id)) return false
    const now = this.now
    const kind = status === 'completed' ? 'ready' : status
    const settled = board.update(id, (current) => ({
      ...current,
      workerResultId: resultId,
      workerQuestionResultId: undefined,
      threads: current.workerQuestionResultId === undefined || current.clarificationDelivery !== undefined
        ? current.threads : current.threads.map((entry) => ({ ...entry, awaitingFollowup: undefined })),
      workerArtifacts: artifacts,
      workerFiles: files,
      assignment: { status: 'ended', endedAt: now, slot: false },
      reports: [...current.reports, { kind, text: body, at: now, ...(milestone === undefined ? {} : { milestone }) }],
      heartbeatAt: now,
    }), undefined, now)
    this.controllers.delete(id)
    this.handles.delete(id)
    this.release(id)
    if (status === 'blocked') onBlocked(settled)
    this.deps.onSettled?.(settled)
    return true
  }

  detachRemoteWorkers(): void {
    this.detached = true
    for (const controller of this.controllers.values()) controller.abort()
    this.controllers.clear()
    this.handles.clear()
  }

  private settle(ticketId: string, controller: AbortController, result: Parameters<typeof outcomeOf>[0]): void {
    const { board } = this.deps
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
    if (ticket?.status !== 'open') {
      this.release(ticketId)
      return
    }
    if (report.kind !== 'ready' || ticket.reports.at(-1)?.kind !== 'blocked') board.report(ticketId, report, this.now)
    board.update(
      ticketId,
      (current) => ({ ...current, assignment: { status: 'ended', endedAt: this.now, slot: false } }),
      undefined,
      this.now,
    )

    this.release(ticketId)
    this.deps.onSettled?.(board.get(ticketId) ?? ticket)
  }

  private release(id: string): void {
    const next = this.deps.pool.release(id)
    if (next !== undefined) void this.admit(next.id)
  }

  private async admit(id: string): Promise<void> {
    const ticket = this.deps.board.get(id)
    if (ticket?.status !== 'open') {
      this.release(id)
      return
    }
    if (ticket.clarificationDelivery === undefined) return this.launch(id)
    await this.deliverClarification(ticket, true)
  }

  private async deliverClarification(ticket: Ticket, notifyFailure: boolean): Promise<TellOutcome> {
    const { board, pool } = this.deps
    const { id, workerSessionId, clarificationDelivery } = ticket
    if (clarificationDelivery === undefined) return { ok: false, reason: 'not-awaiting-answer' }
    if (workerSessionId === undefined) {
      const grant = pool.acquire({ id, priority: ticket.priority, fromPerson: false, queue: true })
      if (!grant.ok) {
        board.update(id, (current) => ({ ...current, assignment: { status: 'queued', slot: false } }), undefined, this.now)
        return { ok: true, woken: false, queued: true }
      }
      await this.launch(id)
      const current = board.get(id)
      if (current?.status !== 'open') return { ok: false, reason: 'closed' }
      return current.clarificationDelivery === undefined ? { ok: true, woken: true } : { ok: false, reason: 'no-worker' }
    }
    const message = (ticket.plan ?? '').slice(clarificationDelivery.planOffset)
    const expired = this.questionAnswer(ticket, clarificationDelivery.thread) !== undefined &&
      ticketBudgetExhaustion(ticket, this.now) !== undefined
    const outcome: TellOutcome = expired
      ? { ok: false, reason: 'not-awaiting-answer' }
      : await this.send(ticket, workerSessionId, message, clarificationDelivery.thread)
    if (outcome.ok || board.get(id)?.status !== 'open' || this.controllers.has(id)) return outcome
    if (outcome.reason === 'not-awaiting-answer') {
      board.update(id, (current) => ({
        ...current,
        plan: (current.plan ?? '').slice(0, clarificationDelivery.planOffset),
        firstClarificationOffset: current.firstClarificationOffset === clarificationDelivery.planOffset
          ? undefined : current.firstClarificationOffset,
        clarificationDelivery: undefined,
        ...(expired ? {
          workerQuestionResultId: undefined,
          threads: current.threads.map((entry) => ({ ...entry, awaitingFollowup: undefined })),
        } : {}),
        assignment: { status: 'ended', endedAt: this.now, slot: false },
      }), undefined, this.now)
      if (expired) this.release(id)
      if (notifyFailure) this.deps.onQueuedAnswerFailed?.(id, clarificationDelivery.thread)
      return outcome
    }
    if (outcome.reason === 'unresumable') {
      const replacement = board.update(id, (current) => ({ ...current, workerSessionId: undefined }), undefined, this.now)
      return this.deliverClarification(replacement, notifyFailure)
    }
    board.update(id, (current) => ({ ...current, assignment: { status: 'ended', endedAt: this.now, slot: false } }), undefined, this.now)
    const failed = board.report(id, { kind: 'failed', text: '澄清答复未能送达：' + outcome.reason, at: this.now }, this.now)
    this.deps.onSettled?.(failed)
    if (notifyFailure) this.deps.onQueuedAnswerFailed?.(id, clarificationDelivery.thread)
    return outcome
  }
}
