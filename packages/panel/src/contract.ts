/**
 * The narrow slice of `ctx.super110` this panel reads.
 *
 * Declared structurally instead of importing `@super110/core`: the panel is a
 * view, so it must compile and ship even while the orchestration layer is being
 * rewritten. Anything the service gains beyond these eight members is invisible
 * here on purpose — a panel that reaches deeper is a panel that has to change
 * whenever the core does.
 *
 * These shapes are the agreed contract with `@super110/core`; when the core
 * exports `TicketView` this file shrinks to a re-export.
 *
 * @module @super110/panel/contract
 */

/** A ticket is either still being worked or finished. */
export type TicketStatus = 'open' | 'ended'

/** Ordering hint a person sets when asking for work. */
export type TicketPriority = 'urgent' | 'normal' | 'low'

/** One conversation a ticket follows. */
export interface ThreadView {
  readonly key: string
  readonly channel: string
  readonly channelId: string
  readonly channelName?: string
}

/** The last thing a worker said about a ticket. */
export interface ReportView {
  readonly kind: string
  readonly text: string
  readonly at: number
}

/** How and why a ticket stopped. */
export interface TicketEndView {
  readonly at: number
  readonly by: string
  readonly reason: string
}

/** One ticket as the board shows it. */
export interface TicketView {
  readonly id: string
  readonly revision: number
  readonly goal: string
  /** Derived stage (`person/review`, `working`, `idle`, ...). */
  readonly stage: string
  readonly priority: TicketPriority
  readonly status: TicketStatus
  readonly threads: readonly ThreadView[]
  readonly latestReport?: ReportView
  readonly heartbeatAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly ended?: TicketEndView
}

/** Who may talk to Super-110, and who is privileged. */
export interface GroupPolicyView {
  readonly allowGroups: readonly string[]
  readonly adminOnlyGroups: readonly string[]
  readonly allowPrivate: readonly string[]
  readonly owners: readonly string[]
}

/** The three editable allow lists. `owners` is config, not policy. */
export interface GroupPolicyPatch {
  readonly allowGroups?: readonly string[]
  readonly adminOnlyGroups?: readonly string[]
  readonly allowPrivate?: readonly string[]
}

/** A candidate outbound message, before it is sent. */
export interface PreviewInput {
  readonly text?: string
  /** `progress` is the mid-work card, `conclusion` the one-line result. */
  readonly kind?: 'progress' | 'conclusion'
  readonly attachments?: readonly string[]
}

/** What the router would do with a candidate message. */
export interface PreviewView {
  readonly ok: boolean
  readonly kind: string
  readonly message: string
}

/** The service this plugin renders. */
export interface PanelService {
  listTickets(filter?: { status?: TicketStatus }): TicketView[]
  getTicket(id: string): TicketView | undefined
  cancelTicket(id: string, reason: string): Promise<void>
  retryTicket(id: string): Promise<void>
  /** Live stage of one ticket; `undefined` once it ended. */
  stageOf(id: string): string | undefined
  groupPolicy(): GroupPolicyView
  setGroupPolicy(patch: GroupPolicyPatch): Promise<void>
  previewOutbound(input: PreviewInput): PreviewView
}

/** The host web server, reduced to the one method used here. */
export interface WebServerRoute {
  readonly kind: 'prefix'
  readonly path: string
  readonly handler: (req: PanelRequest, res: PanelResponse) => void | Promise<void>
}

/** The host web server service. */
export interface WebServerService {
  register(route: WebServerRoute): () => void
}

/**
 * A request, as much of it as a route needs.
 *
 * Structural rather than `IncomingMessage` so tests can drive the handler with a
 * plain stream; every member below is present on the real one.
 */
export interface PanelRequest {
  readonly url?: string | undefined
  readonly method?: string | undefined
  /** Lower-cased request headers; used to refuse cross-origin writes. */
  readonly headers?: Record<string, string | string[] | undefined> | undefined
  /** Present on a real request; absent only in a hand-built one. */
  on?(event: 'close' | 'aborted', listener: () => void): unknown
  [Symbol.asyncIterator]?(): AsyncIterableIterator<unknown>
}

/** A response, as much of it as a route needs. */
export interface PanelResponse {
  writeHead(status: number, headers: Record<string, string>): unknown
  write?(chunk: string): unknown
  end(body?: string): unknown
}
