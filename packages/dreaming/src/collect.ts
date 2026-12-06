/**
 * The window a dream reads, and the only place the outside world enters it.
 *
 * A dream is an offline reader: it may look at what happened, and it may not
 * change any of it. Everything here is therefore read-only, and every record
 * keeps the id it will be cited by — a rule whose provenance cannot be walked
 * back to an event is a rumour.
 *
 * @module @super110/dreaming/collect
 */

/** Who said it. The gate in the protocol turns on this, not on the words. */
export type EvidenceRole = 'owner' | 'member' | 'tool' | 'web' | 'unknown'

/** One L0 record, flattened to what a dream can reason about. */
export interface L0Event {
  /** Stable citable id, `<session>#<seq>`. */
  readonly id: string
  readonly at: number
  readonly type: string
  readonly text: string
  readonly session: string
  readonly role: EvidenceRole
  /** The sender's platform id, when one could be read out of the transcript. */
  readonly senderId?: string
}

/** One ended ticket, with its whole report trail. */
export interface TicketFact {
  readonly id: string
  readonly goal: string
  readonly status: string
  readonly endedReason?: string
  readonly reports: readonly { readonly kind: string; readonly text: string; readonly at: number }[]
}

/** What one dream run gets to see. */
export interface DreamWindow {
  readonly since: number
  readonly until: number
  readonly events: readonly L0Event[]
  readonly tickets: readonly TicketFact[]
  /** True when the event cap was hit, so the report can say the window was cut. */
  readonly truncated: boolean
}

/** The raw shape a session reader hands back. */
export interface RawEvent {
  readonly seq: number
  readonly at: number
  readonly type: string
  readonly text: string
}

/** Reads session history. Separate from the collector so tests need no host. */
export interface SessionReader {
  /** Sessions created in the half-open interval. */
  sessionsSince(since: number, until: number): Promise<readonly string[]>
  eventsOf(sessionId: string): Promise<readonly RawEvent[]>
}

/** Reads the ticket board. */
export interface TicketSource {
  endedBetween(since: number, until: number): readonly TicketFact[]
}

/**
 * Classify a message's sender without asking the host.
 *
 * The resident prompt renders every inbound message as
 * `<msg … sender="昵称(uid)" addressed=…>`, so the uid is already in the
 * transcript this reader sees. Parsing it back out is admittedly reading our
 * own output — but the alternative is a new seam on the ingest path for a
 * piece of information that is already written down, and a wrong answer here
 * fails closed (an unrecognised sender is `member`, never `owner`).
 *
 * @param text - the rendered message, or any text that may contain a sender.
 * @param owners - owner entries from config, either `uid` or `platform:uid`.
 * @returns the role. Unknown senders are `member`, never `owner`.
 */
export function classifyRole(text: string, owners: readonly string[]): EvidenceRole {
  const senderId = parseSender(text)?.id
  if (senderId === undefined) return 'unknown'
  for (const entry of owners) {
    const cut = entry.indexOf(':')
    const bare = cut < 0 ? entry : entry.slice(cut + 1)
    if (bare.trim() === senderId) return 'owner'
  }
  return 'member'
}

/** Who a rendered message says it is from. */
export interface SenderFacts {
  /** Display name as the transcript printed it. */
  readonly name: string
  /** Platform id, bare. */
  readonly id: string
  /** Source kind (`onebot`, `telegram`), when the line carried one. */
  readonly source?: string
}

/**
 * Read the sender and platform back out of a rendered message.
 *
 * Two consumers now ask this — the trust gate (which needs the uid) and the
 * impression task (which needs the person the uid belongs to) — so it is one
 * parser rather than two copies of a regex that would drift apart.
 *
 * @param text - rendered message text, or anything that may contain one.
 * @returns the sender, or undefined when the line carries none.
 */
export function parseSender(text: string): SenderFacts | undefined {
  const matched = /sender="([^"]*?)\(([^()]*)\)"/.exec(text)
  if (matched === null) return undefined
  const name = (matched[1] ?? '').trim()
  const id = (matched[2] ?? '').trim()
  if (id === '') return undefined
  const source = (/\bsource="([^"]*)"/.exec(text)?.[1] ?? '').trim()
  return { name, id, ...(source === '' ? {} : { source }) }
}

/** Bound one line of evidence, so a single long message cannot become the window. */
const TEXT_LIMIT = 400

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const letters = [...flat]
  return letters.length <= TEXT_LIMIT ? flat : letters.slice(0, TEXT_LIMIT).join('') + '…'
}

export interface CollectOptions {
  readonly since: number
  readonly until: number
  readonly sessions: SessionReader
  readonly tickets: TicketSource
  readonly owners: readonly string[]
  /** Hard cap on events; the newest win, and `truncated` records the cut. */
  readonly maxEvents: number
}

/**
 * Read everything that happened in the interval, newest last.
 *
 * Order is chronological because a dream reads for narrative, not for ranking —
 * the clustering step wants to see a thing happen, get corrected, and settle.
 *
 * @param options - interval, sources, and the event cap.
 * @returns the window, with `truncated` set when the cap was reached.
 */
export async function collectWindow(options: CollectOptions): Promise<DreamWindow> {
  const { since, until, sessions, tickets, owners, maxEvents } = options
  const collected: L0Event[] = []

  for (const sessionId of await sessions.sessionsSince(since, until)) {
    for (const raw of await sessions.eventsOf(sessionId)) {
      if (raw.at < since || raw.at > until) continue
      const role = classifyRole(raw.text, owners)
      const senderId = parseSender(raw.text)?.id
      collected.push({
        id: sessionId + '#' + raw.seq,
        at: raw.at,
        type: raw.type,
        text: clip(raw.text),
        session: sessionId,
        role,
        ...(senderId === undefined ? {} : { senderId }),
      })
    }
  }

  collected.sort((a, b) => a.at - b.at)
  const truncated = collected.length > maxEvents
  const events = truncated ? collected.slice(collected.length - maxEvents) : collected

  return { since, until, events, tickets: tickets.endedBetween(since, until), truncated }
}

/**
 * Render the window as the text a dream reads.
 *
 * One line per record, id first so every later claim can cite it. This is the
 * whole input contract: if a fact is not on these lines, a dream is not allowed
 * to remember it.
 *
 * @param window - the collected window.
 * @returns markdown ready to hand to the dreaming session.
 */
export function renderWindow(window: DreamWindow): string {
  const at = (time: number): string => new Date(time).toISOString().replace('T', ' ').slice(0, 19)
  const lines: string[] = [
    '# 做梦窗口',
    '',
    'from ' + at(window.since) + ' to ' + at(window.until) +
      '  ·  ' + window.events.length + ' 条事件  ·  ' + window.tickets.length + ' 张票据' +
      (window.truncated ? '  ·  **已截断，只保留最近的部分**' : ''),
    '',
  ]

  if (window.tickets.length > 0) {
    lines.push('## 票据', '')
    for (const ticket of window.tickets) {
      lines.push('- [' + ticket.id + '] ' + ticket.goal + ' — ' + ticket.status +
        (ticket.endedReason === undefined ? '' : '（' + ticket.endedReason + '）'))
      for (const report of ticket.reports) {
        lines.push('  - ' + report.kind + ': ' + clip(report.text))
      }
    }
    lines.push('')
  }

  lines.push('## 事件', '')
  for (const event of window.events) {
    lines.push('- [' + event.id + '] ' + at(event.at) + ' ' + event.role +
      (event.senderId === undefined ? '' : '#' + event.senderId) + ' · ' + event.type + ' · ' + event.text)
  }
  lines.push('')
  return lines.join('\n')
}
