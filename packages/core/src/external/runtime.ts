import { join } from 'node:path'
import { threadKey, threadRefSchema, type ThreadRef, type Ticket } from '../domain/model.ts'
import type { TicketBoard } from '../dispatch/tickets.ts'
import type { Dispatcher } from '../dispatch/dispatcher.ts'
import type { ExternalBot, ExternalTalk, ExternalTicketAddress, ExternalTicketOperation, ExternalTicketService, ExternalTicketStart, ExternalTicketView } from './contract.ts'
import { ExternalScheduleRuntime } from './schedule.ts'
import { externalId, ExternalStore } from './store.ts'

interface Options {
  readonly stateDir: string
  readonly board: TicketBoard
  readonly dispatcher: Dispatcher
  readonly isSourceLive: (source: string, instance: string) => boolean
  readonly onFault: (error: unknown) => void
  /**
   * Called when an approved Bot's persona actually changes.
   *
   * The persona is a prompt section of that Bot's resident Super, so the
   * deployment has to drop the live one for the change to be read at all.
   */
  readonly onBotConfigured?: (botId: string) => void
  /**
   * Hand one person's words to that Bot's own Super.
   *
   * The runtime owns durable tickets; the conversation with a Bot is not one,
   * so it is passed straight to whatever can reach the Super.
   */
  readonly talk?: (input: { botId: string; thread: ThreadRef; text: string; sender: { id: string; name: string } }) => Promise<void>
  readonly now?: () => number
  readonly monotonic?: () => number
}

export function checkedUuid(value: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) throw new Error('invalid runtime identifier')
  return value
}

export function checkedKey(value: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/.test(value)) throw new Error('invalid idempotency key')
  return value
}

export function checkedText(value: string, max: number, blank = false): string {
  if (typeof value !== 'string' || value.length > max || (!blank && value.trim() === '')) throw new Error('invalid runtime text')
  return value
}

function checkedThread(input: ThreadRef): ThreadRef {
  const thread = threadRefSchema.parse(input)
  if (thread.source !== 'nearbot' || thread.channel !== 'private') throw new Error('unsupported external source')
  if (thread.channelName !== undefined) checkedText(thread.channelName, 200, true)
  checkedUuid(thread.instance)
  checkedUuid(thread.channelId)
  return thread
}

export function viewOf(ticket: Ticket): ExternalTicketView {
  const info = ticket.external
  const thread = ticket.threads[0]?.thread
  if (info === undefined || thread === undefined) throw new Error('not an external ticket')
  const last = ticket.reports.at(-1)
  const status = ticket.status === 'ended' ? 'ended'
    : ticket.assignment?.status === 'running' ? last?.kind === 'blocked' && last.at >= (ticket.assignment.startedAt ?? 0) ? 'suspended' : 'running'
    : info.interrupted === true || last?.kind === 'failed' || last?.kind === 'dropped' ? 'failed'
    : ticket.assignment === undefined || ticket.assignment.status === 'queued' ? 'queued' : 'suspended'
  return {
    ticketId: ticket.id,
    botId: info.botId,
    thread: { ...thread },
    status,
    revision: ticket.revision,
    updatedAt: ticket.updatedAt,
    ...(ticket.workerSessionId === undefined ? {} : { workerSessionId: ticket.workerSessionId }),
    ...(info.result === undefined ? {} : { result: { ...info.result } }),
    ...(last?.kind === 'failed' || last?.kind === 'dropped' ? { reason: last.text } : {}),
  }
}

/** Lifecycle managed by the Orchestrator. Product actions and SQLite writes precede worker activation. */
export class ExternalRuntime implements ExternalTicketService {
  readonly schedules: ExternalScheduleRuntime
  private data: ExternalStore | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private closing = false
  private driveWork: Promise<void> | undefined
  private driveRequested = false
  private readonly leases = new Map<string, { until: number; controller: AbortController }>()
  private readonly stopping = new Map<string, Promise<void>>()
  private readonly workerTickets = new Map<string, string>()
  private readonly ticketSignals = new Map<string, AbortController>()
  private readonly observers = new Set<(ticket: ExternalTicketView) => void>()
  private readonly talks = new Map<string, Promise<void>>()

  constructor(private readonly options: Options) {
    this.schedules = new ExternalScheduleRuntime(this)
  }

  get now(): number { return this.options.now?.() ?? Date.now() }
  get store(): ExternalStore {
    if (this.data === undefined || this.closing) throw new Error('external runtime not ready')
    return this.data
  }

  open(): void {
    if (this.closing) throw new Error('external runtime is stopping')
    if (this.data === undefined) this.data = new ExternalStore(join(this.options.stateDir, 'external-runtime.sqlite'))
  }

  startClock(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => { void this.drive() }, 1000)
    this.timer.unref()
    void this.drive()
  }

  /** A restart may never auto-repeat a turn already handed to DSH. Queued work has not been activated. */
  recover(): void {
    for (const ticket of this.store.tickets()) {
      this.adopt(ticket)
      if (ticket.status === 'ended') continue
      const pending = this.store.head(ticket.id)
      if (ticket.assignment?.status === 'running' || pending?.state === 'sending') {
        this.interrupted(ticket.id)
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true
    for (const lease of this.leases.values()) lease.controller.abort()
    this.leases.clear()
    for (const ticket of this.ticketSignals.values()) ticket.abort()
    this.ticketSignals.clear()
    clearInterval(this.timer)
    await this.driveWork?.catch(() => undefined)
    await Promise.allSettled(this.stopping.values())
  }

  disposeStore(): void {
    this.data?.close()
    this.data = undefined
  }

  /** Runs before the in-memory board's publication hook. */
  persist(ticket: Ticket): void {
    if (ticket.external !== undefined) {
      if (this.data === undefined) throw new Error('external ticket state is unavailable')
      if (ticket.external.interrupted === true && ticket.assignment?.status === 'ended') this.data.interrupt(ticket)
      else this.data.putTicket(ticket)
    }
  }

  changed(ticket: Ticket): void {
    if (ticket.external === undefined) {
      // The Super may dispatch work out of its own conversation. That ticket carries no
      // adapter reservation — nobody called start() for it — but it is still work done for
      // the Bot this conversation is with, and an adapter that never hears about it cannot
      // file it as a Session. Nothing durable changes here: the same view shape is folded
      // from the ticket itself.
      const bot = this.botForThread(ticket.threads[0]?.thread)
      if (bot === undefined) return
      const view = this.dispatchedView(ticket, bot.botId)
      for (const observer of [...this.observers]) {
        try { observer(view) } catch { /* observers cannot veto a durable mutation */ }
      }
      return
    }
    if (ticket.status === 'ended' || viewOf(ticket).status === 'failed') this.cancelCapabilities(ticket.id)
    for (const observer of [...this.observers]) {
      try { observer(viewOf(ticket)) } catch { /* observers cannot veto a durable mutation */ }
    }
  }

  /**
   * Speak to a Bot's Super.
   *
   * Nothing durable is written: this is a conversation, not a job. The same
   * idempotency key is folded while it is in flight so an adapter retry cannot
   * make the Super hear one sentence twice.
   */
  async talk(input: ExternalTalk): Promise<void> {
    if (this.closing) throw new Error('external runtime is stopping')
    const key = checkedKey(input.idempotencyKey)
    checkedUuid(input.botId)
    const thread = checkedThread(input.thread)
    const text = checkedText(input.text, 24_000)
    const sender = { id: checkedText(input.sender?.id ?? '', 160), name: checkedText(input.sender?.name ?? '', 160) }
    const handler = this.options.talk
    if (handler === undefined) throw new Error('external runtime has no Super to talk to')
    const inflight = this.talks.get(key)
    if (inflight !== undefined) { await inflight; return }
    const work = handler({ botId: input.botId, thread, text, sender })
    this.talks.set(key, work)
    try { await work } finally { this.talks.delete(key) }
  }

  setLease({ source, instance, ttlMs }: { source: string; instance: string; ttlMs: number }): void {
    // Revocation must also work during Source unmount or startup failure.
    checkedUuid(instance)
    if (source !== 'nearbot' || !Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > 30_000) throw new Error('invalid external lease')
    const scope = source + '/' + instance
    const previous = this.leases.get(scope)
    if (ttlMs === 0) {
      this.leases.delete(scope)
      previous?.controller.abort()
      return
    }
    if (this.closing || !this.options.isSourceLive(source, instance)) throw new Error('external source is not live')
    const now = this.monotonic
    const controller = previous !== undefined && previous.until > now ? previous.controller : new AbortController()
    if (previous?.controller !== controller) previous?.controller.abort()
    this.leases.set(scope, { until: now + ttlMs, controller })
    void this.drive()
  }

  get monotonic(): number { return this.options.monotonic?.() ?? performance.now() }

  leaseRemaining(source: string, instance: string): number {
    return this.closing || !this.options.isSourceLive(source, instance) ? 0
      : Math.max(0, (this.leases.get(source + '/' + instance)?.until ?? 0) - this.monotonic)
  }

  ticketSignal(ticketId: string): AbortSignal {
    const ticket = this.options.board.get(ticketId)
    if (ticket?.status !== 'open' || !this.mayLaunch(ticket)) throw new Error('Guest ticket is not authorized')
    let controller = this.ticketSignals.get(ticketId)
    if (controller === undefined) {
      controller = new AbortController()
      this.ticketSignals.set(ticketId, controller)
    }
    return controller.signal
  }

  private cancelCapabilities(ticketId: string): void {
    this.ticketSignals.get(ticketId)?.abort()
    this.ticketSignals.delete(ticketId)
  }

  leaseIdentity(thread: ThreadRef): AbortSignal {
    const lease = this.leases.get(thread.source + '/' + thread.instance)
    if (lease === undefined || this.leaseRemaining(thread.source, thread.instance) <= 0) throw new Error('Guest authorization lease unavailable')
    return lease.controller.signal
  }

  leaseSignal(thread: ThreadRef, limit: number): AbortSignal {
    const lease = this.leases.get(thread.source + '/' + thread.instance)
    const remain = this.leaseRemaining(thread.source, thread.instance)
    if (lease === undefined || remain <= 0 || limit <= 0) throw new Error('Guest authorization lease unavailable')
    return AbortSignal.any([lease.controller.signal, AbortSignal.timeout(Math.max(1, Math.floor(Math.min(remain, limit, 10_000))))])
  }

  mayLaunch(ticket: Ticket): boolean {
    if (ticket.external === undefined) return true
    const thread = ticket.threads[0]?.thread
    return thread !== undefined && this.data !== undefined && !this.closing
      && !this.data.stopping(ticket.id) && this.leaseRemaining(thread.source, thread.instance) > 0
  }

  requireLease(bot: ExternalBot): void {
    if (this.leaseRemaining(bot.source, bot.instance) <= 0) throw new Error('external authorization lease unavailable')
  }

  bot(botId: string): ExternalBot {
    const bot = this.store.bot(checkedUuid(botId))
    if (bot === undefined) throw new Error('unknown external bot')
    return bot
  }

  async configureBot(input: ExternalBot): Promise<void> {
    const id = checkedUuid(input.botId)
    if (input.source !== 'nearbot') throw new Error('unsupported external source')
    checkedUuid(input.instance)
    const bot = { botId: id, source: input.source, instance: input.instance, persona: checkedText(input.persona, 8000, true) }
    this.requireLease(bot)
    const current = this.store.bot(id)
    if (current !== undefined && (current.source !== bot.source || current.instance !== bot.instance)) throw new Error('bot source is immutable')
    if (current?.persona === bot.persona) return
    this.store.putBot(bot)
    // Only an update displaces a Super: the first approval has no session yet.
    if (current !== undefined) this.options.onBotConfigured?.(bot.botId)
  }

  async start(input: ExternalTicketStart): Promise<ExternalTicketView> {
    const key = 'product:' + checkedKey(input.idempotencyKey)
    const bot = this.bot(input.botId)
    const thread = this.thread(bot, input.thread)
    const task = checkedText(input.task, 24_000)
    let created: Ticket | undefined
    const { value: ticketId } = this.store.once(key, ['start', bot.botId, threadKey(thread), task], () => this.requireLease(bot), () => {
      created = this.reserveTicket(bot, thread, task, key)
      return created.id
    })
    if (created !== undefined) this.publishReservation(created)
    void this.drive()
    return viewOf(this.ticket({ botId: bot.botId, ticketId, thread }))
  }

  async message(input: ExternalTicketOperation & { readonly text: string }): Promise<ExternalTicketView> {
    const key = 'product:' + checkedKey(input.idempotencyKey)
    const ticket = this.ticket(input)
    const text = checkedText(input.text, 24_000)
    this.store.once(key, ['message', ticket.id, text], () => {
      this.requireLease(this.bot(input.botId))
      if (ticket.status !== 'open' || this.store.stopping(ticket.id)) throw new Error('external ticket is closed')
    }, () => {
      this.store.queue(key, ticket.id, text)
      return ticket.id
    })
    void this.drive()
    return viewOf(this.ticket(input))
  }

  async stop(input: ExternalTicketOperation): Promise<ExternalTicketView> {
    const ticket = this.ticket(input)
    const key = 'product:' + checkedKey(input.idempotencyKey)
    // Persist the STOP intent before async disposal; a repeated stop can safely finish it.
    this.store.once(key, ['stop', ticket.id], () => {}, () => {
      this.store.setStopping(ticket.id)
      return ticket.id
    })
    this.cancelCapabilities(ticket.id)
    if (this.options.board.get(ticket.id)?.status === 'open') await this.applyStop(ticket.id)
    else this.store.finishStop(ticket.id)
    return viewOf(this.ticket(input))
  }

  private async applyStop(ticketId: string): Promise<void> {
    const inFlight = this.stopping.get(ticketId)
    if (inFlight !== undefined) return inFlight
    const work = Promise.resolve().then(async () => {
      if (this.options.board.get(ticketId)?.status === 'open') {
        await this.options.dispatcher.cancel(ticketId, 'stopped by the user', true)
      }
      this.data?.finishStop(ticketId)
    }).finally(() => { this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, work)
    return work
  }

  get(input: ExternalTicketAddress): ExternalTicketView | undefined {
    try { return viewOf(this.ticket(input)) } catch { return undefined }
  }

  /** The Bot a thread belongs to: one adapter instance serves exactly one Bot here. */
  private botForThread(thread: ThreadRef | undefined): ExternalBot | undefined {
    if (thread === undefined) return undefined
    return this.store.bots().find(bot => bot.source === thread.source && bot.instance === thread.instance)
  }

  /**
   * The adapter's view of a ticket the Super dispatched for this Bot.
   *
   * Same shape as {@link viewOf}, folded from the ticket instead of an adapter
   * reservation, so an observer cannot tell the two apart by accident.
   */
  private dispatchedView(ticket: Ticket, botId: string): ExternalTicketView {
    const thread = ticket.threads[0]?.thread
    if (thread === undefined) throw new Error('ticket has no thread')
    const last = ticket.reports.at(-1)
    const ready = [...ticket.reports].reverse().find(report => report.kind === 'ready')
    const status = ticket.status === 'ended' ? 'ended'
      : ticket.assignment?.status === 'running' ? last?.kind === 'blocked' && last.at >= (ticket.assignment.startedAt ?? 0) ? 'suspended' : 'running'
      : last?.kind === 'failed' || last?.kind === 'dropped' ? 'failed'
      : ticket.assignment === undefined || ticket.assignment.status === 'queued' ? 'queued' : 'suspended'
    return {
      ticketId: ticket.id,
      botId,
      thread: { ...thread },
      status,
      revision: ticket.revision,
      updatedAt: ticket.updatedAt,
      ...(ticket.workerSessionId === undefined ? {} : { workerSessionId: ticket.workerSessionId }),
      ...(ready === undefined ? {} : { result: { text: ready.text, at: ready.at } }),
      ...(last?.kind === 'failed' || last?.kind === 'dropped' ? { reason: last.text } : {}),
    }
  }

  fromWorker(workerSessionId: string): ExternalTicketView | undefined {
    const ticket = this.boundWorker(workerSessionId)
    return ticket?.status === 'running' || (ticket?.status === 'suspended' && this.workerTicket(workerSessionId)?.assignment?.status === 'running')
      ? ticket : undefined
  }

  /** An approval may outlive the turn that proposed it, never the open ticket or its live lease. */
  boundWorker(workerSessionId: string): ExternalTicketView | undefined {
    const ticket = this.workerTicket(workerSessionId)
    if (ticket?.status !== 'open' || !this.mayLaunch(ticket)) return undefined
    const view = viewOf(ticket)
    return view.status === 'running' || view.status === 'suspended' ? view : undefined
  }

  /** Also matches a cold, completed worker for strict scope setup before continuation. */
  workerTicket(workerSessionId: string): Ticket | undefined {
    const ticketId = this.workerTickets.get(workerSessionId)
    return ticketId === undefined ? undefined : this.options.board.get(ticketId)
  }

  observeTickets(handler: (ticket: ExternalTicketView) => void): () => void {
    this.observers.add(handler)
    return () => { this.observers.delete(handler) }
  }

  thread(bot: ExternalBot, input: ThreadRef): ThreadRef {
    const thread = checkedThread(input)
    if (thread.source !== bot.source || thread.instance !== bot.instance) throw new Error('wrong external source')
    return thread
  }

  ticket(input: ExternalTicketAddress): Ticket {
    const thread = checkedThread(input.thread)
    const ticket = this.options.board.get(checkedUuid(input.ticketId))
    if (ticket?.external?.botId !== checkedUuid(input.botId) || ticket.threads[0]?.key !== threadKey(thread)) {
      throw new Error('unknown external ticket')
    }
    return ticket
  }

  /** Called exclusively inside a transaction, before the ticket may enter the dispatcher. */
  reserveTicket(bot: ExternalBot, thread: ThreadRef, task: string, key: string): Ticket {
    const now = this.now
    const id = externalId('ticket', bot.source, bot.instance, bot.botId, thread.channelId)
    const ticket: Ticket = {
      id, goal: task, plan: task, status: 'open', priority: 'normal', revision: 1,
      assignment: { status: 'queued', slot: false }, budget: { maxTurns: 30, wallMs: 600_000 },
      threads: [{ key: threadKey(thread), thread }], originTriggerId: key,
      workerSessionId: externalId('worker', id),
      external: { botId: bot.botId, persona: bot.persona },
      createdAt: now, updatedAt: now, heartbeatAt: now, reports: [],
    }
    this.store.insertTicket(ticket)
    return ticket
  }

  publishReservation(ticket: Ticket): void {
    this.adopt(ticket)
    this.changed(ticket)
  }

  private adopt(ticket: Ticket): void {
    if (ticket.workerSessionId === undefined || this.workerTickets.has(ticket.workerSessionId)) throw new Error('invalid external Worker identity')
    this.options.board.adopt(ticket)
    this.workerTickets.set(ticket.workerSessionId, ticket.id)
  }

  fault(error: unknown): void { this.options.onFault(error) }

  drive(): Promise<void> {
    if (this.closing || this.timer === undefined) return Promise.resolve()
    this.driveRequested = true
    return this.driveWork ??= Promise.resolve().then(async () => {
      try {
        while (!this.closing && this.driveRequested) {
          this.driveRequested = false
          try { await this.sweep() } catch (error) { this.fault(error) }
        }
      } finally { this.driveWork = undefined }
    })
  }

  private async sweep(): Promise<void> {
    const { board, dispatcher } = this.options
    for (const id of this.store.stopIntents()) {
      if (this.closing) return
      if (board.get(id)?.status === 'open') await this.applyStop(id)
      else this.store.finishStop(id)
    }
    if (this.closing) return
    this.schedules.tick()
    for (const ticket of board.list({ status: 'open' })) {
      if (this.closing) return
      if (ticket.external === undefined || !this.mayLaunch(ticket) || this.store.stopping(ticket.id)) continue
      if (ticket.assignment?.status === 'queued') {
        await dispatcher.retry(ticket.id, 'external work admitted', true)
        continue
      }
      if (dispatcher.signalOf(ticket.id) !== undefined) continue
      const pending = this.store.head(ticket.id)
      if (pending === undefined || pending.state === 'sending') continue
      this.store.sending(pending.key)
      const outcome = await dispatcher.tell(ticket.id, pending.text, pending.key)
      if (this.closing) return
      if (outcome.ok || outcome.reason === 'closed') this.store.finishMessage(pending.key)
      else if (outcome.reason === 'no-slot') this.store.retry(pending.key)
      else this.interrupted(ticket.id)
    }
  }

  private interrupted(ticketId: string): void {
    this.options.board.update(ticketId, ticket => {
      const info = ticket.external
      if (info === undefined) throw new Error('not an external ticket')
      return {
        ...ticket,
        external: { botId: info.botId, persona: info.persona, interrupted: true },
        assignment: { status: 'ended', slot: false, endedAt: this.now },
      }
    }, undefined, this.now)
  }
}
