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

/**
 * A conversation's full address, as the message ledger stores it.
 *
 * Wider than {@link ThreadView}: a ticket is addressed by its key alone, but a
 * ledger row has to say which platform and which connection it went through,
 * because that is what a person reading the feed is trying to find out.
 */
export interface ThreadRefView {
  readonly source: string
  readonly instance: string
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
  /** Whether {@link GroupPolicyView.listen} admits or excludes. */
  readonly listenMode: 'allowlist' | 'denylist'
  /** Conversations the list names, at either length of address. */
  readonly listen: readonly string[]
  readonly adminOnlyGroups: readonly string[]
  readonly owners: readonly string[]
}

/** One live source, as its health card draws it. */
export interface SourceHealthView {
  readonly kind: string
  readonly instance: string
  /** Absent when the source keeps no self-description. */
  readonly status?: {
    readonly link: 'up' | 'connecting' | 'down'
    readonly detail?: string
    readonly inboundPerMinute: number
    readonly outboundPerMinute: number
    readonly self?: {
      readonly id: string
      readonly name: string
      readonly avatar?: string
    }
    readonly endpoint?: string
  }
}

/**
 * One registered source kind and its live instance names.
 *
 * Separate from {@link SourceHealthView} because a registered kind with no live
 * instance is still worth drawing: "onebot · 未连接" is the answer somebody
 * opened that page to find, and it is exactly the row a health card built only
 * from live sources cannot produce.
 */
export interface SourceKindView {
  readonly kind: string
  readonly instances: readonly string[]
}

/** What a dream would find right now, as the dreaming package measures it. */
export interface MemoryStateView {
  /** Lines waiting in the inbox, across every day file. */
  readonly inboxLines: number
  /** Topic files on disk. */
  readonly topics: number
  /** Absent when no dream has ever written a candidate. */
  readonly lastSuccessAt?: number
  /** Why a dream is worth running; empty when nothing is due. */
  readonly dueReasons: readonly string[]
}

/** One dream's raw outcome, before the page flattens it. */
export interface DreamRunView {
  readonly ran: boolean
  readonly reason?: string
  readonly candidates: string
  /** Decided by the dreaming package: whether entries were written, not whether the file is empty. */
  readonly wrote: boolean
  readonly outputPath?: string
  readonly events?: number
  readonly tickets?: number
}

/**
 * The dreaming package's handle, published on the core service.
 *
 * Optional on {@link PanelService} because the package can be left out of a
 * profile: the debug view then says so instead of the whole panel failing to
 * mount over a card it cannot fill.
 */
export interface DreamingView {
  /** What a dream would find now, measured the way a run measures it. */
  inspect(): MemoryStateView
  /** Run one dream; `force` skips the signal check. */
  run(force?: boolean): Promise<DreamRunView>
}

/** One person's dossier, as the impression package stores it. */
export interface ImpressionRowView {
  /** `source:uid`, the key the file is filed under. */
  readonly person: string
  readonly name: string
  /** `platform` | `thread`. */
  readonly scope: string
  /** Local date the file was last rewritten. */
  readonly updated: string
  readonly traits: readonly string[]
  readonly evidence: readonly { readonly id: string; readonly role?: string }[]
}

/**
 * The dossiers, when this profile mounted the impression package.
 *
 * Structural like {@link DreamingView}: the page reads what the service
 * published rather than importing the package that published it, so a
 * deployment without impression simply has no such property.
 */
export interface ImpressionsView {
  /** Every live dossier. */
  all(): readonly ImpressionRowView[]
  /** The people directory, so the card can say where they live. */
  readonly root?: string
}

/** One line of the message ledger: a message in, or a message out. */
export interface MessageRecordView {
  /** Epoch milliseconds. */
  readonly at: number
  readonly direction: 'in' | 'out'
  readonly thread: ThreadRefView
  /** Who sent an inbound message; absent on the way out. */
  readonly sender?: { readonly id: string; readonly name: string }
  readonly text: string
  readonly attachments: number
  /** Inbound: the gate's decision (`woken`, `dropped-noise`). Outbound: `sent` or `failed`. */
  readonly verdict: string
  readonly messageId?: string
  /** Why a delivery failed. */
  readonly note?: string
  /** Inbound only: whether the message named the bot. */
  readonly addressed?: boolean
  /** Inbound only: `person` or `bot`, as the platform reported it. */
  readonly origin?: string
}

/** One message from the conversation a trigger landed in, before the trigger. */
export interface FlowContextView {
  readonly at: number
  /** Display name of whoever said it. */
  readonly who: string
  readonly text: string
}

/** One inbound message on the timeline. */
export interface FlowInboundView {
  readonly kind: 'in'
  readonly at: number
  readonly thread: ThreadRefView
  readonly sender?: { readonly id: string; readonly name: string }
  readonly text: string
  readonly attachments: number
  readonly verdict: string
  readonly messageId?: string
  readonly addressed?: boolean
  readonly origin?: string
  /**
   * What was said in this conversation before this message, oldest first.
   *
   * Traffic the gate never woke anything for is not shown as its own row — a
   * busy group would bury the three events worth reading under a hundred that
   * are not — but it is exactly what makes a trigger legible, so it rides
   * inside the card it led up to.
   */
  readonly context?: readonly FlowContextView[]
}

/** One outbound message on the timeline. */
export interface FlowOutboundView {
  readonly kind: 'out'
  readonly at: number
  readonly thread: ThreadRefView
  readonly text: string
  readonly attachments: number
  readonly verdict: string
  readonly messageId?: string
  readonly note?: string
}

/** One ticket handed to a worker. */
export interface FlowDispatchView {
  readonly kind: 'dispatch'
  readonly at: number
  readonly ticketId: string
  readonly goal: string
  readonly stage: string
  readonly status: TicketStatus
  readonly threads: readonly ThreadView[]
  /** The worker's last word, when it has said anything. */
  readonly latestReport?: ReportView
}

/**
 * One row of the flow: something arrived, something was delegated, something left.
 *
 * One union rather than three lists because the only thing a reader wants is the
 * order they happened in. Split apart, "did she answer before or after the
 * dispatch" is a question the page cannot answer.
 */
export type FlowEntryView = FlowInboundView | FlowOutboundView | FlowDispatchView

/** The service this plugin renders. */
export interface PanelService {
  listTickets(filter?: { status?: TicketStatus }): TicketView[]
  getTicket(id: string): TicketView | undefined
  cancelTicket(id: string, reason: string): Promise<void>
  retryTicket(id: string): Promise<void>
  /** Live stage of one ticket; `undefined` once it ended. */
  stageOf(id: string): string | undefined
  /** Read-only: who may wake the bot is config, written through the config editor. */
  groupPolicy(): GroupPolicyView
  /** Read-only: what each live source says about itself right now. */
  sourceStatuses(): readonly SourceHealthView[]
  /** Read-only: every registered kind, including the ones with nothing running. */
  listSources?(): readonly SourceKindView[]
  /**
   * Tear one source down and bring it back up from the config it was given.
   *
   * Optional for the same reason {@link resetSession} is: test doubles only
   * implement the routes they exercise.
   */
  reconnectSource?(kind: string, instance: string): Promise<void>
  /**
   * Forget the resident conversation and start a new one.
   *
   * Optional because the panel is also mounted against test doubles that
   * only implement what a route under test needs.
   */
  resetSession?(): Promise<{ sessionId: string; tickets: number }>
  /**
   * Read the newest events, each with the traffic that led up to it.
   *
   * Optional for the same reason {@link resetSession} is: a test double only
   * implements the routes it exercises.
   */
  readFlow?(limit?: number): Promise<readonly MessageRecordView[]>
  /** Where this deployment keeps its state; the debug view shows the path. */
  readonly stateDir?: string
  /** The conversation currently resident, which resetting replaces. */
  readonly session?: { readonly sessionId: string }
  /** The dreaming package, when this profile mounted it. */
  readonly dreaming?: DreamingView
  /** The impression package's dossiers, when this profile mounted it. */
  readonly impressions?: ImpressionsView
}

/**
 * One addressable profile patch row, as the host config editor holds it.
 *
 * `options.id` is the row id the profile patch addresses (`super110-core`), and
 * `fiber.runtime.Config` is the row's live Schemastery schema — the only place a
 * form's field list can come from. A row without one has nothing to render.
 */
export interface ConfigRowEntry {
  readonly options: {
    readonly id: string
    readonly name: string
    /** The row's config as the profile patch stores it, before schema defaults. */
    readonly config?: unknown
  }
  readonly fiber?:
    | { readonly runtime?: { readonly Config?: unknown } | null }
    | null
    | undefined
}

/** One row's two layers: what the package ships next to what the profile says. */
export interface ConfigRowState {
  readonly entry: ConfigRowEntry
  /** The composed layer the package and its own patch contribute. */
  readonly inherited: Record<string, unknown>
  /** What the profile patch overrides, which is what an edit writes. */
  readonly override: Record<string, unknown>
}

/**
 * The host config editor.
 *
 * Config writes go through it and nowhere else, because it is the only writer
 * that does the whole job: the row's own schema validates the candidate, a file
 * lock plus an atomic write protect the document, and the row is reloaded through
 * the normal loader path so a change actually takes effect. Anything the panel
 * wrote itself would be a second, weaker copy of those four steps.
 */
export interface ConfigEditorService {
  /** Absolute path of the profile `cordis.patch.yml` this service edits. */
  readonly documentPath: string
  /** Every addressable row, with both of its layers. */
  configuration(): readonly ConfigRowState[]
  /**
   * Validate, persist and reload one row.
   *
   * @param entry - the row to edit, taken from {@link ConfigEditorService.configuration}.
   * @param change - derives the next raw config from the row's current raw config;
   *   throwing inside aborts the edit before anything is persisted.
   */
  edit(
    entry: ConfigRowEntry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

/** One provider route in the host model catalog. */
export interface LlmProviderInfo {
  readonly id: string
  readonly name: string
}

/** One model on a provider route, with the reasoning efforts it publishes. */
export interface LlmModelInfo {
  readonly id: string
  readonly name: string
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string }[]
    readonly defaultEffort?: string
  }
}

/** The host model catalog the panel's model picker reads. */
export interface LlmService {
  listProviders(): readonly LlmProviderInfo[]
  /** Rejects for a route that cannot enumerate models; the caller keeps the rest. */
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
}

/** One agent preset as the host roster names it. */
export interface AgentPresetInfo {
  readonly id: string
  /** Display name; the id stands in when the preset has none. */
  readonly name?: string
  /** Set when the preset failed to activate, which makes it unusable rather than unlisted. */
  readonly broken?: string
}

/**
 * The host agent-preset roster.
 *
 * Read instead of declared: a preset exists because a plugin registered it, so
 * the only honest list of what `workerAgentPreset` accepts is the live registry.
 * A schema can say the field is a string; it cannot say which strings.
 */
export interface AgentPresetService {
  list(): Promise<readonly AgentPresetInfo[]>
}

/** One switchable permission preset. */
export interface PermissionPresetInfo {
  readonly value: string
  readonly name: string
}

/** The host permission-preset catalog, read for the same reason as the roster above. */
export interface PermissionPresetService {
  catalog(): { readonly options: readonly PermissionPresetInfo[] }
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

export interface PanelBotRegistry {
  list(): readonly string[]
  get(id: string): PanelService | undefined
  name(id: string): string | undefined
}

export interface PanelBot {
  readonly id: string
  readonly name: string
}

export interface PanelConnection {
  requestRejection(request: PanelRequest): number | undefined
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
