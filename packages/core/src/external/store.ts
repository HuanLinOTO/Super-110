import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ticketSchema, type Ticket } from '../domain/model.ts'
import type { ExternalBot, ExternalOccurrence, ExternalScheduleInput, ExternalScheduleView } from './contract.ts'

export type StoredSchedule = Omit<ExternalScheduleInput, 'idempotencyKey'> & ExternalScheduleView
export interface PendingMessage {
  readonly key: string
  readonly ticketId: string
  readonly text: string
  readonly state: 'queued' | 'sending'
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Stable opaque UUID for IDs reserved before side effects, not an authorization token. */
export function externalId(...parts: (string | number)[]): string {
  const s = digest(parts)
  return s.slice(0, 8) + '-' + s.slice(8, 12) + '-8' + s.slice(13, 16) + '-a' + s.slice(17, 20) + '-' + s.slice(20, 32)
}

/** Guest-local single-writer store. An accepted command and its queued intent commit together. */
export class ExternalStore {
  private readonly db: DatabaseSync

  constructor(path: string) {
    const db = this.db = new DatabaseSync(path)
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS external_bots (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS external_tickets (id TEXT PRIMARY KEY, thread TEXT NOT NULL UNIQUE, doc TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS external_commands (key TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS external_messages (
          seq INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, ticketId TEXT NOT NULL, text TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued'
        );
        CREATE INDEX IF NOT EXISTS external_messages_ticket ON external_messages(ticketId, seq);
        CREATE TABLE IF NOT EXISTS external_stops (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS external_schedules (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS external_occurrences (seq INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL);
      `)
    } catch (error) {
      db.close()
      throw error
    }
  }

  close(): void { this.db.close() }

  once<T>(key: string, intent: unknown, check: () => void, work: () => T): { value: T; replay: boolean } {
    const fingerprint = digest(intent)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = this.db.prepare('SELECT digest, result FROM external_commands WHERE key = ?').get(key)
      if (previous !== undefined && previous.digest !== fingerprint) throw new Error('idempotency key conflict')
      if (previous === undefined) check()
      const value = previous === undefined ? work() : decode<T>(previous.result)
      if (previous === undefined) {
        this.db.prepare('INSERT INTO external_commands VALUES (?, ?, ?)').run(key, fingerprint, JSON.stringify(value))
      }
      this.db.exec('COMMIT')
      return { value, replay: previous !== undefined }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  bot(id: string): ExternalBot | undefined { return this.readOne('external_bots', id) }
  /** Every Bot this Guest serves, so a ticket's thread can be traced back to its owner. */
  bots(): ExternalBot[] { return this.all<ExternalBot>('external_bots') }
  putBot(bot: ExternalBot): void { this.put('external_bots', bot.botId, bot) }
  tickets(): Ticket[] { return this.all<unknown>('external_tickets').map(doc => ticketSchema.parse(doc)) }
  getTicket(id: string): Ticket | undefined {
    const row = this.db.prepare('SELECT doc FROM external_tickets WHERE id = ?').get(id)
    return row === undefined ? undefined : ticketSchema.parse(decode(row.doc))
  }

  insertTicket(ticket: Ticket): void {
    const thread = ticket.threads[0]?.key
    if (ticket.external === undefined || thread === undefined || ticket.threads.length !== 1) throw new Error('invalid external ticket')
    this.db.prepare('INSERT INTO external_tickets VALUES (?, ?, ?)').run(ticket.id, thread, JSON.stringify(ticket))
  }

  putTicket(ticket: Ticket): void {
    const thread = ticket.threads[0]?.key
    if (ticket.external === undefined || thread === undefined || ticket.threads.length !== 1) throw new Error('invalid external ticket')
    this.db.prepare('INSERT INTO external_tickets VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc')
      .run(ticket.id, thread, JSON.stringify(ticket))
  }

  interrupt(ticket: Ticket): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.putTicket(ticket)
      this.clearMessages(ticket.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  queue(key: string, ticketId: string, text: string): void {
    if (Number(this.db.prepare('SELECT count(*) AS count FROM external_messages WHERE ticketId = ?').get(ticketId)?.count) >= 64) {
      throw new Error('ticket message queue is full')
    }
    this.db.prepare('INSERT INTO external_messages(key, ticketId, text) VALUES (?, ?, ?)').run(key, ticketId, text)
  }

  head(ticketId: string): PendingMessage | undefined {
    return this.db.prepare('SELECT key, ticketId, text, state FROM external_messages WHERE ticketId = ? ORDER BY seq LIMIT 1')
      .get(ticketId) as unknown as PendingMessage | undefined
  }

  sending(key: string): void { this.db.prepare("UPDATE external_messages SET state = 'sending' WHERE key = ?").run(key) }
  retry(key: string): void { this.db.prepare("UPDATE external_messages SET state = 'queued' WHERE key = ?").run(key) }
  finishMessage(key: string): void { this.db.prepare('DELETE FROM external_messages WHERE key = ?').run(key) }
  clearMessages(ticketId: string): void { this.db.prepare('DELETE FROM external_messages WHERE ticketId = ?').run(ticketId) }

  setStopping(id: string): void {
    this.db.prepare('INSERT OR IGNORE INTO external_stops VALUES (?)').run(id)
    this.clearMessages(id)
  }
  stopIntents(): string[] { return this.db.prepare('SELECT id FROM external_stops').all().map(row => String(row.id)) }
  stopping(id: string): boolean { return this.db.prepare('SELECT 1 FROM external_stops WHERE id = ?').get(id) !== undefined }
  finishStop(id: string): void { this.db.prepare('DELETE FROM external_stops WHERE id = ?').run(id) }

  schedules(): StoredSchedule[] { return this.all('external_schedules') }
  schedule(id: string): StoredSchedule | undefined { return this.readOne('external_schedules', id) }
  putSchedule(schedule: StoredSchedule): void { this.put('external_schedules', schedule.scheduleId, schedule) }
  removeSchedule(id: string): void { this.db.prepare('DELETE FROM external_schedules WHERE id = ?').run(id) }

  addOccurrence(occurrence: ExternalOccurrence): void {
    this.db.prepare('INSERT INTO external_occurrences(doc) VALUES (?)').run(JSON.stringify(occurrence))
  }

  recentOccurrences(limit: number): ExternalOccurrence[] {
    return this.db.prepare('SELECT doc FROM external_occurrences ORDER BY seq DESC LIMIT ?').all(limit).map(row => decode(row.doc))
  }

  occurrencesAfter(cursor: number, limit: number): { cursor: number; items: ExternalOccurrence[] } {
    const rows = this.db.prepare('SELECT seq, doc FROM external_occurrences WHERE seq > ? ORDER BY seq LIMIT ?').all(cursor, limit)
    return { cursor: Number(rows.at(-1)?.seq ?? cursor), items: rows.map(row => decode(row.doc)) }
  }

  private readOne<T>(table: 'external_bots' | 'external_schedules', id: string): T | undefined {
    const row = this.db.prepare('SELECT doc FROM ' + table + ' WHERE id = ?').get(id)
    return row === undefined ? undefined : decode(row.doc)
  }

  private all<T>(table: 'external_tickets' | 'external_schedules' | 'external_bots'): T[] {
    return this.db.prepare('SELECT doc FROM ' + table + ' ORDER BY rowid').all().map(row => decode(row.doc))
  }

  private put(table: 'external_bots' | 'external_schedules', id: string, doc: unknown): void {
    this.db.prepare('INSERT INTO ' + table + ' VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc')
      .run(id, JSON.stringify(doc))
  }
}

function decode<T>(value: unknown): T {
  if (typeof value !== 'string') throw new Error('invalid external runtime record')
  return JSON.parse(value) as T
}
