/**
 * Turning tickets into the board's three lanes.
 *
 * Stage is asked of the service, not read off the stored view: a restart or a
 * late report can leave the stored copy one step behind, and the board's whole
 * job is to be right about who is waiting.
 *
 * @module @super110/panel/views
 */

import type { ImpressionRowView, PanelService, TicketView } from './contract.ts'

/** The board, in the order a person should read it. */
export interface TicketSections {
  readonly waiting: TicketView[]
  readonly working: TicketView[]
  readonly ended: TicketView[]
}

/** Urgent first, then the order things were asked for. */
const PRIORITY_RANK: Record<TicketView['priority'], number> = { urgent: 0, normal: 1, low: 2 }

/**
 * Whether a stage means the ticket cannot advance without a person.
 *
 * @param stage - derived stage name.
 * @returns true for every `person/*` stage.
 */
export function needsPerson(stage: string): boolean {
  return stage.startsWith('person/')
}

/**
 * Overlay the live stage onto a stored ticket view.
 *
 * @param service - the panel service.
 * @param ticket - the stored view.
 * @returns the ticket with the freshest stage the service knows.
 */
function withLiveStage(service: PanelService, ticket: TicketView): TicketView {
  const live = service.stageOf(ticket.id)
  if (live === undefined || live === '') return ticket
  return { ...ticket, stage: live }
}

/**
 * When a ticket stopped, for newest-first ordering of the ended lane.
 *
 * @param ticket - an ended ticket.
 * @returns its end timestamp, falling back to the last update.
 */
function endedAt(ticket: TicketView): number {
  return ticket.ended?.at ?? ticket.updatedAt
}

/**
 * Read the board.
 *
 * @param service - the panel service.
 * @param endedLimit - how many finished tickets the board still shows.
 * @returns waiting, running, and the most recently finished tickets.
 */
export function sectionsOf(service: PanelService, endedLimit: number): TicketSections {
  const open = service.listTickets({ status: 'open' }).map((ticket) => withLiveStage(service, ticket))
  const byPriorityThenAge = (a: TicketView, b: TicketView): number =>
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.createdAt - b.createdAt
  // Copied before sorting: the service owns the array it hands out, and a
  // panel must never reorder a caller's data behind its back.
  const endingFirst = [...service.listTickets({ status: 'ended' })]
    .sort((a, b) => endedAt(b) - endedAt(a))
    .slice(0, Math.max(0, endedLimit))
  return {
    waiting: open.filter((ticket) => needsPerson(ticket.stage)).sort(byPriorityThenAge),
    working: open.filter((ticket) => !needsPerson(ticket.stage)).sort((a, b) => a.createdAt - b.createdAt),
    ended: endingFirst,
  }
}

/** The dossiers, in the order a person reads them. */
export interface ImpressionBoard {
  readonly people: readonly ImpressionRowView[]
  /** Where the markdown lives; absent when the package cannot say. */
  readonly root?: string
}

/**
 * Read the dossiers.
 *
 * Newest first, then by id, so two page loads agree on the order and the file a
 * night just rewrote is the one at the top. A deployment without the impression
 * package answers with an empty board rather than an error: the card then says
 * there is nothing to show, which is true.
 *
 * @param service - the panel service.
 * @returns every live dossier, plus where it lives.
 */
export function impressionsOf(service: PanelService): ImpressionBoard {
  const store = service.impressions
  if (store === undefined) return { people: [] }
  const people = [...store.all()].sort(
    (left, right) => right.updated.localeCompare(left.updated) || left.person.localeCompare(right.person),
  )
  return store.root === undefined ? { people } : { people, root: store.root }
}
