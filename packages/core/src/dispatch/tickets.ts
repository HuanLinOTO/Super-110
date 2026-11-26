/**
 * The ticket board: the only place a ticket's state changes.
 *
 * Every mutation goes through {@link TicketBoard.update}, which increments
 * `revision` under a compare-and-set check. That is not ceremony — a watchdog,
 * a worker report and a person's message can all arrive for the same ticket in
 * the same tick, and silently losing one of them is how a working system turns
 * into a lying one.
 *
 * @module @super110/core/dispatch/tickets
 */

import type { NewTicket, Report, ThreadRef, Ticket } from '../domain/model.ts'
import { threadKey } from '../domain/model.ts'

export interface TicketFilter {
  readonly status?: Ticket['status']
  /** Only tickets following this thread. */
  readonly thread?: ThreadRef
}

/** Called after every committed mutation, so durability cannot drift. */
export type TicketChanged = (ticket: Ticket) => void

export class TicketBoard {
  private readonly tickets = new Map<string, Ticket>()
  private sequence = 0

  /**
   * @param onChanged - invoked once per committed mutation. Persistence hangs
   *   here rather than at each call site: a mutation that nobody remembered to
   *   save is the classic way a durable board silently diverges.
   */
  constructor(
    private readonly onChanged?: TicketChanged,
    private readonly botId?: string,
    private readonly remoteId?: () => string,
  ) {}

  /**
   * Forget every ticket.
   *
   * A reset is not "some of this work ended", it is "this conversation never
   * happened". Doing it one ticket at a time would leave the caller to
   * remember which ones it had already dropped.
   *
   * @returns the ids that were removed, so the caller can make it durable.
   */
  clear(): string[] {
    const ids = [...this.tickets.keys()]
    this.tickets.clear()
    return ids
  }

  /** Monotonic id source; the prefix keeps ids readable in a log. */
  nextId(): string {
    if (this.remoteId !== undefined) return this.remoteId()
    this.sequence += 1
    return `tk-${this.sequence}`
  }

  /**
   * Record a new ticket.
   *
   * @param input - the ticket minus the fields the board assigns.
   * @param now - clock injection point, so tests are not time-dependent.
   */
  create(input: NewTicket, now = Date.now()): Ticket {
    if (this.tickets.has(input.id)) throw new Error(`super110: ticket "${input.id}" already exists`)
    const ticket: Ticket = {
      ...input,
      ...(this.botId === undefined ? {} : { botId: this.botId }),
      reports: input.reports ?? [],
      revision: 1,
      heartbeatAt: input.heartbeatAt ?? now,
      createdAt: now,
      updatedAt: now,
    }
    this.tickets.set(ticket.id, ticket)
    this.onChanged?.(ticket)
    return ticket
  }

  get(id: string): Ticket | undefined {
    return this.tickets.get(id)
  }

  list(filter: TicketFilter = {}): Ticket[] {
    const key = filter.thread === undefined ? undefined : threadKey(filter.thread)
    return [...this.tickets.values()]
      .filter((ticket) => (filter.status === undefined ? true : ticket.status === filter.status))
      .filter((ticket) =>
        key === undefined ? true : ticket.threads.some((entry) => entry.key === key),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * The newest open ticket of a thread whose last report is a result.
   *
   * This is the ticket a conclusion just delivered: work came back, the people
   * who asked were told, and nothing waits on it any more. Newest only — one
   * message delivers one piece of work, and closing a second ticket here would
   * claim something nobody said.
   *
   * @param thread - the conversation that just received a conclusion.
   */
  delivered(thread: ThreadRef): Ticket | undefined {
    return this.replyCandidates(thread).find((ticket) => ticket.reports.at(-1)?.kind === 'ready')
  }

  replyCandidates(thread: ThreadRef, includeFailed = false, linkedWorker?: string): Ticket[] {
    const key = threadKey(thread)
    return [...this.tickets.values()]
      .filter((ticket) => {
        if (ticket.status !== 'open' || ticket.clarificationDelivery !== undefined) return false
        const kind = ticket.reports.at(-1)?.kind
        const terminal = kind === 'ready' || (includeFailed && kind === 'failed')
        if (!terminal && kind !== 'blocked') return false
        const linked = terminal && linkedWorker !== undefined && linkedWorker === ticket.workerSessionId
        return ticket.threads.some((entry) => !entry.contextOnly && entry.key === key &&
          (linked || entry.thread.replyToMessageId === thread.replyToMessageId))
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  expectFollowup(thread: ThreadRef, delivered: { id: string; question: Report; resultId?: string }): void {
    const key = threadKey(thread)
    const ticket = this.tickets.get(delivered.id)
    if (ticket?.status !== 'open') return
    this.update(ticket.id, (current) => ({
      ...current,
      ...(delivered.resultId === undefined ? {} : { workerQuestionResultId: delivered.resultId }),
      threads: current.threads.map((entry) =>
        !entry.contextOnly && entry.key === key && entry.thread.replyToMessageId === thread.replyToMessageId
          ? {
              ...entry,
              awaitingFollowup: delivered.question,
              ...(thread.replyToMessageId === undefined ? { clarificationSequence: (entry.clarificationSequence ?? 0) + 1 } : {}),
            }
          : entry),
    }))
  }

  awaitsFollowup(id: string, thread?: ThreadRef): boolean {
    const ticket = this.tickets.get(id)
    if (ticket?.status !== 'open') return false
    if (thread === undefined) return ticket.threads.some((entry) => entry.awaitingFollowup)
    return this.followupQuestion(id, thread) !== undefined
  }

  followupQuestion(id: string, thread: ThreadRef): Report | undefined {
    const ticket = this.tickets.get(id)
    if (ticket?.status !== 'open') return undefined
    const key = threadKey(thread)
    return ticket.threads.find((entry) => entry.key === key && entry.awaitingFollowup !== undefined &&
      (thread.replyToMessageId === undefined
        ? entry.thread.replyToMessageId === undefined
        : entry.thread.replyToMessageId !== undefined && entry.thread.replyToMessageId !== thread.replyToMessageId))?.awaitingFollowup
  }

  hasReplyClaim(id: string, thread: ThreadRef): boolean {
    if (thread.replyToMessageId === undefined) return false
    const key = threadKey(thread)
    const matches = (candidate: ThreadRef) => threadKey(candidate) === key && candidate.replyToMessageId === thread.replyToMessageId
    return [...this.tickets.values()].some((ticket) => ticket.id !== id && ticket.status === 'open' && (
      (ticket.clarificationDelivery !== undefined && matches(ticket.clarificationDelivery.thread)) ||
      ticket.threads.some((entry) => !entry.contextOnly && matches(entry.thread))
    ))
  }

  acceptFollowup(id: string): void {
    const ticket = this.tickets.get(id)
    if (ticket?.status !== 'open' || ticket.clarificationDelivery === undefined) return
    const { thread } = ticket.clarificationDelivery
    const key = threadKey(thread)
    this.update(id, (current) => ({
      ...current,
      clarificationDelivery: undefined,
      workerQuestionAnswerCommandId: current.workerQuestionResultId !== undefined &&
        current.workerQuestionResultId === current.workerResultId ? thread.replyToMessageId : undefined,
      threads: current.threads.map((entry) =>
        entry.key === key && entry.awaitingFollowup ? { ...entry, thread, awaitingFollowup: undefined } : entry),
    }))
  }

  /** Ids of open tickets following a thread, which is what fans a message out. */
  followers(thread: ThreadRef): string[] {
    const key = threadKey(thread)
    return [...this.tickets.values()]
      .filter((ticket) => ticket.status === 'open' && ticket.threads.some((entry) => entry.key === key))
      .map((ticket) => ticket.id)
  }

  /**
   * The open ticket whose worker is this session.
   *
   * A worker knows one thing about itself — its own session id — and this is the
   * only place that id is mapped back onto a ticket. Newest wins when a retried
   * ticket reused an id: the live worker is the one that just started.
   *
   * @param sessionId - the worker's session id.
   * @returns the ticket, or undefined when this session is nobody's worker.
   */
  ofWorker(sessionId: string): Ticket | undefined {
    return [...this.tickets.values()]
      .filter((ticket) => ticket.status === 'open' && ticket.workerSessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  }

  /**
   * Apply one mutation.
   *
   * @param id - ticket id.
   * @param mutate - pure-ish transformer; it must not mutate the input.
   * @param expectedRevision - when given, the update is rejected unless the live
   *   revision still matches, which is how a stale writer is caught.
   * @param now - clock injection point.
   * @returns the new ticket.
   */
  update(id: string, mutate: (ticket: Ticket) => Ticket, expectedRevision?: number, now = Date.now()): Ticket {
    const current = this.tickets.get(id)
    if (!current) throw new Error(`super110: ticket "${id}" does not exist`)
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new Error(
        `super110: ticket "${id}" moved from revision ${expectedRevision} to ${current.revision}`,
      )
    }
    const next: Ticket = { ...mutate(current), revision: current.revision + 1, updatedAt: now }
    this.tickets.set(id, next)
    this.onChanged?.(next)
    return next
  }

  /** Append one worker report. */
  report(id: string, report: Report, now = Date.now()): Ticket {
    return this.update(
      id,
      (ticket) => ({ ...ticket, reports: [...ticket.reports, report], heartbeatAt: report.at }),
      undefined,
      now,
    )
  }

  /** Mark liveness without changing anything else. */
  touch(id: string, now = Date.now()): Ticket {
    return this.update(id, (ticket) => ({ ...ticket, heartbeatAt: now }), undefined, now)
  }

  /**
   * End a ticket. Ending twice is a no-op rather than an error.
   *
   * `by` is read off the stored shape rather than restated here: the two
   * spellings had to be kept in step by hand, and the store's schema is the
   * one that actually rejects an unknown value.
   */
  end(id: string, by: NonNullable<Ticket['ended']>['by'], reason: string, now = Date.now()): Ticket {
    const current = this.tickets.get(id)
    if (!current) throw new Error(`super110: ticket "${id}" does not exist`)
    if (current.status === 'ended') return current
    return this.update(
      id,
      (ticket) => ({ ...ticket, status: 'ended', ended: { at: now, by, reason } }),
      undefined,
      now,
    )
  }

  /**
   * Restore a board from storage without bumping sequence past what was stored.
   *
   * Deliberately silent on {@link TicketChanged}: replaying restored tickets
   * back into the medium would rewrite every record on every boot.
   */
  hydrate(tickets: readonly Ticket[]): void {
    this.tickets.clear()
    for (const ticket of tickets) {
      this.tickets.set(ticket.id, ticket)
      const numeric = Number(ticket.id.replace(/^tk-/, ''))
      if (Number.isFinite(numeric) && numeric > this.sequence) this.sequence = numeric
    }
  }

  /** Everything, for persistence. */
  snapshot(): Ticket[] {
    return [...this.tickets.values()]
  }
}
