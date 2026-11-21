import { Cron } from '@deepseek-ai/dsh-util-time'
import { threadKey, type ThreadRef, type Ticket } from '../domain/model.ts'
import type { ExternalOccurrence, ExternalScheduleEvent, ExternalScheduleInput, ExternalSchedules, ExternalScheduleView } from './contract.ts'
import { checkedKey, checkedText, checkedUuid, viewOf, type ExternalRuntime } from './runtime.ts'
import { externalId, type StoredSchedule } from './store.ts'

function ruleFor(expression: string, zone: string): Cron {
  const parsed = Cron.parse(checkedText(expression, 200), checkedText(zone, 100))
  if (parsed.kind !== 'accepted') throw new Error('invalid cron expression or timezone')
  return parsed.rule
}

function projection(s: StoredSchedule): ExternalScheduleView {
  const { scheduleId, botId, status, enabled, nextAt, lastAt, error } = s
  return { scheduleId, botId, status, enabled,
    ...(nextAt === undefined ? {} : { nextAt }), ...(lastAt === undefined ? {} : { lastAt }),
    ...(error === undefined ? {} : { error }),
  }
}

/** One Guest clock; the DSH calendar owns timezone, DST and latest-due semantics. */
export class ExternalScheduleRuntime implements ExternalSchedules {
  private readonly observers = new Set<(event: ExternalScheduleEvent) => void>()
  constructor(private readonly runtime: ExternalRuntime) {}

  setLease(input: { source: string; instance: string; ttlMs: number }): void { this.runtime.setLease(input) }

  async upsert(input: ExternalScheduleInput): Promise<ExternalScheduleView> {
    const scheduleId = checkedUuid(input.scheduleId)
    const bot = this.runtime.bot(input.botId)
    const rule = ruleFor(input.cron, input.timezone)
    const name = checkedText(input.name, 200)
    const text = checkedText(input.text, 24_000)
    if (typeof input.enabled !== 'boolean') throw new Error('invalid schedule enabled flag')
    const target = input.target === undefined ? undefined : {
      ticketId: checkedUuid(input.target.ticketId), thread: this.runtime.thread(bot, input.target.thread),
    }
    const { value } = this.runtime.store.once('product:' + checkedKey(input.idempotencyKey), [
      'schedule.upsert', scheduleId, bot.botId, name, rule.expression, rule.timeZone, text, input.enabled,
      target?.ticketId, target === undefined ? undefined : threadKey(target.thread),
    ], () => this.runtime.requireLease(bot), () => {
      const existing = this.runtime.store.schedule(scheduleId)
      if (existing !== undefined && existing.botId !== bot.botId) throw new Error('unknown external schedule')
      if (target !== undefined) this.availableTarget(bot.botId, target)
      const preserve = existing?.enabled === true && existing.status === 'ready'
        && existing.cron === rule.expression && existing.timezone === rule.timeZone
      const next = input.enabled ? (preserve && existing.nextAt !== undefined
        ? new Date(existing.nextAt).toISOString() : rule.next(this.runtime.now)) : undefined
      if (input.enabled && next === undefined) throw new Error('cron has no future occurrence')
      const schedule: StoredSchedule = {
        scheduleId, botId: bot.botId, name, text, enabled: input.enabled,
        cron: rule.expression, timezone: rule.timeZone, status: 'ready',
        ...(next === undefined ? {} : { nextAt: Date.parse(next) }),
        ...(existing?.lastAt === undefined ? {} : { lastAt: existing.lastAt }),
        ...(target === undefined ? {} : { target }),
      }
      this.runtime.store.putSchedule(schedule)
      return projection(schedule)
    })
    return this.get(scheduleId, bot.botId) ?? value
  }

  async remove(input: { idempotencyKey: string; scheduleId: string; botId: string }): Promise<void> {
    const bot = this.runtime.bot(input.botId)
    const id = checkedUuid(input.scheduleId)
    this.runtime.store.once('product:' + checkedKey(input.idempotencyKey), ['schedule.remove', id, bot.botId], () => {}, () => {
      const existing = this.runtime.store.schedule(id)
      if (existing !== undefined && existing.botId !== bot.botId) throw new Error('unknown external schedule')
      this.runtime.store.removeSchedule(id)
      return true
    })
  }

  async run(input: { idempotencyKey: string; scheduleId: string; botId: string }): Promise<ExternalOccurrence> {
    const id = checkedUuid(input.scheduleId)
    const bot = this.runtime.bot(input.botId)
    const key = 'product:' + checkedKey(input.idempotencyKey)
    const { value, replay } = this.runtime.store.once(key, ['schedule.run', id, bot.botId], () => this.runtime.requireLease(bot), () => {
      const schedule = this.runtime.store.schedule(id)
      if (schedule === undefined || schedule.botId !== bot.botId || !schedule.enabled || schedule.status !== 'ready') {
        throw new Error('external schedule not ready')
      }
      return this.reserve(schedule, key, this.runtime.now)
    })
    if (!replay) this.publish(value)
    void this.runtime.drive()
    return value
  }

  get(scheduleId: string, botId: string): ExternalScheduleView | undefined {
    const row = this.runtime.store.schedule(checkedUuid(scheduleId))
    return row?.botId === checkedUuid(botId) ? projection(row) : undefined
  }

  list(): readonly ExternalScheduleView[] { return this.runtime.store.schedules().map(projection) }
  recentOccurrences(limit = 50): readonly ExternalOccurrence[] { return this.runtime.store.recentOccurrences(pageSize(limit)) }

  occurrencesAfter(cursor = 0, limit = 50): { cursor: number; items: readonly ExternalOccurrence[] } {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('invalid occurrence cursor')
    return this.runtime.store.occurrencesAfter(cursor, pageSize(limit))
  }

  observe(handler: (event: ExternalScheduleEvent) => void): () => void {
    this.observers.add(handler)
    return () => { this.observers.delete(handler) }
  }

  tick(): void {
    const now = this.runtime.now
    for (const s of this.runtime.store.schedules()) {
      if (!s.enabled || s.status !== 'ready' || s.nextAt === undefined || s.nextAt > now) continue
      const bot = this.runtime.bot(s.botId)
      if (this.runtime.leaseRemaining(bot.source, bot.instance) <= 0) continue
      const due = ruleFor(s.cron, s.timezone).resolve(new Date(s.nextAt).toISOString(), now)
      const occurrenceAt = Date.parse(due.occurrenceAt)
      const key = 'cron:' + s.scheduleId + ':' + String(occurrenceAt)
      const nextAt = due.nextScheduledAt === undefined ? undefined : Date.parse(due.nextScheduledAt)
      if (s.target !== undefined && this.target(s.botId, s.target) === undefined) {
        const next: StoredSchedule = { ...s, status: 'error', error: 'target session is unavailable' }
        delete (next as { nextAt?: number }).nextAt
        this.runtime.store.putSchedule(next)
        this.emit({ kind: 'schedule', schedule: projection(next) })
        continue
      }
      try {
        const { value, replay } = this.runtime.store.once(key, ['schedule.due', s.scheduleId, s.botId, occurrenceAt],
          () => this.runtime.requireLease(bot), () => this.reserve(s, key, occurrenceAt, { nextAt }))
        if (!replay) this.publish(value)
      } catch (error) {
        // A full target queue is backpressure. Do not consume or reroute this occurrence.
        this.runtime.fault(error)
      }
    }
  }

  private target(botId: string, target: { ticketId: string; thread: ThreadRef }): Ticket | undefined {
    try {
      const ticket = this.runtime.ticket({ botId, ...target })
      return ticket.status === 'open' && !this.runtime.store.stopping(ticket.id) ? ticket : undefined
    } catch { return undefined }
  }

  private availableTarget(botId: string, target: { ticketId: string; thread: ThreadRef }): Ticket {
    const ticket = this.target(botId, target)
    if (ticket === undefined) throw new Error('target session is unavailable')
    return ticket
  }

  private reserve(s: StoredSchedule, key: string, occurrenceAt: number, automatic?: { nextAt: number | undefined }): ExternalOccurrence {
    const occurrenceId = externalId('occurrence', s.botId, s.scheduleId, key)
    let ticket: Ticket
    if (s.target !== undefined) {
      ticket = this.availableTarget(s.botId, s.target)
      this.runtime.store.queue(key, ticket.id, s.text)
    } else {
      const bot = this.runtime.bot(s.botId)
      ticket = this.runtime.reserveTicket(bot, { source: bot.source, instance: bot.instance, channel: 'private', channelId: occurrenceId }, s.text, key)
    }
    const occurrence: ExternalOccurrence = { occurrenceId, scheduleId: s.scheduleId, occurrenceAt, title: s.name, ticket: viewOf(ticket), created: s.target === undefined }
    this.runtime.store.addOccurrence(occurrence)
    const next: StoredSchedule = { ...s, lastAt: occurrenceAt }
    if (automatic !== undefined) {
      if (automatic.nextAt === undefined) {
        delete (next as { nextAt?: number }).nextAt
        this.runtime.store.putSchedule({ ...next, status: 'error', error: 'cron has no future occurrence' })
        return occurrence
      }
      this.runtime.store.putSchedule({ ...next, nextAt: automatic.nextAt })
    } else this.runtime.store.putSchedule(next)
    return occurrence
  }

  private publish(occurrence: ExternalOccurrence): void {
    // Signal the occurrence before work can be observed, so the adapter can bind its generated Session first.
    this.emit({ kind: 'occurrence', occurrence })
    if (occurrence.created) {
      const reserved = this.runtime.store.getTicket(occurrence.ticket.ticketId)
      if (reserved === undefined) throw new Error('committed occurrence has no ticket')
      this.runtime.publishReservation(reserved)
    }
    const schedule = this.runtime.store.schedule(occurrence.scheduleId)
    if (schedule !== undefined) this.emit({ kind: 'schedule', schedule: projection(schedule) })
  }

  private emit(event: ExternalScheduleEvent): void {
    for (const observer of [...this.observers]) {
      try { observer(structuredClone(event)) } catch { /* observer replay remains available */ }
    }
  }
}

function pageSize(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 200) throw new Error('invalid occurrence page size')
  return value
}
