/**
 * The message ledger: every message in, and every message out.
 *
 * Why this exists at all. Ask "what did she say to that group this morning"
 * and the only answers are `docker logs` (gone after a redeploy) and the
 * resident session's own transcript (which holds the model's view, with tool
 * calls and reasoning in between, and nothing about which platform socket a
 * word arrived on). Neither can answer the question a person actually has:
 * **did it come in, and did anything go back out**.
 *
 * The ledger is that answer, written by the two chokepoints that already exist
 * — admission for inbound, the source router for outbound — so it cannot drift
 * from what really happened. It is a log, not a queue: nothing reads it to make
 * a decision, and losing a line costs a row in the panel rather than a message.
 *
 * One JSON object per line, one file per local day, so a busy day cannot grow a
 * file without bound and a person can `tail` it or `zstd` it without a tool.
 *
 * @module @super110/core/journal/ledger
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { threadKey, type ThreadRef } from '../domain/model.ts'

/** Which way the message went. */
export type LedgerDirection = 'in' | 'out'

/**
 * One line of the ledger.
 *
 * `text` is clipped on the way in: this is a record of what a conversation
 * looked like, not a copy of it, and an eight-thousand-character report repeated
 * every time it is sent would make the file about one ticket.
 *
 * @property at - epoch milliseconds.
 * @property direction - `in` for what a person sent, `out` for what left.
 * @property thread - where it came from or went to, including the platform
 *   instance, because two OneBot connections can serve the same group id.
 * @property sender - who sent an inbound message; absent on the way out, where
 *   the only sender is the bot itself.
 * @property attachments - how many pictures and files rode along.
 * @property verdict - inbound: the gate's decision (`woken`, `dropped-noise`);
 *   outbound: `sent` or `failed`. The reason the ledger is worth reading.
 * @property messageId - the platform's own id, when both ends know one.
 * @property note - why a delivery failed; absent when it did not.
 * @property addressed - inbound only: whether the message named the bot. It is
 *   the one condition a reader can check against the gate's verdict, so the
 *   panel shows both rather than leaving "why did nothing answer" to prose.
 * @property origin - inbound only: `person` or `bot` as the platform reported it.
 */
export interface MessageRecord {
  readonly at: number
  readonly direction: LedgerDirection
  readonly thread: ThreadRef
  readonly sender?: { readonly id: string; readonly name: string }
  readonly text: string
  readonly attachments: number
  readonly verdict: string
  readonly messageId?: string
  readonly note?: string
  readonly addressed?: boolean
  readonly origin?: string
}

/** Where the ledger keeps its files, and how much of it stays readable. */
export interface LedgerOptions {
  /** Directory holding one file per day; created on first write. */
  readonly dir: string
  /** Days kept readable. Older files are left on disk and simply not read. */
  readonly keepDays?: number
  /** Longest `text` stored, in characters. */
  readonly maxText?: number
  /** Injected so a test can name the day without waiting for one. */
  readonly now?: () => number
}

/** How many characters of one message the ledger keeps. */
export const LEDGER_MAX_TEXT = 400

/** How many days of ledger the panel reads. */
export const LEDGER_KEEP_DAYS = 7

/** How many earlier messages travel with one event. */
export const LEDGER_CONTEXT = 8

/**
 * Whether a record is something that happened, or something that merely got said.
 *
 * The distinction is the whole reason {@link MessageLedger.readFlow} exists: a
 * busy group writes a hundred lines an hour, and a reader asking "what did the
 * bot do about that" wants the three lines where it did something, not the
 * hundred where it did not.
 *
 * A verdict this build does not recognise counts as an event. Hiding one is the
 * only mistake a reader cannot see and correct.
 *
 * @param record - one ledger row.
 * @returns true when the row is worth a line of its own.
 */
export function isEventRecord(record: MessageRecord): boolean {
  if (record.direction === 'out') return true
  return !record.verdict.startsWith('dropped-')
}

/**
 * The local calendar day a moment belongs to.
 *
 * Local rather than UTC: the files are read by a person looking at a clock, and
 * a log that rolls over at eight in the morning is one nobody trusts.
 *
 * @param at - epoch milliseconds.
 * @returns `YYYY-MM-DD`.
 */
export function ledgerDay(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return String(date.getFullYear()) + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

/** The one-line JSON an append writes, newline included. */
function serialize(record: MessageRecord, maxText: number): string {
  const text = record.text.length > maxText ? record.text.slice(0, maxText) : record.text
  return JSON.stringify({ ...record, text }) + '\n'
}

/**
 * Append-only message history.
 *
 * Writes are queued rather than awaited: the callers are the admission path and
 * the delivery path, and neither may be slowed down by a disk. The queue keeps
 * the order, which is the only property that matters here — two messages that
 * arrive in one order must not be recorded in the other.
 */
export class MessageLedger {
  private readonly dir: string
  private readonly keepDays: number
  private readonly maxText: number
  private readonly now: () => number
  /** Tail of the write queue; never rejects. */
  private queue: Promise<void> = Promise.resolve()
  /** Directories already created, so a busy minute makes one syscall, not one per line. */
  private readonly made = new Set<string>()

  constructor(options: LedgerOptions) {
    this.dir = options.dir
    this.keepDays = Math.max(1, options.keepDays ?? LEDGER_KEEP_DAYS)
    this.maxText = Math.max(16, options.maxText ?? LEDGER_MAX_TEXT)
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Record one message.
   *
   * Never throws and never rejects: a ledger that cannot write is a missing row,
   * which is strictly better than an inbound message dropped because its
   * recording failed.
   *
   * @param record - what happened.
   */
  append(record: MessageRecord): void {
    const line = serialize(record, this.maxText)
    const path = join(this.dir, ledgerDay(record.at) + '.jsonl')
    this.queue = this.queue.then(async () => {
      try {
        if (!this.made.has(this.dir)) {
          await mkdir(this.dir, { recursive: true })
          this.made.add(this.dir)
        }
        await appendFile(path, line, 'utf8')
      } catch {
        // A ledger that cannot write is a missing row. Retrying is a storm and
        // throwing is a dropped message, so the line is simply lost.
      }
    })
  }

  /**
   * Read the newest records, newest first.
   *
   * Waits for the write queue first, so a record just appended by the caller is
   * already on disk when the answer comes back.
   *
   * @param limit - how many records to return.
   * @returns at most `limit` records, newest first; missing days read as empty.
   */
  async read(limit: number): Promise<readonly MessageRecord[]> {
    await this.queue
    const wanted = Math.max(1, limit)
    const today = this.now()
    const collected: MessageRecord[] = []
    for (let back = 0; back < this.keepDays; back += 1) {
      const day = new Date(today)
      day.setDate(day.getDate() - back)
      const path = join(this.dir, ledgerDay(day.getTime()) + '.jsonl')
      let body: string
      try {
        body = await readFile(path, 'utf8')
      } catch {
        continue
      }
      for (const line of body.split('\n')) {
        if (line === '') continue
        try {
          collected.push(JSON.parse(line) as MessageRecord)
        } catch {
          // A half-written last line is what a killed process leaves behind.
          // Skipping it keeps one crash from hiding the whole day.
        }
      }
      // Newest-first only needs earlier days while the newest are short.
      if (collected.length >= wanted) break
    }
    collected.sort((left, right) => right.at - left.at)
    return collected.slice(0, wanted)
  }

  /**
   * Read the newest events, each with the traffic that led up to it.
   *
   * {@link read} answers "the last N lines", which on a busy conversation is
   * always the same answer: those lines are all chatter, and the three events
   * worth reading scrolled out of the window hours ago. This scans backwards
   * from the newest line and stops once it has enough events, so the cost tracks
   * how much was *said* rather than how much *happened* — and the panel gets a
   * window measured in events, which is the only unit a reader thinks in.
   *
   * @param limit - how many events to return.
   * @returns the events plus their lead-up lines, in no particular order; the
   *   caller sorts and folds them.
   */
  async readFlow(limit: number): Promise<readonly MessageRecord[]> {
    await this.queue
    const wanted = Math.max(1, limit)
    const now = this.now()
    const out: MessageRecord[] = []
    /** Per conversation, the event still collecting the lines that led up to it. */
    const open = new Map<string, { event: MessageRecord; lines: MessageRecord[] }>()
    let found = 0
    const commit = (slot: { event: MessageRecord; lines: MessageRecord[] }): void => {
      found += 1
      out.push(slot.event, ...slot.lines)
    }
    for (let back = 0; back < this.keepDays && found < wanted; back += 1) {
      const day = new Date(now)
      day.setDate(day.getDate() - back)
      let body: string
      try {
        body = await readFile(join(this.dir, ledgerDay(day.getTime()) + '.jsonl'), 'utf8')
      } catch {
        continue
      }
      const lines = body.split('\n')
      for (let index = lines.length - 1; index >= 0 && found < wanted; index -= 1) {
        const line = lines[index]
        if (line === undefined || line === '') continue
        let record: MessageRecord
        try {
          record = JSON.parse(line) as MessageRecord
        } catch {
          // A half-written last line is what a killed process leaves behind.
          continue
        }
        const key = threadKey(record.thread)
        if (isEventRecord(record)) {
          // Whatever was open for this conversation has now seen every line it
          // was going to see: this event ends its lead-up.
          const previous = open.get(key)
          if (previous !== undefined) commit(previous)
          open.set(key, { event: record, lines: [] })
          continue
        }
        const slot = open.get(key)
        if (slot === undefined || slot.lines.length >= LEDGER_CONTEXT) continue
        // Scanning backwards, the newest line arrives first; keeping the array
        // in time order means putting each one at the front.
        slot.lines.unshift(record)
      }
    }
    for (const slot of open.values()) {
      if (found >= wanted) break
      commit(slot)
    }
    return out
  }
}
