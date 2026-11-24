import type { ThreadRef } from '../domain/model.ts'

/** Trusted, in-process interface for an authenticated Guest adapter; not a Remote or tool. */
export interface ExternalBot {
  readonly botId: string
  readonly source: string
  readonly instance: string
  readonly persona: string
}

export interface ExternalTicketAddress {
  readonly botId: string
  readonly ticketId: string
  readonly thread: ThreadRef
}

export interface ExternalTicketView extends ExternalTicketAddress {
  readonly revision: number
  readonly status: 'queued' | 'running' | 'suspended' | 'ended' | 'failed'
  readonly updatedAt: number
  readonly workerSessionId?: string
  readonly result?: { readonly text: string; readonly at: number }
  /**
   * Why the ticket ended badly, in the orchestrator's own words.
   *
   * The adapter needs it to tell a person what happened; without it the surface can
   * only say that the turn failed.
   */
  readonly reason?: string
}

export interface ExternalTicketStart {
  readonly idempotencyKey: string
  readonly botId: string
  readonly thread: ThreadRef
  readonly task: string
}

/**
 * One thing a person said to a Bot's own Super.
 *
 * The Bot *is* its Super; a ticket is work that Super dispatched. This is the
 * conversation itself, so it creates no ticket and spawns no worker.
 */
export interface ExternalTalk {
  readonly idempotencyKey: string
  readonly botId: string
  readonly thread: ThreadRef
  readonly text: string
  readonly sender: { readonly id: string; readonly name: string }
}

export interface ExternalTicketOperation extends ExternalTicketAddress {
  readonly idempotencyKey: string
}

export interface ExternalScheduleInput {
  readonly idempotencyKey: string
  readonly scheduleId: string
  readonly botId: string
  readonly name: string
  readonly cron: string
  readonly timezone: string
  readonly text: string
  readonly enabled: boolean
  readonly target?: { readonly ticketId: string; readonly thread: ThreadRef }
}

export interface ExternalScheduleView {
  readonly scheduleId: string
  readonly botId: string
  readonly status: 'ready' | 'error'
  readonly enabled: boolean
  readonly nextAt?: number
  readonly lastAt?: number
  readonly error?: string
}

export interface ExternalOccurrence {
  readonly occurrenceId: string
  readonly scheduleId: string
  readonly occurrenceAt: number
  readonly title: string
  readonly ticket: ExternalTicketView
  readonly created: boolean
}

export type ExternalScheduleEvent = { readonly kind: 'schedule'; readonly schedule: ExternalScheduleView }
  | { readonly kind: 'occurrence'; readonly occurrence: ExternalOccurrence }

export interface ExternalSchedules {
  setLease(input: { source: string; instance: string; ttlMs: number }): void
  upsert(input: ExternalScheduleInput): Promise<ExternalScheduleView>
  remove(input: { idempotencyKey: string; scheduleId: string; botId: string }): Promise<void>
  run(input: { idempotencyKey: string; scheduleId: string; botId: string }): Promise<ExternalOccurrence>
  get(scheduleId: string, botId: string): ExternalScheduleView | undefined
  list(): readonly ExternalScheduleView[]
  recentOccurrences(limit?: number): readonly ExternalOccurrence[]
  /** Forward, restart-safe replay; only advance after processing the whole page. */
  occurrencesAfter(cursor?: number, limit?: number): { cursor: number; items: readonly ExternalOccurrence[] }
  observe(handler: (event: ExternalScheduleEvent) => void): () => void
}

export interface ExternalTicketService {
  configureBot(input: ExternalBot): Promise<void>
  start(input: ExternalTicketStart): Promise<ExternalTicketView>
  message(input: ExternalTicketOperation & { readonly text: string }): Promise<ExternalTicketView>
  stop(input: ExternalTicketOperation): Promise<ExternalTicketView>
  get(address: ExternalTicketAddress): ExternalTicketView | undefined
  /**
   * Speak to a Bot's own Super, as the person in that thread.
   *
   * The Super answers through its own tools and the reply leaves by that
   * thread's source, the same way an IM message would.
   */
  talk(input: ExternalTalk): Promise<void>
  fromWorker(workerSessionId: string): ExternalTicketView | undefined
  observeTickets(handler: (ticket: ExternalTicketView) => void): () => void
  readonly schedules: ExternalSchedules
}
