/**
 * One timeline, out of three records that were never meant to be one.
 *
 * The ledger knows what arrived and what left; the ticket board knows what was
 * delegated. Nothing in this process holds all three in one list, and it should
 * not: the ledger is a log, the board is state, and a core that fused them would
 * have to answer "what is a timeline" for both.
 *
 * The ledger records **every** message, including the hundreds an hour that a
 * busy group writes while nothing is being asked of the bot. Those are not
 * events: drawn as rows they bury the three things a person came to see. So they
 * are folded into the card of the trigger they led up to — the choice this file
 * exists to make, and the only reason it is not a three-line reduce.
 *
 * @module @super110/panel/flow
 */

import type {
  FlowContextView,
  FlowEntryView,
  FlowInboundView,
  MessageRecordView,
  TicketView,
} from './contract.ts'

/** Verdicts that mean the gate woke something up. Everything else `dropped-*` is lead-up. */
const TRIGGERS: ReadonlySet<string> = new Set(['woken', 'fanned-out', 'command'])

/** How many earlier messages one card may carry. */
export const CONTEXT_LIMIT = 8

/** Everything the flow is built from. */
export interface FlowSources {
  /** The message ledger, newest first, as the core returns it. */
  readonly messages: readonly MessageRecordView[]
  /** The board, whatever slice of it the caller could see. */
  readonly tickets: readonly TicketView[]
  /** How many rows to return. */
  readonly limit: number
}

/** The conversation a message belongs to, as a bucket key. */
function threadKey(thread: MessageRecordView['thread']): string {
  return thread.source + '/' + thread.instance + '/' + thread.channel + ':' + thread.channelId
}

/** A dropped message, reduced to what a lead-up line needs. */
function contextOf(record: MessageRecordView): FlowContextView {
  return {
    at: record.at,
    who: record.sender === undefined || record.sender.name === '' ? '—' : record.sender.name,
    text: record.text,
  }
}

/** A ledger row that is an event in its own right. */
function inboundOf(record: MessageRecordView, context: readonly FlowContextView[]): FlowInboundView {
  return {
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
    ...(context.length === 0 ? {} : { context }),
  }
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

/**
 * Merge the ledger and the board into one newest-first timeline.
 *
 * @param sources - the two records and how many rows are wanted.
 * @returns at most `limit` rows, most recent first, with dropped traffic folded
 *   into the trigger that followed it in the same conversation.
 */
export function mergeFlow(sources: FlowSources): readonly FlowEntryView[] {
  // Oldest first: a trigger's lead-up is what came before it, so the fold has to
  // walk forward even though the answer is printed backward.
  const ordered = [...sources.messages].sort((left, right) => left.at - right.at)
  const leadUp = new Map<string, FlowContextView[]>()
  const rows: FlowEntryView[] = []

  for (const record of ordered) {
    if (record.direction === 'out') {
      rows.push({
        kind: 'out',
        at: record.at,
        thread: record.thread,
        text: record.text,
        attachments: record.attachments,
        verdict: record.verdict,
        ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
        ...(record.note === undefined ? {} : { note: record.note }),
      })
      continue
    }

    const key = threadKey(record.thread)
    // A verdict this build has never heard of is shown rather than swallowed:
    // hiding an event is the one failure a reader cannot see and correct.
    if (TRIGGERS.has(record.verdict) || !record.verdict.startsWith('dropped-')) {
      const context = leadUp.get(key) ?? []
      leadUp.delete(key)
      rows.push(inboundOf(record, context))
      continue
    }

    // Dropped traffic becomes lead-up for the next trigger in this conversation,
    // and only in this one: two groups talking at once are two conversations, and
    // a card that mixed them would read as though one group answered the other.
    const bucket = leadUp.get(key) ?? []
    bucket.push(contextOf(record))
    if (bucket.length > CONTEXT_LIMIT) bucket.splice(0, bucket.length - CONTEXT_LIMIT)
    leadUp.set(key, bucket)
  }

  for (const ticket of sources.tickets) rows.push(dispatchOf(ticket))

  // Ties are broken by kind so two rows stamped in the same millisecond do not
  // swap places between polls: a feed that reorders itself looks like it is
  // lying about the order things happened in.
  rows.sort((left, right) => right.at - left.at || left.kind.localeCompare(right.kind))
  return rows.slice(0, Math.max(1, sources.limit))
}
