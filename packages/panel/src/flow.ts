/**
 * One timeline, out of three records that were never meant to be one.
 *
 * The ledger knows what arrived and what left; the ticket board knows what was
 * delegated. Nothing in this process holds all three in one list, and it should
 * not: the ledger is a log, the board is state, and a core that fused them would
 * have to answer "what is a timeline" for both.
 *
 * So the merging happens here, at the one place that only draws. It is a pure
 * function on purpose — the ordering rule and the truncation are the whole of
 * it, and they are the parts worth a test.
 *
 * @module @super110/panel/flow
 */

import type { FlowEntryView, MessageRecordView, TicketView } from './contract.ts'

/** Everything the flow is built from. */
export interface FlowSources {
  /** The message ledger, newest first, as the core returns it. */
  readonly messages: readonly MessageRecordView[]
  /** The board, whatever slice of it the caller could see. */
  readonly tickets: readonly TicketView[]
  /** How many rows to return. */
  readonly limit: number
}

/** A ticket becomes one row, at the moment it was created. */
function dispatchOf(ticket: TicketView): FlowEntryView {
  return {
    kind: 'dispatch',
    at: ticket.createdAt,
    ticketId: ticket.id,
    goal: ticket.goal,
    stage: ticket.stage,
    status: ticket.status,
    threads: ticket.threads,
    ...(ticket.latestReport === undefined ? {} : { latestReport: ticket.latestReport }),
  }
}

/** A ledger row becomes the row of the matching direction. */
function messageOf(record: MessageRecordView): FlowEntryView {
  return record.direction === 'in'
    ? {
        kind: 'in',
        at: record.at,
        thread: record.thread,
        ...(record.sender === undefined ? {} : { sender: record.sender }),
        text: record.text,
        attachments: record.attachments,
        verdict: record.verdict,
        ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
        ...(record.addressed === undefined ? {} : { addressed: record.addressed }),
        ...(record.origin === undefined ? {} : { origin: record.origin }),
      }
    : {
        kind: 'out',
        at: record.at,
        thread: record.thread,
        text: record.text,
        attachments: record.attachments,
        verdict: record.verdict,
        ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
        ...(record.note === undefined ? {} : { note: record.note }),
      }
}

/**
 * Merge the ledger and the board into one newest-first timeline.
 *
 * @param sources - the two records and how many rows are wanted.
 * @returns at most `limit` rows, most recent first.
 */
export function mergeFlow(sources: FlowSources): readonly FlowEntryView[] {
  const rows: FlowEntryView[] = [
    ...sources.messages.map(messageOf),
    ...sources.tickets.map(dispatchOf),
  ]
  // Ties are broken by kind so two rows stamped in the same millisecond do not
  // swap places between polls: a feed that reorders itself looks like it is
  // lying about the order things happened in.
  rows.sort((left, right) => right.at - left.at || left.kind.localeCompare(right.kind))
  return rows.slice(0, Math.max(1, sources.limit))
}
