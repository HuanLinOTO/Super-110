/**
 * The orchestration core, and the `ctx.super110` shell around it.
 *
 * {@link Orchestrator} holds every decision and depends on a plain context
 * object, so its behaviour is testable without booting cordis. {@link Super110}
 * is the thin service a plugin graph sees: it forwards, and owns nothing.
 *
 * Three responsibilities, in this order of importance:
 *
 * 1. **Admission.** A message reaches the model only after the deterministic
 *    gate says it may. Everything else is dropped with a recorded reason.
 * 2. **Interruption.** A person's new message outranks whatever the model was
 *    doing. The running turn is cancelled (queued work kept) and the message is
 *    handed over immediately — a bot that makes people wait for a slow tool call
 *    has the priorities backwards.
 * 3. **Registration.** Sources and tools attach here, so a new platform or a new
 *    capability is a package, not an edit to this file.
 *
 * @module @super110/core/service
 */

import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SuperSession } from './agent/super-session.ts'
import { SuperContext } from './agent/super-context.ts'
import { Supervisors } from './agent/supervisors.ts'
import type { Config } from './index.ts'
import type { AttachmentRef, Report, ThreadRef, Trigger } from './domain/model.ts'
import { threadKey, threadLabel } from './domain/model.ts'
import { parseListSpec } from './domain/list-spec.ts'
import type { HistoryEntry } from './source/contract.ts'
import { decideIngest, SeenTriggers, type DropReason, type ListenMode } from './ingest/gate.ts'
import { landImages } from './inbound/land.ts'
import { MessageLedger } from './journal/ledger.ts'
import type { MessageRecord } from './journal/ledger.ts'
import { ReplyOrchestrator } from './outbound/reply.ts'
import { SourceRouter } from './outbound/router.ts'
import { renderChannelStyle, renderInbound, type ContextMessage, type QuotedMessage } from './prompt/persona.ts'
import { SourceRegistry } from './source/registry.ts'
import type { DeliverReceipt, InboundEvent, OutboundMessage, SourceFactory, SourceHost, SourceInfo, SourceStatus } from './source/contract.ts'
import { Dispatcher } from './dispatch/dispatcher.ts'
import { WorkerPool } from './dispatch/pool.ts'
import { SubagentSpawner } from './dispatch/subagent-spawner.ts'
import { TicketBoard } from './dispatch/tickets.ts'
import { ExternalRuntime } from './external/runtime.ts'
import type { ExternalTicketService } from './external/contract.ts'
import { GuestCapabilities, installGuestBoundaries } from './external/capabilities.ts'
import { cancelTool, dispatchTool, retryTool, statusTool } from './tools/dispatch.ts'
import { waitTool } from './tools/wait.ts'
import { Watchdog } from './watchdog/watchdog.ts'
import { forwardTool, historyTool } from './tools/history.ts'
import { replyTool } from './tools/reply.ts'
import { tellTool } from './tools/tell.ts'
import { peekTool } from './tools/peek.ts'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import { BoardPersistence } from './persistence/board-store.ts'
import type { Ticket } from './domain/model.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    super110: Super110
  }
}

/**
 * One ticket as the outside world sees it.
 *
 * A projection rather than the record: the panel and the service methods must
 * not be able to hand out a mutable ticket, and the fields a reader needs are
 * fewer than the fields the board keeps.
 */
export interface TicketView {
  readonly id: string
  readonly revision: number
  readonly goal: string
  readonly stage: string
  readonly priority: Ticket['priority']
  readonly status: Ticket['status']
  readonly threads: readonly { key: string; channel: string; channelId: string; channelName?: string }[]
  readonly latestReport?: { kind: string; text: string; at: number }
  readonly heartbeatAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly ended?: { at: number; by: string; reason: string }
}

/** What one worker has been doing, projected for the model that has to say it. */
export interface WorkerPeekView {
  readonly ticketId: string
  readonly goal: string
  readonly stage: string
  /** Whether the ticket's assignment is running right now. */
  readonly running: boolean
  /** Milliseconds since the ticket last heard anything from the worker. */
  readonly quietMs: number
  readonly latestReport?: { readonly kind: string; readonly text: string; readonly at: number }
  /** Recent session events, oldest first, each already trimmed. Empty when unreadable. */
  readonly recent: readonly string[]
}

/**
 * The only global tools the resident session may use.
 *
 * A whitelist rather than a list of forbidden names because the two age in
 * opposite directions: a deny list is a snapshot of what this deployment
 * happened to install, so every new global tool — dsh's own or an adapter's —
 * arrives allowed and has to be remembered and added. An allow list can only
 * be wrong in the safe direction.
 *
 * The router's real tool set is its preset's assembly. Anything that does the
 * work is mounted there for the worker and never here, so the boundary is
 * structural; this list exists for what the boundary cannot express.
 *
 * Naming a tool that is not registered is harmless — it simply never matches.
 */
export const SUPERVISOR_ALLOW: readonly string[] = [
  // GitHub is the one platform whose conversations *are* the work items, so
  // reading one is part of answering rather than a delegation: without this,
  // "帮我看下那个 PR" wakes a worker to run one command nobody else needed.
  'github',
  // The presenter. md2img is a global row (that is where its settings live),
  // so without this the deny list would take it away from the one side that
  // speaks through it: an answer long enough to become one picture is still
  // an answer.
  //
  // generate_image is deliberately absent, and the absence is the point: the
  // router answers, it does not produce. A picture somebody asked for is a
  // piece of work, so it is delegated like any other, which also keeps an
  // image model's cost, latency and retries out of the answering path.
  'md2img',
  // Looking at a picture is answering, not working. A screenshot lands on disk
  // and the message says 「[图片]」; without this the router can only tell the
  // person it cannot see their picture — which is true of its toolset and false
  // of the deployment, and reads as an excuse.
  //
  // `read` is deliberately absent beside it: the same tool opens
  // local.patch.yml, which holds every credential this deployment has. A
  // picture is what the channel needs; arbitrary file text is not.
  'read_image',
  // The platform's whole interface, as one call. This is the one place the
  // router is trusted with an outward action that cannot be taken back, and the
  // reason is that the alternative is worse: without it, "把那个刷屏的禁言了"
  // wakes a worker to run one action for the router that is standing right
  // there. What keeps it honest is the adapter's `deniedActions` list, not this
  // line — that is where the actions with no way back are named.
  'super110_onebot',
  // The catalog of how to call it. A gateway without its reference is a tool
  // the router cannot use correctly, so the loader comes with it: tool-skill
  // publishes the catalog only to an agent that resolves its registration, so
  // naming `skill` here is what makes the session receive one at all.
  'skill',
]

/**
 * The PTC presentation transport.
 *
 * Not a tool a deployment registers: the executor synthesizes it, and
 * `tools.restrict` refuses to name it at all. Filtered out of the deny list
 * because denying the global layer wholesale would otherwise throw.
 */
const RESERVED_RUN_CODE = 'run_code'

/** What a deployment allows, as the panel edits it. */
export interface GroupPolicyView {
  /** Whether {@link GroupPolicyView.listen} admits or excludes. */
  readonly listenMode: ListenMode
  /** Conversations the list names, at either length of address. */
  readonly listen: readonly string[]
  readonly adminOnlyGroups: readonly string[]
  readonly owners: readonly string[]
}

/** One live source's health, as the panel's card draws it. */
export interface SourceHealthView {
  readonly kind: string
  readonly instance: string
  /** Absent when the source keeps no self-description. */
  readonly status?: SourceStatus
}

/** What happened to one inbound event. */
export type IngestOutcome = 'woken' | 'fanned-out' | `dropped-${DropReason}`

export interface OrchestratorOptions {
  readonly ctx: Context
  readonly config: Config
  readonly stateDir: string
}

export class Orchestrator {
  private readonly sources = new SourceRegistry()
  private readonly router = new SourceRouter()
  private readonly seen = new SeenTriggers()
  private readonly replies: ReplyOrchestrator
  private readonly board: TicketBoard
  private readonly pool: WorkerPool
  private readonly dispatcher: Dispatcher
  private readonly spawner: SubagentSpawner
  /**
   * The turn state of the deployment's own resident Super.
   *
   * One context, resolved for everything that names no Bot — a panel poke, a
   * legacy IM profile — so a Guest that hosts no product Bot behaves exactly as
   * it did when this was a handful of fields on this class.
   */
  private readonly resident: SuperContext
  /** One resident Super per product Bot, created on that Bot's first worker. */
  private readonly supervisors: Supervisors
  /** The turn state of every Bot that has done any work, keyed by Bot id. */
  private readonly contexts = new Map<string, SuperContext>()
  /** Route disposers, so stopping an instance also stops it receiving replies. */
  private readonly unbinds = new Map<string, () => void>()
  /** What each instance was started with, so {@link reconnectSource} can replay it. */
  private readonly sourceConfigs = new Map<string, unknown>()
  /** Packages watching every inbound event, including the ones nothing woke for. */
  private readonly observers = new Set<(trigger: Trigger, outcome: IngestOutcome) => void>()
  /** Every message in and out, written by the two paths that see them all. */
  private readonly ledger: MessageLedger
  private readonly watchdog: Watchdog
  private readonly persistence: BoardPersistence
  readonly external: ExternalRuntime | undefined
  readonly guestCapabilities: GuestCapabilities | undefined
  private recovering: Promise<void> | undefined

  constructor(private readonly options: OrchestratorOptions) {
    const { ctx, config } = options

    // Persistence first: the board's mutation hook is wired at construction, so
    // a ticket created in the first second of uptime is already durable.
    this.persistence = new BoardPersistence({
      ctx,
      log: (level, message) => this.hostLog(level, message),
    })
    this.board = new TicketBoard((ticket) => {
      if (ticket.external === undefined) this.persistence.saveTicket(ticket)
      else this.external?.changed(ticket)
    }, (ticket) => this.external?.persist(ticket))

    // Resolved once, because it is the same directory for the life of the
    // process: workers share it, and a path that moved under them mid-ticket
    // would split one job across two places.
    const workerWorkspace =
      config.workerWorkspace.trim() === '' ? join(options.stateDir, 'workspace') : config.workerWorkspace.trim()

    this.pool = new WorkerPool(config.maxWorkers)
    this.replies = new ReplyOrchestrator(this.router)

    this.spawner = new SubagentSpawner({
      ctx,
      // A worker is a child of the Super of the Bot it belongs to, so it can
      // only be spawned while that session is open — which is why the spawner
      // is handed a Bot-aware parent and a way to open it first.
      parent: (botId) => this.supervisors.of(botId).peek(),
      prepare: async (botId) => { if (botId !== undefined) await this.supervisors.of(botId).ensure() },
      agentPreset: config.workerAgentPreset,
      reasoningEffort: () => config.workerReasoningEffort,
      cwd: () => workerWorkspace,
    })
    this.dispatcher = new Dispatcher({
      board: this.board,
      pool: this.pool,
      spawner: this.spawner,
      mayLaunch: (ticket) => ticket.external === undefined || this.external?.mayLaunch(ticket) === true,
      onSettled: (ticket) => {
        // The outcome is delivered by Super, not injected into its inbox: a
        // report landing mid-turn would interrupt whatever it was saying.
        this.hostLog('info', `ticket ${ticket.id} settled: ${this.dispatcher.stageOf(ticket.id) ?? 'ended'}`)
      },
    })

    if (config.externalRuntime === true) {
      this.external = new ExternalRuntime({ stateDir: options.stateDir, board: this.board, dispatcher: this.dispatcher,
        isSourceLive: (kind, instance) => this.sources.get(kind, instance) !== undefined,
        onFault: () => this.hostLog('error', 'external runtime could not process durable work'),
        // A persona change is a change to that Bot's Super, not to a ticket.
        onBotConfigured: (botId) => { void this.forgetBot(botId) },
        talk: (input) => this.talkToSuper(input),
      })
      this.guestCapabilities = new GuestCapabilities(this.external)
    }

    this.watchdog = new Watchdog(
      {
        board: this.board,
        spawner: this.spawner,
        // The resident Super's own clock. A Bot's turn is not watched from here
        // yet: the loop still has one Super's timer, and giving it one per Bot
        // is a decision about the watchdog, not about turn state.
        superRunning: () => this.resident.session.peek()?.status === 'running',
        superTurnStartedAt: () => this.resident.lastWakeAt,
        cancelSuper: (reason) => {
          const agent = this.resident.session.peek()
          // Queued input survives: the turn is what is wedged, not the request.
          agent?.cancel({ kind: 'hook', reason }, { keepInbox: true })
        },
        wakeSuper: (tickets) => {
          this.nudgeSuper(tickets.filter(ticket => ticket.external === undefined))
        },
        progressOf: (sessionId) => this.workerProgress(sessionId),
      },
      {
        heartbeatTimeoutMs: config.heartbeatTimeoutMs,
        workerTurnTimeoutMs: config.workerTurnTimeoutMs,
        superTurnTimeoutMs: config.superTurnTimeoutMs,
        workerStallTimeoutMs: config.workerStallTimeoutMs,
      },
    )

    const residentSession = this.buildSuper(undefined)
    // One Super per product Bot. A Bot *is* its Super: its own session, persona,
    // workspace and memory, with NearBot's tickets as that Super's workers. The
    // resident Super above stays what it always was — the deployment's own.
    this.supervisors = new Supervisors({
      resident: residentSession,
      build: (botId) => this.buildSuper(botId),
    })
    // The default context, and the only one this deployment has until work names
    // a Bot: a panel poke and a legacy IM profile both resolve here.
    this.resident = new SuperContext(undefined, residentSession)

    // Both chokepoints write themselves down: admission for what came in, the
    // source router for what left. Nothing reads the ledger to make a decision,
    // which is what lets a lost line cost a row in the panel and nothing else.
    this.ledger = new MessageLedger({
      dir: join(options.stateDir, 'journal'),
      keepDays: config.ledgerDays,
    })
    this.observe((trigger, outcome) => {
      this.ledger.append({
        at: trigger.receivedAt,
        direction: 'in',
        thread: trigger.thread,
        sender: { id: trigger.sender.id, name: trigger.sender.name },
        text: trigger.text,
        attachments: trigger.attachments.length,
        verdict: outcome,
        messageId: trigger.id,
        addressed: trigger.addressed,
        origin: trigger.origin,
      })
    })
    this.router.observe((event) => {
      this.ledger.append({
        at: event.at,
        direction: 'out',
        thread: event.thread,
        text: event.message.text ?? '',
        attachments: event.message.attachments?.length ?? 0,
        verdict: event.ok ? 'sent' : 'failed',
        ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
        ...(event.error === undefined ? {} : { note: event.error }),
      })
    })
  }

  /**
   * The resident Super of this deployment, or of one Bot when a bot id is given.
   *
   * A Bot *is* its Super — its own session, persona, workspace and memory, with
   * that Bot's tickets as its workers. The session id, the workspace and the
   * state directory all hang off `stateDir`, so giving a Bot its own directory
   * is the whole of the separation: two Bots never resume each other, and a
   * persona change reaches only the Bot it was approved for.
   */
  private buildSuper(botId?: string): SuperSession {
    return new SuperSession({
      ctx: this.options.ctx,
      stateDir: botId === undefined ? this.options.stateDir : join(this.options.stateDir, 'bots', botId),
      maxTokens: this.options.config.maxOutputTokens,
      owners: this.options.config.owners,
      persona: botId === undefined ? this.options.config.persona : this.botPersona(botId),
      permissionPreset: this.options.config.permissionPreset,
      agentPreset: this.options.config.superAgentPreset,
      // One Bot, one Super, one durable session id: the resident prefix alone
      // would make every Bot a second writer of the same session.
      ...(botId === undefined ? {} : { sessionSeed: 'super110-bot-' + botId }),
      // Every seam below reads *this* Super's turn state, resolved when it is
      // called rather than captured: the context is created by whoever first
      // names this Bot, which can only happen after the session exists.
      situationalContext: () => this.situationalContext(this.contextOf(botId)),
      channelStyle: () => renderChannelStyle(this.contextOf(botId).lastThread?.source),
      selfIdentity: () => this.selfIdentities(),
      installTools: (agentCtx) => this.installSuperTools(this.contextOf(botId), agentCtx),
    })
  }

  /**
   * The approved persona of one Bot, as its Super will read it.
   *
   * Empty before `configureBot` arrives, and empty is a legitimate answer: a
   * Bot whose operator approved no persona speaks with the deployment's default
   * rather than with nothing.
   */
  private botPersona(botId: string): string {
    try { return this.external?.bot(botId).persona ?? '' } catch { return '' }
  }

  /**
   * The tools and prompt seams of one Super; every Bot's Super gets its own set.
   *
   * Bound to the context it is given rather than to this orchestrator: a tool
   * that read a field on the orchestrator would be reading whichever Super spoke
   * last, which is how one Bot's turn target or owed answer became another's.
   *
   * @param context - the Super whose turn state these closures resolve.
   * @param agentCtx - the agent scope they are registered on.
   */
  private installSuperTools(context: SuperContext, agentCtx: Context): void {
    this.applySupervisorBoundary(context, agentCtx)
    agentCtx.tools.register(
      replyTool({
        orchestrator: this.replies,
        currentThread: () => context.turnThread,
        resolveThread: (hint) => this.findThread(context, hint),
        awaiting: () => [...context.awaitingReply.values()],
        addressable: () => this.addressable(context),
        onReplied: (thread, kind) => {
          context.repliesSent += 1
          this.hostLog('info', `sent ${kind} to ${threadLabel(thread)}`)
          if (kind !== 'conclusion') return
          context.awaitingReply.delete(threadKey(thread))
          // The turn's question is answered, so the next wake has to name
          // its own source instead of inheriting this one: a panel poke
          // after a delivery must not speak into the last answered group.
          if (context.turnThread !== undefined && threadKey(context.turnThread) === threadKey(thread)) {
            context.turnThread = undefined
          }
          this.closeDelivered(thread)
        },
      }),
    )
    const shared = {
      dispatcher: this.dispatcher,
      board: this.board,
      currentThread: () => context.lastThread,
      stageOf: (ticketId: string) => this.dispatcher.stageOf(ticketId) ?? undefined,
    }
    agentCtx.tools.register(dispatchTool(shared))
    agentCtx.tools.register(statusTool(shared))
    agentCtx.tools.register(peekTool({ peek: (id) => this.peekWorker(id) }))
    agentCtx.tools.register(cancelTool(shared))
    agentCtx.tools.register(tellTool({ dispatcher: this.dispatcher }))
    agentCtx.tools.register(retryTool(shared))
    agentCtx.tools.register(waitTool({ board: this.board, stageOf: (id) => this.dispatcher.stageOf(id) ?? undefined }))
    agentCtx.tools.register(historyTool({
      read: (thread, count) => this.readHistory(thread, count),
      currentThread: () => context.lastThread,
      resolveThread: (hint) => this.findThread(context, hint),
      defaultCount: 20,
      maxCount: 50,
    }))
    agentCtx.tools.register(forwardTool({
      read: (thread, forwardId) => this.readForward(thread, forwardId),
      currentThread: () => context.lastThread,
      resolveThread: (hint) => this.findThread(context, hint),
    }))
  }

  /** The live resident session, when one is open. */
  get session(): SuperSession {
    return this.resident.session
  }

  /**
   * Open storage, open the resident session, and put back whatever was running.
   *
   * The order matters. Storage first, so a ticket created during recovery is
   * already durable; the session second, because a recovered ticket is a child
   * of that session; the sweep last, because it needs both.
   */
  async start(): Promise<void> {
    await (this.recovering ??= this.recover().then(() => {
      this.external?.open()
      this.external?.recover()
      this.external?.startClock()
    }))
  }

  /**
   * Restart the work a previous process was in the middle of.
   *
   * A worker is a subagent activation: it dies with the process. The ticket is
   * not, and it remembers the exact task text its worker was given — so
   * recovery re-runs that task instead of asking the model what it meant.
   *
   * @returns how many tickets were put back to work.
   */
  async recover(): Promise<number> {
    // Idempotent: `start` already opened it, and a direct call must work too.
    await this.persistence.open()
    // A worker is a child of the resident session, so the session has to exist
    // before anything can be restarted. Recovery from a cold call would
    // otherwise record every ticket as "worker failed to start".
    await this.resident.session.ensure()
    // A dedicated Guest consumes only its typed API, not tickets from a legacy IM profile.
    if (this.external !== undefined) return 0
    // Conversations first: they are what every reply needs, and they are worth
    // restoring even when the board is empty.
    const remembered = this.persistence.loadThreads()
    for (const record of remembered) this.resident.threads.set(record.key, record.thread)
    if (remembered.length > 0) {
      this.hostLog('info', `remembered ${remembered.length} conversation(s) from the last run`)
      this.resident.lastThread = remembered[remembered.length - 1]?.thread
    }
    const stored = this.persistence.loadTickets().filter(ticket => ticket.external === undefined)
    if (stored.length === 0) return 0
    this.board.hydrate(stored)
    const open = this.board.list({ status: 'open' })
    if (open.length === 0) return 0
    this.hostLog('info', `restored ${stored.length} ticket(s), ${open.length} still open`)
    let restarted = 0
    for (const ticket of open) {
      const back = await this.dispatcher.retry(ticket.id, '恢复：上一个进程的 worker 已不存在，按原任务重新派发')
      // Counted by "handed to a worker", not by "still running": a fast worker
      // can settle inside this loop, and the recovery still happened.
      if (back !== undefined) restarted += 1
    }
    return restarted
  }

  /**
   * Turn the router's tool boundary into a whitelist.
   *
   * dsh's registry only ever adds: a plugin mounted globally is visible to
   * every agent, and a preset can mount tools but never take a global one away.
   * The only subtraction is `tools.restrict`, and it takes names — so a deny
   * list is a snapshot of what this deployment happens to have installed, and
   * every new global tool arrives allowed. Denying the global layer wholesale
   * inverts that: the router's tools become its preset's assembly, while a
   * worker keeps inheriting every global tool with no configuration at all.
   *
   * Registered inside `setup`, which is the only place a scoped restriction is
   * legal: a context-global restriction would mask every agent, worker included.
   *
   * @param context - the Super whose prompt describes this boundary.
   * @param agentCtx - that session's own scope.
   */
  private applySupervisorBoundary(context: SuperContext, agentCtx: Context): void {
    const tools = agentCtx.tools as unknown as {
      restrict?: (filter: { deny?: string[] }) => () => void
      definitions?: (scope?: unknown) => readonly { name?: string }[]
    }
    if (typeof tools.restrict !== 'function' || typeof tools.definitions !== 'function') {
      this.hostLog('warn', 'tools.restrict()/definitions() unavailable: Super keeps the global tools it should not have')
      return
    }

    let forbidden: string[]
    try {
      // No scope: the global layer, which is the only thing a restriction may
      // name. Asking for the agent's own view would describe a half-built
      // world — the preset's tools mount after `setup` runs.
      forbidden = tools.definitions
        .call(agentCtx.tools)
        .map((entry) => entry.name ?? '')
        .filter((tool) => tool !== '' && tool !== RESERVED_RUN_CODE && !SUPERVISOR_ALLOW.includes(tool))
    } catch (error: unknown) {
      this.hostLog('warn', 'could not list the global tools: ' + (error instanceof Error ? error.message : String(error)))
      return
    }

    // Recorded even when nothing is denied, so the prompt describes this
    // deployment rather than the last one.
    context.forbiddenTools = forbidden

    if (forbidden.length === 0) {
      this.hostLog('info', 'super boundary: the global layer holds nothing beyond the whitelist')
      return
    }
    try {
      // One call, not one per name: the set is derived at this moment, so a
      // tool added later is the only thing that can leak, and nothing in this
      // deployment registers one after startup.
      tools.restrict({ deny: forbidden })
      this.hostLog('info', 'super cannot use: ' + forbidden.join(', '))
    } catch (error: unknown) {
      this.hostLog('warn', 'restriction refused: ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  /**
   * Start the watchdog on its own clock.
   *
   * Kept separate from {@link start} so the orchestration core never touches
   * cordis lifecycle itself — whoever owns the plugin fiber owns the timer.
   *
   * @returns a disposer that stops the loop.
   */
  startWatchdog(): () => void {
    // The sweep runs outside every agent turn: a loop that can be blocked by the
    // thing it repairs is not a control loop.
    const timer = setInterval(() => {
      try {
        void this.watchdog
          .sweep()
          .then((actions) => {
            for (const action of actions) {
              // A stall is that ticket's Bot's business: it is the Super that
              // has to say "可能卡住了" about work it owns.
              if (action.kind === 'stalled') this.contextOfTicket(action.ticketId).stalls.set(action.ticketId, action.reason)
              if (action.kind === 'resumed') this.contextOfTicket(action.ticketId).stalls.delete(action.ticketId)
              this.hostLog(action.kind === 'cancel-super' || action.kind === 'stalled' ? 'warn' : 'info', 'watchdog: ' + action.kind)
            }
          })
          .catch((error: unknown) => {
            this.hostLog('error', 'watchdog sweep failed: ' + (error instanceof Error ? error.message : String(error)))
          })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        this.hostLog('error', 'watchdog sweep failed: ' + detail)
      }
    }, this.options.config.watchdogIntervalMs)
    return () => clearInterval(timer)
  }

  /** Register one source kind. */
  registerSource(factory: SourceFactory): () => Promise<void> {
    return this.sources.register(factory)
  }

  /** Registered kinds with their live instances. */
  listSources(): SourceInfo[] {
    return this.sources.list()
  }

  /**
   * Start one configured source instance and route its replies.
   *
   * @param kind - registered kind name.
   * @param instance - instance name from configuration.
   * @param config - the instance's own configuration.
   */
  async startSource(kind: string, instance: string, config: unknown): Promise<void> {
    if (this.external !== undefined && kind !== 'nearbot') throw new Error('legacy Sources are unavailable in a dedicated Guest')
    // Kept before the dial, so a first attempt that fails is not a dead end: the
    // config is what a later reconnect replays.
    this.sourceConfigs.set(`${kind}/${instance}`, config)
    const host: SourceHost = {
      ingest: async (event) => {
        await this.ingest(kind, instance, event)
      },
      log: (level, message, detail) => {
        // Every level is printed: a source that silently fails to connect is
        // indistinguishable from one that is quietly working.
        const line = `[super110/${kind}/${instance}] ${level}: ${message}`
        if (detail === undefined) console.log(line)
        else console.log(line, detail)
      },
    }
    // Route first, start second: a source that ingests during start() must
    // already have somewhere for the reply to go.
    const source = await this.sources.create(kind, instance, config, host)
    const unbind = this.router.bind(kind, instance, source)
    try {
      await this.sources.activate(source)
      this.unbinds.set(`${kind}/${instance}`, unbind)
    } catch (error) {
      unbind()
      throw error
    }
  }

  /**
   * Tear one instance down and start it again from the config it was given.
   *
   * The one operation a person needs when a source is wedged: a token was
   * rotated, a platform's socket is half-dead, or the first dial failed before
   * the other end was up. Restarting the whole process would do the same thing
   * and take every other platform down with it.
   *
   * An instance that never came up is restartable here too — {@link startSource}
   * records the config before it dials — so a failed first attempt stays fixable
   * from the panel instead of waiting for a restart.
   *
   * @param kind - registered kind name.
   * @param instance - instance name from configuration.
   * @throws when this process was never told how to start that instance.
   */
  async reconnectSource(kind: string, instance: string): Promise<void> {
    const key = `${kind}/${instance}`
    const config = this.sourceConfigs.get(key)
    if (config === undefined) {
      throw new Error(`super110: source "${key}" was never started, so there is no config to retry`)
    }
    this.hostLog('info', 'reconnecting ' + key)
    await this.stopSource(kind, instance)
    await this.startSource(kind, instance, config)
  }

  /** Stop one source instance and release its routes. */
  async stopSource(kind: string, instance: string): Promise<void> {
    const key = `${kind}/${instance}`
    this.unbinds.get(key)?.()
    this.unbinds.delete(key)
    await this.sources.stop(kind, instance)
  }

  /**
   * Admit one inbound event.
   *
   * @param kind - source kind that reported it.
   * @param instance - that kind's instance name.
   * @param event - the normalized inbound event.
   * @returns what happened to it.
   */
  async ingest(kind: string, instance: string, event: InboundEvent): Promise<IngestOutcome> {
    const outcome = await this.admit(kind, instance, event)
    return outcome
  }

  /**
   * Watch every inbound event and what the gate decided about it.
   *
   * The seam a feature needs to look at traffic the bot itself ignores: an
   * ambient message wakes nothing, and a package whose whole job is deciding
   * whether a conversation deserves attention has to see exactly those.
   *
   * Observers run after the decision, so one cannot change it. They are called
   * for every outcome, including the ones the gate called noise, because "the
   * bot said nothing" is the input such a package reasons about.
   *
   * @param handler - called once per inbound event.
   * @returns a disposer.
   */
  observe(handler: (trigger: Trigger, outcome: IngestOutcome) => void): () => void {
    this.observers.add(handler)
    return () => {
      this.observers.delete(handler)
    }
  }

  /** Hand one outcome to the observers before the caller sees it. */
  private finish(trigger: Trigger, outcome: IngestOutcome): IngestOutcome {
    this.tellObservers(trigger, outcome)
    return outcome
  }

  private tellObservers(trigger: Trigger, outcome: IngestOutcome): void {
    for (const handler of this.observers) {
      try {
        handler(trigger, outcome)
      } catch (error: unknown) {
        // An observer is a guest here: one that throws must not cost the
        // admission it was watching.
        this.hostLog(
          'warn',
          'an ingest observer threw: ' + (error instanceof Error ? error.message : String(error)),
        )
      }
    }
  }

  /** The admission path proper; {@link ingest} wraps it with the observers. */
  private async admit(kind: string, instance: string, event: InboundEvent): Promise<IngestOutcome> {
    // External Source delivery never supplies prompt authority. Only the typed, leased API does.
    if (kind === 'nearbot' || this.external !== undefined) return 'dropped-not-authorized'
    const trigger: Trigger = {
      ...event,
      id: `${kind}/${instance}/${event.eventId}`,
      receivedAt: Date.now(),
    }

    // A message arrives from a person, and a person talks to no Bot in
    // particular: an inbound trigger resolves to the deployment's own Super.
    const resident = this.resident

    // Asked once and remembered: two places below need it — whether the gate
    // wakes Super, and whether a fanned-out message also gets answered — and two
    // calls could disagree if a source's answer moved between them.
    const called = this.calledBySource(trigger)

    const config = this.options.config
    const decision = decideIngest({
      trigger,
      policy: {
        listenMode: config.listenMode ?? 'allowlist',
        listen: config.listen ?? [],
        adminOnlyGroups: config.adminOnlyGroups ?? [],
        owners: config.owners,
        admins: config.admins ?? [],
        permissionPolicy: config.permissionPolicy ?? {},
      },
      seen: this.seen,
      called: () => called,
      followedThreads: this.followedThreads(),
    })
    if (decision.action === 'drop') {
      // A conversation that cleared the listening list is one the bot may speak
      // in, even when this particular message was not a request for it. Writing
      // it down is what lets a later "send that to the Feishu chat" resolve to
      // an address instead of "I cannot see that conversation".
      //
      // `not-listening` is the one drop that must stay unremembered: that is a
      // place the deployment deliberately kept the bot out of, and handing the
      // model an address there is the bug, not the fix.
      if (decision.reason !== 'not-listening') this.remember(resident, trigger.thread)
      // Logged because "the bot did not answer" is the question an operator
      // actually asks, and a dropped trigger is the most common answer. Without
      // this line the only evidence is silence.
      this.hostLog(
        'info',
        'dropped ' + decision.reason + ' from ' + threadLabel(trigger.thread) +
          ' (event ' + event.eventId + ')',
      )
      return this.finish(trigger, `dropped-${decision.reason}`)
    }

    this.seen.add(trigger.id)
    this.remember(resident, trigger.thread)
    // Pictures are stored here, before either consumer sees them: the model is
    // the only one that can read one, and it reads them by path.
    const attachments = await this.land(trigger.attachments)
    // "The picture they just sent" is the most common reference a person means,
    // and asking them for a path instead would be a bot pretending not to see.
    resident.lastAttachments = attachments.flatMap((entry) => (entry.path === undefined ? [] : [entry.path]))
    // A quote is a pointer, and both consumers of this message — the worker it
    // fans out to and the router that answers it — need the same resolved
    // words. Resolved once here, before either of them is built.
    const quoted = await this.resolveQuote(trigger)
    // The lead-up is fetched rather than remembered: only the messages that
    // get here are worth the round trip, and ambient traffic never does.
    const context = await this.readLeadUp(trigger, event.eventId)

    // A ticket already following this thread owns the message: it goes to that
    // worker instead of waking Super, which is what keeps a long job in one
    // conversation from re-litigating the request on every follow-up.
    const followers = this.board.followers(trigger.thread).filter((id) => {
      const ticket = this.board.get(id)
      return ticket?.workerSessionId !== undefined
    })
    if (followers.length > 0) {
      const text = renderInbound({
        thread: trigger.thread,
        sender: trigger.sender,
        text: trigger.text,
        addressed: called,
        at: trigger.receivedAt,
        ...(quoted === undefined ? {} : { quoted }),
        ...(context.length === 0 ? {} : { context }),
        attachments,
      })
      for (const id of followers) {
        const ticket = this.board.get(id)
        const sessionId = ticket?.workerSessionId
        const signal = this.dispatcher.signalOf(id)
        if (sessionId === undefined || signal === undefined) continue
        try {
          await this.spawner.send(sessionId, text, signal)
        } catch (error) {
          // A worker that cannot take the message is a failed ticket, not a
          // reason to lose the person's message silently.
          this.board.report(id, {
            kind: 'failed',
            text: `投递失败：${error instanceof Error ? error.message : String(error)}`,
            at: Date.now(),
          })
        }
      }
      // A message that called the bot does not stop at the worker. The worker
      // needs it as context, but answering the person is still Super's job —
      // swallowing it here would leave a person talking to a bot that went quiet
      // because it happened to have work in progress. Ambient traffic stops here:
      // a worker following a group should not make the bot chattier.
      if (!called) return this.finish(trigger, 'fanned-out')
    }

    const handle = await resident.session.ensure()
    const agent = handle.agent
    if (agent.status === 'running') {
      // Queued work is kept: the person's message joins the next turn instead of
      // discarding whatever the model had already accepted.
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    }

    agent.followup(
      createUserMessage({
        content: [
          {
            type: 'text',
            text: renderInbound({
              thread: trigger.thread,
              sender: trigger.sender,
              text: trigger.text,
              addressed: trigger.addressed,
              at: trigger.receivedAt,
              ...(quoted === undefined ? {} : { quoted }),
              ...(context.length === 0 ? {} : { context }),
              attachments,
            }),
          },
        ],
        // The whole address, not just the summary line: the panel draws this
        // card and has to name the platform, the conversation and the person
        // without parsing a sentence back into fields.
        source: {
          kind: 'super110',
          form: 'notice',
          summary: boundContextSummary(
            `${trigger.thread.channel} ${trigger.thread.channelId} ← ${trigger.sender.name}`,
          ),
          sourceKind: trigger.thread.source,
          threadKey: threadKey(trigger.thread),
          addressed: trigger.addressed,
          platform: trigger.thread.source,
          instance: trigger.thread.instance,
          channel: trigger.thread.channel,
          channelId: trigger.thread.channelId,
          ...(trigger.thread.channelName === undefined ? {} : { channelName: trigger.thread.channelName }),
          senderId: trigger.sender.id,
          senderName: trigger.sender.name,
          attachments: attachments.length,
          // The words themselves, and the lead-up behind them. The transcript
          // renders this card, and the alternative — showing the model's own
          // wire format, tags and all — is a person reading XML in a chat window.
          text: trigger.text,
          ...(typeof quoted === 'object'
            ? { quoted: { who: quoted.sender.name, text: quoted.text } }
            : {}),
          ...(context.length === 0
            ? {}
            : { context: context.map((entry) => ({ at: entry.at, who: entry.sender.name, text: entry.text })) }),
        },
      }),
    )
    // This turn was woken by a message from exactly this conversation, so it is
    // what a reply without a target means. Recorded beside the debt, not
    // derived from it: what is owed and what this turn is about are two facts,
    // and reading the second off the first is how one group's answer landed in
    // another's chat.
    resident.awaitingReply.set(threadKey(trigger.thread), trigger.thread)
    resident.turnThread = trigger.thread
    resident.lastWakeAt = Date.now()
    this.remindUnansweredTurn(resident, agent, trigger.thread)
    return this.finish(trigger, 'woken')
  }

  /**
   * Send what Super said when it forgot to route it through the tool.
   *
   * Assistant text is never delivered on its own, and that is deliberate: an
   * uncontrolled outbound surface is what made the old bot a wall of text. But
   * the failure on the other side is worse than any wording this codebase would
   * have rejected. A freshly reset session has no history to teach it the habit,
   * so a model that answers in prose and stops leaves the person staring at a
   * chat window that never moves — and from their side that is not "the model
   * chose prose", it is "she stopped talking".
   *
   * This used to deliver the model's own prose as the answer — a "floor" under
   * the one exit, for a session too fresh to know the habit. On 2026-11-19 that
   * floor spoke into a real group: a turn answered the owner's private chat
   * three times as asked, then mentioned "查完了，私聊发你了：…渠道名…" in prose,
   * and the floor delivered that aside to the group the wake came from. The
   * prose was a note to itself; the guess that made it a message was this code.
   *
   * So it no longer speaks. A turn that ends without using the tool gets told
   * that it did, and decides for itself whether a person is owed anything —
   * which is the one judgement the model can make and this loop cannot. The
   * reminder names the conversations still waiting, addresses included, so
   * answering it is one copy rather than a lookup.
   *
   * Only an inbound wake arms this (see {@link admit}), and the reminder starts
   * a turn that arms nothing: a model that stays silent after being told once
   * is not nagged in a loop.
   *
   * @param context - whose turn is ending; only this Super's debt and replies
   *   are counted, or one Bot's delivery would silence another's reminder.
   * @param agent - that Super's agent, whose idleness marks the end of the turn.
   * @param thread - the conversation that wake was for.
   */
  private remindUnansweredTurn(
    context: SuperContext,
    agent: { whenIdle?: () => Promise<void> },
    thread: ThreadRef,
  ): void {
    // A host without the seam (or a test double) simply has no reminder.
    if (typeof agent.whenIdle !== 'function') return
    const sentAtWake = context.repliesSent
    void agent
      .whenIdle()
      .then(() => {
        // The exit was used, somewhere, for something. Whether that was enough
        // is the model's call, not a rule about which thread got the words.
        if (context.repliesSent !== sentAtWake) return
        // Answered or retired by other means: there is nothing to remind about.
        if (!context.awaitingReply.has(threadKey(thread))) return
        const waiting = [...context.awaitingReply.values()]
        this.hostLog('warn', 'super ended a turn without replying; reminding it (' + String(waiting.length) + ' waiting)')
        this.notify(
          '<notice>这一轮你一条消息都没发。' +
            '还在等你回话的是：' + waiting.map(threadLabel).join('、') + '。' +
            '该回就用 super110_reply 发（to 直接抄上面的地址）；这一轮本来就不需要说话，就忽略这条。</notice>',
          '这一轮没有回话',
          thread,
          context.botId,
        )
      })
      .catch((error: unknown) => {
        this.hostLog('warn', 'unanswered-turn check failed: ' + (error instanceof Error ? error.message : String(error)))
      })
  }

  /**
   * How far a worker's own session has got.
   *
   * Read through `sessionQuery` when the deployment mounted it, because a
   * subagent has no channel back to this process — its log is the only evidence
   * that it is doing anything at all.
   *
   * @param sessionId - the worker's session.
   * @returns the last event's sequence, or undefined when nobody can say.
   */
  private async workerProgress(sessionId: string): Promise<number | undefined> {
    const query = this.options.ctx.get?.('sessionQuery') as
      | {
          observeSession?: (id: string) => Promise<{ readonly cursor: number } & Partial<Disposable>>
        }
      | undefined
    if (typeof query?.observeSession !== 'function') return undefined
    try {
      const observation = await query.observeSession(sessionId)
      const cursor = observation.cursor
      observation[Symbol.dispose]?.()
      return cursor
    } catch (error: unknown) {
      // A worker session that cannot be read is not a fault in this loop: it may
      // have been cleaned up, or the query backend is still warming.
      this.hostLog(
        'warn',
        'could not read worker session ' + sessionId + ': ' + (error instanceof Error ? error.message : String(error)),
      )
      return undefined
    }
  }

  /**
   * Tell the resident session that finished work is waiting to be delivered.
   *
   * A notice, not a person's words: there is nothing to answer, one thing to do.
   * It names the tickets so the model does not have to read the whole board to
   * find out what changed.
   *
   * One wake per Bot: a ticket is a Bot's worker, so its result is that Bot's
   * to deliver. Handing every finished ticket to whichever Super comes first is
   * how one Bot offers another's work to a stranger — the same rule the spawner
   * follows when it picks a parent for a worker.
   *
   * @param tickets - open tickets whose newest report is a result.
   */
  private nudgeSuper(tickets: readonly Ticket[]): void {
    if (tickets.length === 0) return
    const byBot = new Map<string | undefined, Ticket[]>()
    for (const ticket of tickets) {
      const botId = ticket.external?.botId
      const group = byBot.get(botId)
      if (group === undefined) byBot.set(botId, [ticket])
      else group.push(ticket)
    }
    for (const [botId, group] of byBot) {
      const lines = group.map((ticket) => ticket.id + '（' + ticket.goal + '）').join('、')
      // The ticket knows who asked, so the nudge says where the answer belongs.
      // One conversation among them and it is the default target; several, and
      // the wake names no room at all — a turn that covers two groups cannot pick
      // one of them to speak in.
      const threads = new Map<string, ThreadRef>()
      for (const ticket of group) {
        for (const entry of ticket.threads) threads.set(entry.key, entry.thread)
      }
      const only = threads.size === 1 ? [...threads.values()][0] : undefined
      this.notify(
        '<notice>下属已经干完，结果还没交给人：' + lines +
          '。用 super110_status 看它的报告，把结果回给问你的人；已经回过的跳过。</notice>',
        '下属完成 ' + group.map((ticket) => ticket.id).join('、'),
        only,
        botId,
      )
    }
  }

  /**
   * One line from a running worker.
   *
   * The line always lands on the ticket — the board, the panel and the next
   * prompt all read it from there — and it *also* wakes Super, both kinds.
   * Waking only on `blocked` was the first design and it was wrong: Super is the
   * one part of this system that speaks, and a worker that talks to nobody is a
   * worker talking to itself.
   *
   * Waking is not the same as owing an answer: `remindUnansweredTurn` is armed
   * by a message from a person and never by `notify`, so a turn woken here can
   * end in silence without being chased. The notice says that out loud, because
   * a model that reads "your worker reported" and feels obliged to tell somebody
   * turns every progress line into a message to a group.
   *
   * `blocked` rather than a new report kind for the waiting case: it already
   * means "stopped until somebody answers", it is what `super110_wait` treats as
   * settled, and it needs no migration for tickets already on disk.
   *
   * @param input - the calling worker session, what it said, whether it waits.
   * @returns the ticket it landed on and how the line was filed.
   */
  reportFromWorker(input: {
    readonly sessionId: string
    readonly text: string
    readonly needReply: boolean
  }): { ok: true; ticketId: string; kind: 'progress' | 'blocked' } | { ok: false; reason: 'no-ticket' } {
    const ticket = this.board.ofWorker(input.sessionId)
    if (ticket === undefined) return { ok: false, reason: 'no-ticket' }
    const now = Date.now()
    const kind = input.needReply ? 'blocked' : 'progress'
    this.board.report(
      ticket.id,
      { kind, text: input.needReply ? '下属在等答复：' + input.text : input.text, at: now },
      now,
    )
    // A NearBot ticket's own Super is not woken from here yet, and the reason is
    // not the ticket: it is that this Guest has no route to deliver a NearBot
    // reply through. A Bot told "go and tell them" would be handed one way out
    // and no way back, so the notice stays with the Super that has a route.
    if (ticket.external !== undefined) return { ok: true, ticketId: ticket.id, kind }
    // One conversation among the ticket threads makes that conversation the
    // default target; several, and the wake names no room at all.
    const only = ticket.threads.length === 1 ? ticket.threads[0]?.thread : undefined
    const head = '下属 ' + ticket.id + '（' + ticket.goal.slice(0, 40) + '）'
    this.notify(
      input.needReply
        ? '<notice>' + head + '停下来等答复：' + input.text +
          '。要回它就 super110_tell；答案要给人看就 super110_reply。</notice>'
        : '<notice>' + head + '报了一句进展：' + input.text +
          '。这是进展，不必回话；只有用户该知道的事才用 super110_reply 说出去。</notice>',
      (input.needReply ? '下属等答复 ' : '下属进展 ') + ticket.id,
      only,
    )
    return { ok: true, ticketId: ticket.id, kind }
  }

  /** Steer one running worker. */
  tellWorker(id: string, message: string): ReturnType<Dispatcher['tell']> {
    return this.dispatcher.tell(id, message)
  }

  /**
   * What a ticket's worker has been doing, as evidence for Super to summarise.
   *
   * The rows are deliberately raw: who is talking to a person is Super's model,
   * and a second summarising call would add latency, cost and a prompt that
   * drifts. This only bounds the evidence — how many rows, how long each.
   *
   * @param id - ticket id.
   * @param limit - how many recent session events to describe.
   * @returns the view, or undefined when there is no such ticket.
   */
  async peekWorker(id: string, limit = 10): Promise<WorkerPeekView | undefined> {
    const ticket = this.board.get(id)
    if (ticket === undefined) return undefined
    const latest = ticket.reports.at(-1)
    return {
      ticketId: ticket.id,
      goal: ticket.goal,
      stage: this.dispatcher.stageOf(ticket.id) ?? 'unknown',
      running: ticket.assignment?.status === 'running',
      quietMs: Math.max(0, Date.now() - ticket.heartbeatAt),
      ...(latest === undefined ? {} : { latestReport: { kind: latest.kind, text: latest.text, at: latest.at } }),
      recent: await this.workerLastEvents(ticket.workerSessionId, limit),
    }
  }

  /**
   * The last few things a worker's own session did.
   *
   * `sessionQuery` is optional — a deployment without it keeps working, it just
   * cannot answer this question, and saying nothing is better than inventing
   * "it is idle".
   */
  private async workerLastEvents(sessionId: string | undefined, limit: number): Promise<readonly string[]> {
    if (sessionId === undefined) return []
    const query = this.options.ctx.get?.('sessionQuery') as
      | {
          listEvents?: (id: string) => Promise<readonly { seq: number }[]>
          readEvent?: (request: {
            sessionId: string
            seq: number
            before?: number
          }) => Promise<{ events: readonly unknown[] }>
        }
      | undefined
    if (typeof query?.listEvents !== 'function' || typeof query.readEvent !== 'function') return []
    try {
      const events = await query.listEvents(sessionId)
      const last = events.at(-1)
      if (last === undefined) return []
      const window = await query.readEvent({ sessionId, seq: last.seq, before: Math.max(0, limit - 1) })
      const rows: string[] = []
      for (const event of window.events) {
        const type = (event as { type?: string }).type ?? 'event'
        // extractSessionEventText knows the first-party semantic events and
        // returns '' for anything else, so an unknown event would silently
        // drop out of the evidence. The data snapshot is the fallback: less
        // pretty, never empty when there is something to see. It also throws on
        // an event it half-recognizes (a tool/call without the parts it expects),
        // and one such event must not cost us the whole window.
        const semantic = this.semanticTextOf(event).replace(/\s+/g, ' ').trim()
        const text =
          semantic !== ''
            ? semantic
            : JSON.stringify((event as { data?: unknown }).data ?? '')
                .replace(/\s+/g, ' ')
                .replace(/["{}]/g, '')
                .trim()
        if (text === '') continue
        rows.push(type + ': ' + text.slice(0, 160))
      }
      return rows
    } catch (error: unknown) {
      this.hostLog(
        'warn',
        'could not read worker session ' + sessionId + ': ' + (error instanceof Error ? error.message : String(error)),
      )
      return []
    }
  }

  /**
   * The extractor's answer for one event, or '' when it gives none.
   *
   * @param event - one session event, of any vintage.
   * @returns semantic text; empty when this build does not know this event.
   */
  private semanticTextOf(event: unknown): string {
    try {
      return extractSessionEventText(event as never)
    } catch {
      return ''
    }
  }

  /**
   * One person's words to one Bot's Super.
   *
   * A Bot *is* its Super, so this is the conversation itself: no ticket is
   * created and no worker is spawned. The Super answers through its own tools
   * and the reply leaves by the thread's source, exactly like an IM message —
   * which is why the adapter that calls this must also be that source.
   *
   * @param input.botId - the Bot being spoken to.
   * @param input.thread - the conversation the words arrived in; a reply with
   *   no target means this thread.
   * @param input.text - what the person said.
   * @param input.sender - who said it, as the Super will read it.
   */
  async talkToSuper(input: { botId: string; thread: ThreadRef; text: string; sender: { id: string; name: string } }): Promise<void> {
    const context = this.contextOf(input.botId)
    const handle = await context.session.ensure()
    const agent = handle.agent
    if (agent.status === 'running') agent.cancel({ kind: 'user' }, { keepInbox: true })
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: renderInbound({ thread: input.thread, sender: input.sender, text: input.text, addressed: true, at: Date.now() }) }],
        source: {
          kind: 'super110',
          form: 'notice',
          summary: boundContextSummary(`${input.thread.channel} ${input.thread.channelId} ← ${input.sender.name}`),
          sourceKind: input.thread.source,
          threadKey: threadKey(input.thread),
          addressed: true,
          platform: input.thread.source,
          instance: input.thread.instance,
          channel: input.thread.channel,
          channelId: input.thread.channelId,
          ...(input.thread.channelName === undefined ? {} : { channelName: input.thread.channelName }),
          senderId: input.sender.id,
          senderName: input.sender.name,
          attachments: 0,
          text: input.text,
        },
      }),
    )
    context.awaitingReply.set(threadKey(input.thread), input.thread)
    context.turnThread = input.thread
    // Remembered as well as owed: the dispatch, history and forward tools address the room
    // from `lastThread`, so without this a Super could answer here but not hand work out of it.
    this.remember(context, input.thread)
    context.lastWakeAt = Date.now()
    this.remindUnansweredTurn(context, agent, input.thread)
    this.hostLog('info', 'spoke to bot ' + input.botId.slice(0, 8) + ' in ' + threadLabel(input.thread))
  }

  /**
   * Put one notice into the resident session's inbox.
   *
   * The seam a package needs to say something Super cannot learn from the
   * board: a finished result, or a conversation that looks worth joining.
   *
   * @param text - the notice, already phrased for the model.
   * @param summary - one line for the transcript row; defaults to the text.
   * @param thread - the conversation this notice is about, when it is about
   * one. A notice that names its room makes a reply without a target mean that
   * room; one that names none (a panel poke, a topic nobody wrote in) leaves
   * the default empty, which is the only honest answer for "say it somewhere".
   * @param botId - the product Bot this notice is for; omitted is the
   * deployment's own resident Super, which is what a panel poke and every
   * legacy IM wake mean. A Bot whose Super is not open yet has no inbox here:
   * its first worker opens it.
   */
  notify(text: string, summary?: string, thread?: ThreadRef, botId?: string): void {
    const context = this.contextOf(botId)
    const agent = context.session.peek()
    if (agent === undefined) return
    context.turnThread = thread
    // A notice starts a turn too, so the watchdog's clock for "how long has
    // this turn been running" starts here rather than inheriting the age of the
    // turn that finished before it.
    context.lastWakeAt = Date.now()
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text }],
        source: {
          kind: 'super110',
          form: 'notice',
          summary: boundContextSummary(summary ?? text),
          sourceKind: 'super110',
          notice: true,
        },
      }),
    )
    this.hostLog('info', 'notified super: ' + (summary ?? text).slice(0, 60))
  }

  /**
   * The turn state of one Super.
   *
   * The one place a Bot id becomes a context, so every path that has to name a
   * Super — an inbound trigger and a panel poke resolve to the resident one, a
   * ticket resolves to its Bot's — answers the same question the same way.
   *
   * @param botId - the product Bot, or undefined for the resident Super.
   * @returns that Super's context, created with its Super on first use.
   */
  private contextOf(botId: string | undefined): SuperContext {
    if (botId === undefined) return this.resident
    const existing = this.contexts.get(botId)
    if (existing !== undefined) return existing
    // Built together with the Bot's Super: a context and the session it belongs
    // to must never come from two different generations of that Bot.
    const created = new SuperContext(botId, this.supervisors.of(botId))
    this.contexts.set(botId, created)
    return created
  }

  /**
   * Drop one Bot's Super, and the turn state that belonged to it.
   *
   * The approved persona is a prompt section of that Super, so a changed
   * persona has to reach a new session: a live one would keep saying the old.
   * The turn state goes with it rather than surviving into a different mind —
   * a target or a debt the retired session named is not something its successor
   * was ever told about, and the Bot's next worker opens a fresh one.
   *
   * @param botId - the Bot whose Super is being replaced.
   */
  private async forgetBot(botId: string): Promise<void> {
    this.contexts.delete(botId)
    await this.supervisors.forget(botId)
  }

  /**
   * The turn state of the Bot a ticket's work belongs to.
   *
   * A ticket is a Bot's worker, so everything the board says about it — a stall,
   * a finished result — is that Bot's to read and to say.
   *
   * @param ticketId - the ticket to resolve.
   */
  private contextOfTicket(ticketId: string): SuperContext {
    return this.contextOf(this.board.get(ticketId)?.external?.botId)
  }

  /**
   * Threads a live worker is following.
   *
   * A trigger in one of these is not ambient: that worker asked for this
   * conversation, so the message belongs to it whether or not anybody addressed
   * the bot. The gate admits it, the fan-out below hands it over, and Super
   * still stays out — `called` is false, so the message ends at the worker.
   */
  private followedThreads(): ReadonlySet<string> {
    const keys = new Set<string>()
    for (const ticket of this.board.list({ status: 'open' })) {
      // A ticket queued behind the slot limit has no worker to tell yet; it
      // starts reading the thread once it has one.
      if (ticket.workerSessionId === undefined) continue
      for (const entry of ticket.threads) keys.add(entry.key)
    }
    return keys
  }

  /**
   * Whether this event is calling the bot, as its own source judges it.
   *
   * A source that does not answer, or one whose answer throws, falls back to the
   * snapshot taken while normalizing. A broken `admits` must cost an admission
   * rule, not somebody's sentence.
   *
   * @param trigger - the admitted event.
   * @returns whether a person is talking to the bot here.
   */
  private calledBySource(trigger: Trigger): boolean {
    const source = this.sources.get(trigger.thread.source, trigger.thread.instance)
    if (source?.admits === undefined) return trigger.addressed
    try {
      return source.admits(trigger)
    } catch (error: unknown) {
      this.hostLog(
        'warn',
        'admits failed on ' + trigger.thread.source + '/' + trigger.thread.instance + ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
      return trigger.addressed
    }
  }

  /**
   * Land every picture of one message on disk, in one place.
   *
   * Two callers need it — the message being answered and the message it quotes —
   * and they must agree on the directory: the model reads both by path, in the
   * same turn.
   *
   * @param attachments - what the source delivered.
   * @returns one entry per input; anything that could not be fetched is unchanged.
   */
  private async land(attachments: readonly AttachmentRef[]): Promise<readonly AttachmentRef[]> {
    if (attachments.length === 0) return []
    return landImages(attachments, { dir: join(this.options.stateDir, 'inbox') })
  }

  /**
   * Resolve the message a trigger quotes, if it quotes one.
   *
   * A failure becomes `'unavailable'` rather than an error: a quote the
   * deployment cannot read must not stop a person's message from reaching the
   * model, and it must not be silently dropped either — the model has to know
   * the difference between "no quote" and "a quote I cannot see".
   *
   * @param trigger - the inbound event; its thread names the source.
   * @returns the quoted message, `'unavailable'`, or undefined for no quote.
   */
  private async resolveQuote(trigger: Trigger): Promise<QuotedMessage | 'unavailable' | undefined> {
    if (trigger.replyTo === undefined) return undefined
    const source = this.sources.get(trigger.thread.source, trigger.thread.instance)
    if (source?.message === undefined) return 'unavailable'
    try {
      const entry = await source.message(trigger.thread, trigger.replyTo)
      if (entry === undefined) return 'unavailable'
      // The quoted message's pictures are landed beside the words: quoting a
      // screenshot is how a person points at one, and a quote that carries only
      // 「[图片]」 leaves the model saying it cannot see what it was asked about.
      const attachments = await this.land(entry.attachments)
      return { sender: entry.sender, text: entry.text, at: entry.at, attachments }
    } catch (error: unknown) {
      this.hostLog('warn', 'quote lookup failed on ' + trigger.thread.source + '/' + trigger.thread.instance + ': ' + (error instanceof Error ? error.message : String(error)))
      return 'unavailable'
    }
  }

  /**
   * Read back what was said in this conversation just before a message.
   *
   * Bounded by configuration and by `clip` at render time: a window that grows
   * with the group's chatter is a prompt that grows with it.
   *
   * @param trigger - the inbound event; its thread names the conversation.
   * @param eventId - platform id of the trigger itself, excluded from the answer.
   * @returns earlier messages, oldest first; empty when nothing is available.
   */
  private async readLeadUp(trigger: Trigger, eventId: string): Promise<readonly ContextMessage[]> {
    const window = this.options.config.leadUpCount ?? 0
    if (window <= 0) return []
    // One row more than the window, so this message can be recognized and dropped.
    const recent = await this.readHistory(trigger.thread, window + 1)
    if (recent === 'unreadable') return []
    return recent.filter((entry) => entry.id !== eventId).slice(-window)
  }

  /**
   * Read one conversation's recent messages from whichever source owns it.
   *
   * `'unreadable'` rather than a throw, because two callers want different
   * things from that fact: the lead-up quietly omits itself, and the history
   * tool says so out loud so the model stops pretending it remembers.
   *
   * @param thread - the conversation to read.
   * @param count - the most rows to return.
   * @returns messages oldest first, or `'unreadable'`.
   */
  private async readHistory(thread: ThreadRef, count: number): Promise<readonly HistoryEntry[] | 'unreadable'> {
    const source = this.sources.get(thread.source, thread.instance)
    if (source?.history === undefined) return 'unreadable'
    try {
      return await source.history(thread, count)
    } catch (error: unknown) {
      this.hostLog('warn', 'history read failed on ' + thread.source + '/' + thread.instance + ': ' + (error instanceof Error ? error.message : String(error)))
      return 'unreadable'
    }
  }

  /**
   * Expand one merged-forward chat record through the source that owns it.
   *
   * @param thread - the conversation the record was posted in.
   * @param forwardId - id carried by the forward element.
   * @returns the contained messages, or `'unreadable'`.
   */
  private async readForward(thread: ThreadRef, forwardId: string): Promise<readonly HistoryEntry[] | 'unreadable'> {
    const source = this.sources.get(thread.source, thread.instance)
    if (source?.forward === undefined) return 'unreadable'
    try {
      return await source.forward(thread, forwardId)
    } catch (error: unknown) {
      this.hostLog('warn', 'forward read failed on ' + thread.source + '/' + thread.instance + ': ' + (error instanceof Error ? error.message : String(error)))
      return 'unreadable'
    }
  }

  /**
   * Forget the conversation: its history, its tickets and its queued replies.
   *
   * The session is the conversation, so it is retired rather than emptied. The
   * board goes with it — a ticket is a request made in this conversation, and
   * leaving sixteen finished ones behind makes a reset look like it did
   * nothing. A running worker belongs to the conversation too, so it is
   * cancelled first: its report would otherwise land on a ticket that no
   * longer exists.
   *
   * @returns the session that replaced it, and how many tickets went.
   */
  async resetSession(): Promise<{ sessionId: string; tickets: number }> {
    if (this.external !== undefined) throw new Error('external runtime does not allow panel reset')
    for (const ticket of this.board.list({ status: 'open' })) {
      await this.dispatcher.cancel(ticket.id, '对话已重置').catch(() => undefined)
    }
    const dropped = this.board.clear()
    void this.persistence.forget(dropped)
    // A reset is about this conversation — the deployment's own — so it clears
    // the resident Super's turn state and none of another Bot's.
    this.resident.awaitingReply.clear()
    this.resident.lastAttachments = []
    this.resident.lastThread = undefined
    this.resident.turnThread = undefined
    const sessionId = await this.resident.session.reset()
    await this.resident.session.ensure()
    this.hostLog('info', `conversation reset; ${dropped.length} ticket(s) dropped, new session ${sessionId}`)
    return { sessionId, tickets: dropped.length }
  }

  /**
   * The conversation last spoken on.
   *
   * Published so a feature that keeps per-conversation state — a memory hint,
   * a per-group rule — can ask which conversation it is decorating, instead of
   * keeping its own copy of the last inbound thread and drifting from this one.
   *
   * @returns the thread, or undefined before the first message and after a reset.
   */
  get currentThread(): ThreadRef | undefined {
    return this.resident.lastThread
  }

  /** Owner ids, exactly as configured. */
  get owners(): readonly string[] {
    return this.options.config.owners
  }

  /**
   * The permission preset this deployment gives its agents.
   *
   * Published for the same reason as {@link owners}: dreaming opens a session of
   * its own and has to run it under the same rules. A second copy of the answer
   * in that package's config would be a second truth about what an agent may
   * touch, and the copy nobody edited would be the one a dream ran under.
   */
  get permissionPreset(): string {
    return this.options.config.permissionPreset
  }

  /**
   * What this Super is doing right now, rendered into the prompt each request.
   *
   * Deliberately terse: a report line, a stage, and one instruction. A summary
   * that grows with the work is the same failure the process card had — noise a
   * person scrolls past, then noise the model scrolls past.
   *
   * Only that Super's own work appears: a Bot's Super reads its own tickets and
   * its own stalls, and the resident one reads what nobody's Bot owns. Listing
   * another Bot's work in this prompt would hand one mind the other's business.
   *
   * @param context - the Super whose prompt is being rendered; the resident one
   *   by default, which is what a caller outside this class means.
   * @returns the section text, or an empty string when nothing is running.
   */
  situationalContext(context: SuperContext = this.resident): string {
    // What the workers have and the router does not — first, because it is true
    // whether or not anything is running, and because a router reasoning from
    // its own toolset will deny the deployment a capability it delegates
    // perfectly well. One told a worker "there is no text-to-image tool this
    // time" and pushed it into drawing with System.Drawing.
    const handover =
      context.forbiddenTools.length === 0
        ? []
        : [
            '【你的下属】',
            '它们各有自己的会话，装的是另一套工具；全局工具里它们有而你没有的是：' + context.forbiddenTools.join('、') + '。',
            '它们另外还有 shell、文件读写、检索和后台任务。要画图、要网页原文、要读写文件、要在某个目录里跑命令，就派活给它们，不要因为自己手上没有就说做不到。',
          ]

    const open = this.board.list({ status: 'open' }).filter(ticket => ticket.external?.botId === context.botId)
    if (open.length === 0) return handover.join('\n')
    const lines = open.slice(0, 8).map((ticket) => {
      const stage = this.dispatcher.stageOf(ticket.id) ?? 'unknown'
      const latest = ticket.reports.at(-1)
      const tail =
        latest === undefined
          ? '还没回报'
          : latest.kind + ': ' + latest.text.replace(/\s+/g, ' ').slice(0, 60)
      return '- ' + ticket.id + ' [' + stage + '] ' + ticket.goal.slice(0, 50) + ' — ' + tail
    })
    const hidden = open.length - lines.length
    // Anything a worker said it is waiting on is the one thing Super must not
    // forget: the work is stopped until a person answers, so the reminder has
    // to be in the prompt even when the ticket list is long.
    const waiting = open
      .filter((ticket) => ticket.reports.at(-1)?.questioned === true)
      .slice(0, 5)
      .map((ticket) => '- ' + ticket.id + ' 在等人回答：' + (ticket.reports.at(-1)?.text ?? '').replace(/\s+/g, ' ').slice(0, 60))
    // A worker whose session stopped advancing. Said out loud because the
    // alternative is Super reporting "还在做" about work that stopped moving ten
    // minutes ago — the one answer that is worse than silence.
    const stalled = [...context.stalls.entries()]
      .slice(0, 5)
      .map(([id, reason]) => '- ' + id + '：' + reason + '，可能卡住了')

    return [
      ...(handover.length === 0 ? [] : [...handover, '']),
      '【正在进行的活】',
      ...lines,
      ...(stalled.length === 0 ? [] : ['', '【看起来卡住的】', ...stalled]),
      ...(hidden > 0 ? ['（还有 ' + hidden + ' 件未列出）'] : []),
      ...(waiting.length > 0 ? ['', '【卡在等人回答】', ...waiting] : []),
      '',
      '这些活是下属代理在做，你不用自己动手。要用结果就用 super110_reply 说给人听，要停就 super110_cancel，要知道它现在在干什么就用 super110_peek，要它改方向就用 super110_tell。',
    ].join('\n')
  }

  /**
   * The accounts this bot is signed in as, as prompt lines.
   *
   * Read from what each source reports about itself rather than from config:
   * the uid is whatever the platform says, and the nickname is whatever it is
   * today. A source that has not connected yet contributes nothing, which is
   * the honest answer — and the reason this is a function rather than a value.
   *
   * @returns one `platform/instance: name(uid)` line per connected source.
   */
  selfIdentities(): readonly string[] {
    const rows: string[] = []
    for (const source of this.sourceStatuses()) {
      const self = source.status?.self
      if (self === undefined) continue
      rows.push('- ' + source.kind + '/' + source.instance + '：' + self.name + '(' + self.id + ')')
    }
    return rows
  }

  /** One ticket, projected for readers outside the board. */
  private view(ticket: Ticket): TicketView {
    const latest = ticket.reports.at(-1)
    return {
      id: ticket.id,
      revision: ticket.revision,
      goal: ticket.goal,
      stage: this.dispatcher.stageOf(ticket.id) ?? 'unknown',
      priority: ticket.priority,
      status: ticket.status,
      threads: ticket.threads.map((entry) => ({
        key: entry.key,
        channel: entry.thread.channel,
        channelId: entry.thread.channelId,
        ...(entry.thread.channelName === undefined ? {} : { channelName: entry.thread.channelName }),
      })),
      ...(latest === undefined ? {} : { latestReport: { kind: latest.kind, text: latest.text, at: latest.at } }),
      heartbeatAt: ticket.heartbeatAt,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      ...(ticket.ended === undefined ? {} : { ended: { ...ticket.ended } }),
    }
  }

  /** Every ticket this deployment knows about. */
  listTickets(filter: { status?: Ticket['status'] } = {}): TicketView[] {
    const stored = filter.status === undefined ? this.board.list() : this.board.list({ status: filter.status })
    return stored.map((ticket) => this.view(ticket))
  }

  /** One ticket, or undefined when the id is unknown. */
  getTicket(id: string): TicketView | undefined {
    const ticket = this.board.get(id)
    return ticket === undefined ? undefined : this.view(ticket)
  }

  /**
   * Every report one ticket ever filed, in order.
   *
   * Deliberately not a field on {@link TicketView}: that projection is what the
   * model reads through `super110_status`, and handing it the whole report trail
   * would bury the one line that matters under a transcript. The caller here is
   * an offline reader — dreaming has to decide whether a failure is recurring,
   * and cannot do that from the latest report alone.
   *
   * @param id - ticket id.
   * @returns the reports, or an empty array when the ticket is unknown.
   */
  listTicketReports(id: string): readonly Report[] {
    return this.board.get(id)?.reports ?? []
  }

  /** The stage of one ticket. */
  stageOf(id: string): string | undefined {
    return this.dispatcher.stageOf(id) ?? undefined
  }

  /**
   * Stop one ticket for good.
   *
   * @param id - ticket id.
   * @param reason - recorded on the ticket and shown to whoever asks why.
   */
  async cancelTicket(id: string, reason: string): Promise<TicketView | undefined> {
    const ticket = this.board.get(id)
    if (ticket === undefined) return undefined
    const ended = await this.dispatcher.cancel(id, reason)
    return this.view(ended)
  }

  /**
   * End the ticket whose result a conclusion just delivered.
   *
   * A ticket is the work, not the record. Once its result has gone out to the
   * people who asked, nothing waits on it: leaving it open is what made 等人
   * mean "nobody will ever look at this", because the stage table had a row
   * for a result awaiting a person and no action that answered it.
   *
   * Only the newest ready ticket of that thread closes. One conclusion
   * delivers one piece of work; a second ready ticket is a second answer, and
   * closing it here would claim something nobody said.
   *
   * @param thread - the conversation that just received a conclusion.
   */
  private closeDelivered(thread: ThreadRef): void {
    const delivered = this.board.delivered(thread)
    if (delivered === undefined) return
    this.board.end(delivered.id, 'super', '结论已发出', Date.now())
    this.hostLog('info', `closed ${delivered.id}: its result went out to ${threadLabel(thread)}`)
  }

  /**
   * Run one ticket again.
   *
   * Used by the panel after a failed worker and by startup recovery; the task
   * text is the one the previous worker got, not a reconstruction.
   *
   * @param id - ticket id.
   */
  async retryTicket(id: string): Promise<TicketView | undefined> {
    const ticket = await this.dispatcher.retry(id, '重试：按原任务再跑一次')
    return ticket === undefined ? undefined : this.view(ticket)
  }

  /**
   * What this deployment allows, as the panel shows it.
   *
   * Read-only on purpose: the three lists are config fields, so the one way to
   * change them is the Settings page writing the profile patch. A setter here
   * would be a second answer that outlives the config it shadowed.
   */
  groupPolicy(): GroupPolicyView {
    const config = this.options.config
    return {
      listenMode: config.listenMode ?? 'allowlist',
      listen: [...(config.listen ?? [])],
      adminOnlyGroups: [...(config.adminOnlyGroups ?? [])],
      owners: [...(config.owners ?? [])],
    }
  }

  /**
   * Health of every live source, as the panel draws it.
   *
   * Read-only for the same reason {@link Orchestrator.groupPolicy} is: the page
   * reports, the source owns the measurement.
   *
   * @returns one row per running source, in kind then instance order.
   */
  sourceStatuses(): readonly SourceHealthView[] {
    return this.sources.live().map((source) => ({
      kind: source.kind,
      instance: source.instance,
      ...(source.status === undefined ? {} : { status: source.status() }),
    }))
  }

  /** Local paths of the attachments on the message being answered. */
  currentAttachments(): string[] {
    return [...this.resident.lastAttachments]
  }

  /** Deliver one outbound message through the source that owns the thread. */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    return this.router.deliver(thread, message)
  }

  /**
   * Read the flow: the newest events, each with the traffic that led up to it.
   *
   * By event rather than by line, because that is the unit a person thinks in.
   * "The last two hundred messages" of a busy group is ten minutes of chatter
   * with nothing in it; "the last two hundred things that happened" is the day.
   *
   * The only read access there is. Nothing inside this process consumes the
   * ledger — it exists so a person can ask "did she answer that" without
   * reading a session transcript.
   *
   * @param limit - how many events to return.
   * @returns events and their lead-up, in no particular order.
   */
  readFlow(limit: number = 200): Promise<readonly MessageRecord[]> {
    return this.ledger.readFlow(limit)
  }

  /** Release every source route, every running ticket, and the resident session. */
  async dispose(): Promise<void> {
    await this.external?.close()
    for (const [key, unbind] of this.unbinds) {
      unbind()
      this.unbinds.delete(key)
    }
    for (const ticket of this.board.list({ status: 'open' })) {
      // Unload is not a person's decision, so the tickets end as watched, not
      // as called off.
      if (ticket.external === undefined) this.board.end(ticket.id, 'watchdog', 'super110 is shutting down', Date.now())
    }
    try {
      // Every Bot's Super first: each holds a session whose log has to be closed
      // before the store behind it goes away.
      await this.supervisors.disposeAll()
      await this.resident.session.dispose()
    } finally { this.external?.disposeStore() }
    // Drained after the session closes so a ticket ended by the shutdown above
    // is part of what lands on the medium.
    await this.persistence.flush().catch(() => undefined)
    await this.persistence.close()
  }

  private hostLog(level: 'info' | 'warn' | 'error', message: string): void {
    // Every level prints. An operator asking "why did the bot not answer" needs
    // the info lines most of all, and a level that swallows them turns the
    // observability into decoration.
    const line = `[super110] ${message}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
  }

  private remember(context: SuperContext, thread: ThreadRef): void {
    context.lastThread = thread
    context.threads.set(threadKey(thread), thread)
    // Written down as well as remembered: a conversation is the only address a
    // reply can go to, and losing every one of them on restart is how the bot
    // ends up telling a person "I cannot see that conversation" about a room it
    // was talking in five minutes ago.
    this.persistence.rememberThread(thread, Date.now())
  }

  /**
   * Run one worker with no ticket behind it.
   *
   * The seam a speculative feature needs: real work, in the same workspace and
   * with the same tools, that nobody is waiting for and that can be discarded.
   *
   * @param job - task text and label.
   * @returns the settled output, or why there is none.
   */
  spawnDetached(job: { label: string; task: string; signal?: AbortSignal }): Promise<{
    ok: boolean
    output: string
    reason?: string
  }> {
    return this.spawner.spawnDetached(job)
  }

  /**
   * Every conversation this deployment may address.
   *
   * Two sources and no third: the threads this process has actually heard from,
   * and the listening list in the config. The listening list is the deployment's
   * own statement of where the bot belongs, so a conversation on it is
   * addressable before anyone has spoken there — without that fallback "tell the
   * owner" is impossible on a fresh boot, because nobody has messaged this
   * process yet, and a model told "unknown target" has no way to fix it.
   *
   * A bare id in the list contributes nothing here: it does not say which
   * instance or which kind of conversation, and the guess that used to fill those
   * in ("whatever spoke last") is how a QQ group number became a Telegram chat.
   * A conversation someone has written in is already in the map above; one that
   * nobody has written in has to be named in full to be addressable.
   *
   * One list feeds both the resolver and the refusal message, so the model is
   * never told "not allowed" and "available" about the same id.
   *
   * @param context - the Super that may speak; its own conversations only, so
   *   one Bot is never handed another's address as a target.
   * @returns the addressable threads, seen ones first.
   */
  private addressable(context: SuperContext): ThreadRef[] {
    const out = new Map<string, ThreadRef>()
    for (const thread of context.threads.values()) out.set(threadKey(thread), thread)
    // A denylist names conversations the bot must stay out of, so folding it into
    // the addressable set would hand the model a target it may not speak in.
    if ((this.options.config.listenMode ?? 'allowlist') === 'denylist') return [...out.values()]
    for (const raw of this.options.config.listen ?? []) {
      const parsed = parseListSpec(raw)
      if (parsed?.source === undefined || parsed.instance === undefined || parsed.channel === undefined) continue
      const thread: ThreadRef = {
        source: parsed.source,
        instance: parsed.instance,
        channel: parsed.channel,
        channelId: parsed.channelId,
      }
      const key = threadKey(thread)
      if (!out.has(key)) out.set(key, thread)
    }
    return [...out.values()]
  }

  /**
   * Resolve a model-supplied hint: the full address, or a short one it copied
   * from somewhere older.
   *
   * The short forms (`group:100`, a bare `100`) are only an address when they
   * point at exactly one conversation. A channel id is unique within a platform
   * and nowhere else — a QQ group number is a number a Telegram private chat
   * can also be — so two matches mean the hint names no room at all, and the
   * honest answer is "unknown target, here is the list" rather than the room
   * that happened to be remembered first.
   *
   * @param context - the Super resolving the hint, which bounds the search to
   *   the conversations that Super may address.
   * @param hint - what the model wrote in to.
   */
  private findThread(context: SuperContext, hint: string): ThreadRef | undefined {
    const trimmed = hint.trim()
    if (trimmed === '') return undefined
    const short: ThreadRef[] = []
    for (const thread of this.addressable(context)) {
      if (threadLabel(thread) === trimmed || threadKey(thread) === trimmed) return thread
      if (`${thread.channel}:${thread.channelId}` === trimmed || thread.channelId === trimmed) short.push(thread)
    }
    return short.length === 1 ? short[0] : undefined
  }
}

/** Options carried into the service shell. */
export interface Super110Options {
  readonly config: Config
  readonly stateDir: string
}

/** The service a plugin graph sees; it forwards to {@link Orchestrator}. */
export class Super110 extends Service {
  private readonly core: Orchestrator
  private readonly options: Super110Options

  constructor(ctx: Context, options: Super110Options) {
    super(ctx, 'super110')
    this.options = options
    this.core = new Orchestrator({ ctx, config: options.config, stateDir: options.stateDir })
  }

  /**
   * Where this deployment keeps its state.
   *
   * Published because a package that owns files underneath must not re-derive
   * the rule from DSH_HOME: two answers to the question of where state lives is
   * how a deployment ends up with a memory tree nobody reads.
   */
  get stateDir(): string {
    return this.options.stateDir
  }

  /**
   * Owner ids, exactly as configured.
   *
   * Published for the same reason as {@link stateDir}: a package that has to
   * agree with the core about who an owner is must read the same list, not a
   * copy that a profile edit will leave behind.
   */
  get owners(): readonly string[] {
    return this.core.owners
  }

  get session(): SuperSession {
    return this.core.session
  }

  start(): Promise<void> {
    return this.core.start()
  }

  startWatchdog(): () => void {
    return this.core.startWatchdog()
  }

  /** Trusted guest adapter only; absent unless the operator explicitly enables it. */
  get external(): ExternalTicketService | undefined { return this.core.external }

  get guestCapabilities(): GuestCapabilities | undefined { return this.core.guestCapabilities }

  installGuestBoundaries(ctx: Context): void {
    if (this.core.external !== undefined && this.core.guestCapabilities !== undefined) {
      installGuestBoundaries(ctx, this.core.external, this.core.guestCapabilities)
    }
  }

  /** Every ticket, projected for readers outside the core. */
  listTickets(filter: { status?: Ticket['status'] } = {}): TicketView[] {
    return this.core.listTickets(filter)
  }

  /** One ticket by id. */
  getTicket(id: string): TicketView | undefined {
    return this.core.getTicket(id)
  }

  /** Every report a ticket filed. For offline readers, not for the model. */
  listTicketReports(id: string): readonly Report[] {
    return this.core.listTicketReports(id)
  }

  /** The conversation last spoken on, if any. */
  get currentThread(): ThreadRef | undefined {
    return this.core.currentThread
  }

  /**
   * Attach a contribution to the resident conversation.
   *
   * The seam a feature package needs to put something into the bot's own
   * prompt or tool list. See {@link SuperSession.useAgent}.
   *
   * @param hook - receives the resident agent's scoped context.
   * @returns a disposer for a hook that has not fired yet.
   */
  useSuperAgent(hook: (agentCtx: Context) => void): () => void {
    return this.core.session.useAgent(hook)
  }

  /** The stage of one ticket. */
  stageOf(id: string): string | undefined {
    return this.core.stageOf(id)
  }

  /** Stop one ticket for good. */
  cancelTicket(id: string, reason: string): Promise<TicketView | undefined> {
    return this.core.cancelTicket(id, reason)
  }

  /** Run one ticket again with the task its worker already had. */
  retryTicket(id: string): Promise<TicketView | undefined> {
    return this.core.retryTicket(id)
  }

  /** Watch every inbound event, including the ones nothing woke for. */
  observe(handler: (trigger: Trigger, outcome: IngestOutcome) => void): () => void {
    return this.core.observe(handler)
  }

  /** Put one notice into one Super's inbox: the resident one unless a Bot is named. */
  notify(text: string, summary?: string, thread?: ThreadRef, botId?: string): void {
    this.core.notify(text, summary, thread, botId)
  }

  /** One line from a running worker: filed on its ticket and Super woken for it. */
  reportFromWorker(input: {
    readonly sessionId: string
    readonly text: string
    readonly needReply: boolean
  }): ReturnType<Orchestrator['reportFromWorker']> {
    return this.core.reportFromWorker(input)
  }

  /** Run one worker with no ticket behind it. */
  spawnDetached(job: { label: string; task: string; signal?: AbortSignal }): Promise<{
    ok: boolean
    output: string
    reason?: string
  }> {
    return this.core.spawnDetached(job)
  }

  /** The wake policy this deployment is running with. */
  groupPolicy(): GroupPolicyView {
    return this.core.groupPolicy()
  }

  /** What every live source says about itself right now. */
  sourceStatuses(): readonly SourceHealthView[] {
    return this.core.sourceStatuses()
  }

  /** Forget the conversation: its history, its tickets and its queued replies. */
  resetSession(): Promise<{ sessionId: string; tickets: number }> {
    return this.core.resetSession()
  }

  /** Local paths attached to the message currently being answered. */
  currentAttachments(): string[] {
    return this.core.currentAttachments()
  }

  /** The newest events, each with the traffic that led up to it. */
  readFlow(limit?: number): Promise<readonly MessageRecord[]> {
    return this.core.readFlow(limit)
  }

  registerSource(factory: SourceFactory): () => Promise<void> {
    return this.core.registerSource(factory)
  }

  listSources(): SourceInfo[] {
    return this.core.listSources()
  }

  startSource(kind: string, instance: string, config: unknown): Promise<void> {
    return this.core.startSource(kind, instance, config)
  }

  stopSource(kind: string, instance: string): Promise<void> {
    return this.core.stopSource(kind, instance)
  }

  reconnectSource(kind: string, instance: string): Promise<void> {
    return this.core.reconnectSource(kind, instance)
  }

  ingest(kind: string, instance: string, event: InboundEvent): Promise<IngestOutcome> {
    return this.core.ingest(kind, instance, event)
  }

  deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    return this.core.deliver(thread, message)
  }

  dispose(): Promise<void> {
    return this.core.dispose()
  }
}
