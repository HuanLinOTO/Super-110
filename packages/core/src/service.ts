/**
 * The orchestration core, and the `ctx.super110` shell around it.
 *
 * {@link Orchestrator} holds every decision and depends on a plain context
 * object, so its behaviour is testable without booting cordis. {@link Super110}
 * owns the lifecycle of those orchestrators.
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

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SuperSession } from './agent/super-session.ts'
import type { Config } from './index.ts'
import { BotConfig, DEFAULT_BOT_ID } from './bot-config.ts'
import type { Report, ThreadRef, Ticket, Trigger, WorkerArtifact, WorkerFile } from './domain/model.ts'
import { replyAddress, threadKey, threadLabel } from './domain/model.ts'
import { isCompletedUiInteraction } from './domain/ui-evidence.ts'
import { decideIngest, SeenTriggers } from './ingest/gate.ts'
import { MessageLedger } from './journal/ledger.ts'
import type { MessageRecord } from './journal/ledger.ts'
import { ReplyOrchestrator, type ReplyInput, type ReplyKind } from './outbound/reply.ts'
import { ReplyDrafts } from './outbound/reply-draft.ts'
import { SlashCommands, type SlashAction, type SlashCatalog } from './inbound/slash.ts'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { SourceRouter } from './outbound/router.ts'
import { renderChannelStyle, renderInbound } from './prompt/persona.ts'
import { SourceRegistry } from './source/registry.ts'
import type { DeliverReceipt, InboundEvent, OutboundMessage, Source, SourceFactory, SourceHost, SourceInfo } from './source/contract.ts'
import { Dispatcher, firstClarificationOffset, type DispatchRequest } from './dispatch/dispatcher.ts'
import { WorkerPool } from './dispatch/pool.ts'
import { SubagentSpawner } from './dispatch/subagent-spawner.ts'
import type { WorkerSpawner } from './dispatch/spawner.ts'
import { TicketBoard } from './dispatch/tickets.ts'
import { cancelTool, dispatchTool, retryTool, statusTool, type DispatchToolOptions } from './tools/dispatch.ts'
import { waitTool } from './tools/wait.ts'
import { Watchdog } from './watchdog/watchdog.ts'
import { forwardTool, historyTool } from './tools/history.ts'
import { replyTool } from './tools/reply.ts'
import { tellTool } from './tools/tell.ts'
import { askPersonTool } from './tools/ask-person.ts'
import { waitsForReply, type WorkerMilestone } from './tools/report.ts'
import { peekTool } from './tools/peek.ts'
import { BoardPersistence } from './persistence/board-store.ts'
import { errorMessage } from './error.ts'
import { WorkerSessionReader } from './agent/worker-session-reader.ts'
import { SourceReader } from './source/reader.ts'
import { ThreadDirectory } from './outbound/thread-directory.ts'
import type { GroupPolicyView, IngestOutcome, SourceHealthView, TicketView, WorkerPeekView } from './views.ts'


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
  'super110_nearbot_promise',
  'super110_nearbot_close_promise',
  'super110_nearbot_redate_promise',
  'super110_nearbot_list_promises',
  'super110_nearbot_create_schedule',
  'super110_nearbot_list_schedules',
  'super110_nearbot_delete_schedule',
  'super110_nearbot_list_peers',
  'super110_nearbot_send_peer',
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
  'super110_nearbot_present_file',
  // The catalog of how to call it. A gateway without its reference is a tool
  // the router cannot use correctly, so the loader comes with it: tool-skill
  // publishes the catalog only to an agent that resolves its registration, so
  // naming `skill` here is what makes the session receive one at all.
  'skill',
  // Who am I talking to. A dossier is a fact about the person in front of the
  // router, and reading it is part of answering: "她刚被那个项目折磨完" is not
  // work to delegate, it is the difference between a reply and a template.
  // Registered globally so workers keep it too — a worker writing for a
  // specific person needs the same file.
  'super110_impression',
]

/**
 * The PTC program transport.
 *
 * Not a tool a deployment registers: a PTC root registry synthesizes it, and
 * `tools.restrict` refuses to name it at all. Filtered out of the deny list
 * because denying the global layer wholesale would otherwise throw.
 */
const RESERVED_RUN_CODE = 'run_code'

/**
 * How many parked asides one deployment carries into its next turn.
 *
 * Bounded because the other end of it is a bot nobody spoke to all week
 * greeting the first person who does with an essay.
 */
const HELD_ASIDE_LIMIT = 8

export interface OrchestratorOptions {
  readonly ctx: Context
  readonly config: Config
  readonly stateDir: string
  readonly bot?: BotConfig
  readonly legacy?: boolean
  readonly workerSpawner?: WorkerSpawner
}

export class Orchestrator {
  private readonly sources = new SourceRegistry()
  private readonly router: SourceRouter
  private readonly seen = new SeenTriggers()
  private readonly replies: ReplyOrchestrator
  private readonly slash: SlashCommands
  private readonly drafts = new ReplyDrafts({
    target: (to) => this.draftTarget(to),
    draft: (thread, text) => this.sources.get(thread.source, thread.instance)?.draft?.(thread, text),
  })
  private readonly board: TicketBoard
  private readonly pool: WorkerPool
  private readonly dispatcher: Dispatcher
  private readonly spawner: WorkerSpawner
  private readonly localSpawner: SubagentSpawner
  private readonly superSession: SuperSession
  private readonly workerSessions: WorkerSessionReader
  private readonly reader: SourceReader
  private readonly directory: ThreadDirectory
  /** Route disposers, so stopping an instance also stops it receiving replies. */
  private readonly unbinds = new Map<string, () => void>()
  /** What each instance was started with, so {@link reconnectSource} can replay it. */
  private readonly sourceConfigs = new Map<string, unknown>()
  private lastThread: ThreadRef | undefined
  /**
   * The conversation this turn was woken *for*, as opposed to the one that
   * happens to be waiting.
   *
   * These are two different questions and only one of them can be answered by
   * looking at the queue: with one group waiting and a worker reporting back
   * from another, "the only conversation waiting" is the wrong room. Every wake
   * names its own source — a person's message names its thread, a finished
   * ticket names the threads it was filed for, a panel poke names none — so the
   * default target is a fact carried by the wake rather than a guess about the
   * queue. Cleared when its conclusion goes out, and undefined when the wake
   * covers several conversations: then nothing may be assumed.
   *
   * The queue was the wrong oracle twice over. On 2026-11-16 "the last thread
   * seen" answered a panel poke into two real groups, one of them a stranger's;
   * the harder case was quieter — one group waiting while a worker reported
   * back from another, where "the only conversation waiting" is a room that
   * asked nothing and the group that did is left reading silence.
   */
  private turnThreads: readonly ThreadRef[] = []
  private turnReplied = false

  private get turnThread(): ThreadRef | undefined {
    return !this.turnReplied && this.turnThreads.length === 1 ? this.turnThreads[0] : undefined
  }

  private startTurn(threads: readonly ThreadRef[]): void {
    this.turnThreads = threads
    this.turnReplied = false
  }
  /** Attachments of the message being answered, so "session" can mean the picture they just sent. */
  private lastAttachments: string[] = []
  /**
   * Global tools the router is denied, which is exactly what its workers have
   * and it does not.
   *
   * Kept because the router has to be told: one that reasons from its own
   * toolset concludes the deployment cannot do what it delegates perfectly well.
   */
  private forbiddenTools: readonly string[] = []
  /**
   * Tickets whose worker's session stopped moving.
   *
   * Kept off the ticket on purpose: writing it there would mean a board mutation
   * from a loop that only observes, and it would move the heartbeat this check
   * exists to distrust.
   */
  private readonly stalls = new Map<string, string>()
  /**
   * Tickets whose cancellation must not be announced.
   *
   * A reset or a shutdown ends every ticket at once: there is nothing to resume
   * and nobody left to decide, so waking Super about each one would be noise on
   * the way out the door.
   */
  private readonly quietTerminations = new Set<string>()
  /** Packages watching every inbound event, including the ones nothing woke for. */
  private readonly observers = new Set<(trigger: Trigger, outcome: IngestOutcome) => void>()
  /** Every message in and out, written by the two paths that see them all. */
  private readonly ledger: MessageLedger
  private readonly watchdog: Watchdog
  private readonly persistence: BoardPersistence
  /**
   * Messages that have not been answered yet, keyed by reply address.
   *
   * Super carries every group's conversation at once, so "reply to the newest
   * message" is not a routing rule — with two groups waiting it is a coin flip.
   * A thread stays here until a conclusion goes out for it.
   */
  private readonly awaitingReply = new Map<string, ThreadRef>()
  private readonly dispatchRequests = new Map<string, string>()
  private readonly unhandledWakes = new Map<string, UserMessage['id']>()
  private readonly settledReplies = new SeenTriggers()
  private readonly outgoingReplies = new Map<string, readonly { id: string; report: Report }[]>()
  /**
   * Asides nobody asked for, parked until a turn somebody did ask for.
   *
   * Only ever filled under `proactiveDelivery: 'next-turn'`; see `hold`.
   */
  private readonly held: { readonly text: string; readonly threads: readonly ThreadRef[] }[] = []

  constructor(private readonly options: OrchestratorOptions) {
    const { ctx, config, bot, legacy } = options
    this.router = new SourceRouter(bot?.id)
    this.slash = new SlashCommands(ctx)

    // Persistence first: the board's mutation hook is wired at construction, so
    // a ticket created in the first second of uptime is already durable.
    this.persistence = new BoardPersistence({
      ctx,
      botId: bot?.id,
      legacy,
      log: (level, message) => this.hostLog(level, message),
    })
    this.board = new TicketBoard(
      (ticket) => this.persistence.saveTicket(ticket), bot?.id, options.workerSpawner?.remote ? randomUUID : undefined,
    )

    // Resolved once, because it is the same directory for the life of the
    // process: workers share it, and a path that moved under them mid-ticket
    // would split one job across two places.
    const workerWorkspace =
      config.workerWorkspace.trim() === '' ? join(options.stateDir, 'workspace') : config.workerWorkspace.trim()

    this.pool = new WorkerPool(config.maxWorkers)
    this.replies = new ReplyOrchestrator(this.router)

    this.directory = new ThreadDirectory({
      ...(options.bot === undefined ? {} : { botId: this.botId }),
      config: () => options.config,
      boundSources: () => options.bot === undefined ? undefined : this.sourceConfigs,
      awaitingReply: () => this.awaitingReply.values(),
    })
    this.reader = new SourceReader({
      sources: this.sources,
      stateDir: options.stateDir,
      leadUpCount: () => options.config.leadUpCount,
      log: (level, message) => this.hostLog(level, message),
    })
    this.workerSessions = new WorkerSessionReader(options.ctx, (level, message) => this.hostLog(level, message))
    this.localSpawner = new SubagentSpawner({
      ctx,
      // The worker is a child of the resident session, so it can only be
      // spawned while that session is open.
      parent: () => this.superSession.peek(),
      agentPreset: config.workerAgentPreset,
      reasoningEffort: () => config.workerReasoningEffort,
      cwd: () => workerWorkspace,
    })
    this.spawner = options.workerSpawner ?? this.localSpawner
    this.dispatcher = new Dispatcher({
      board: this.board,
      pool: this.pool,
      spawner: this.spawner,
      ...(this.spawner.remote ? { beforeSpawn: () => this.persistence.flush() } : {}),
      onSettled: (ticket) => {
        // The outcome is delivered by Super, not injected into its inbox: a
        // report landing mid-turn would interrupt whatever it was saying.
        this.hostLog('info', `ticket ${ticket.id} settled: ${this.dispatcher.stageOf(ticket.id) ?? 'ended'}`)
      },
      onQueuedAnswerFailed: (id, answer) => {
        const address = replyAddress(answer)
        if (!this.awaitingReply.has(address)) return
        this.notify(
          '<notice>票据 ' + id + ' 的澄清答复未能送达下属，答复仍保留。用 super110_status 查看原因；可恢复时用 super110_retry 重投答复，确认无法继续再用 super110_reply 告知用户。reply_to: ' + address + '</notice>',
          '澄清答复未能送达 ' + id,
          answer,
        )
      },
      onTerminated: (ticket, reason) => {
        if (this.quietTerminations.delete(ticket.id)) return
        this.watchdog.noteTerminated(ticket, reason)
      },
    })

    this.watchdog = new Watchdog(
      {
        board: this.board,
        superRunning: () => this.superSession.peek()?.status === 'running',
        wakeSuper: (tickets) => {
          this.nudgeSuper(tickets)
        },
        announceTerminated: (stopped) => this.announceTerminated(stopped),
        includeFailures: this.spawner.remote === true,
        progressOf: (sessionId) => this.spawner.remote ? Promise.resolve(undefined) : this.workerSessions.progress(sessionId),
      },
      {
        heartbeatTimeoutMs: config.heartbeatTimeoutMs,
        workerStallTimeoutMs: config.workerStallTimeoutMs,
      },
    )

    this.superSession = new SuperSession({
      ctx,
      stateDir: options.stateDir,
      botId: legacy ? undefined : bot?.id,
      botName: bot?.name,
      selfName: this.botName,
      model: bot?.model,

      maxTokens: config.maxOutputTokens,
      owners: config.owners,
      persona: config.persona,
      permissionPreset: config.permissionPreset,
      agentPreset: config.superAgentPreset,
      situationalContext: () => this.situationalContext(),
      channelStyle: () => {
        const thread = this.lastThread
        const source = thread === undefined ? undefined : this.sources.get(thread.source, thread.instance)
        return source?.channelStyle ?? renderChannelStyle(thread?.source, this.botName)
      },
      selfIdentity: () => this.selfIdentities(),
      installTools: (agentCtx) => {
        this.applySupervisorBoundary(agentCtx)
        agentCtx.tools.register(
          replyTool({
            orchestrator: { send: (reply, ticketId) => this.sendReply(reply, ticketId) },
            currentThread: () => this.turnThread,
            resolveThread: (hint) => this.directory.findReplyTarget(hint),
            awaiting: () => [...this.awaitingReply.values()],
            addressable: () => this.directory.replyTargets(),
            onReplied: (thread, kind) => this.onReplied(thread, kind),
          }),
        )
        const shared: DispatchToolOptions = {
          dispatcher: {
            dispatch: (request) => {
              const thread = request.threads[0]?.thread
              const address = thread === undefined ? undefined : replyAddress(thread)
              const originalRequest = address !== undefined && this.turnThread !== undefined &&
                replyAddress(this.turnThread) === address ? this.dispatchRequests.get(address) : undefined
              return this.handleInbound(thread, () => this.dispatcher.dispatch({
                ...request, ...(originalRequest === undefined ? {} : { originalRequest }),
              }), () => true)
            },
            retry: (id, note) => this.dispatcher.retry(id, note),
            cancel: (id, reason) => this.dispatcher.cancel(id, reason),
          },
          board: this.board,
          ...(this.spawner.remote ? {
            continuation: (thread: ThreadRef, id: string) => this.turnThread !== undefined &&
              replyAddress(this.turnThread) === replyAddress(thread)
              ? this.workerContinuation(this.board.get(id), thread) : undefined,
          } : {}),
          currentThread: () => this.turnThread?.replyToMessageId === undefined ? this.lastThread : this.turnThread,
          stageOf: (ticketId: string) => this.dispatcher.stageOf(ticketId) ?? undefined,
        }
        agentCtx.tools.register(dispatchTool(shared))
        agentCtx.tools.register(statusTool(shared))
        agentCtx.tools.register(peekTool({ peek: (id, signal) => {
          const thread = this.turnThread
          if (this.spawner.remote && (thread === undefined || !this.board.get(id)?.threads.some(
            (entry) => !entry.contextOnly && entry.key === threadKey(thread),
          ))) return Promise.resolve(undefined)
          return this.peekWorker(id, 10, signal)
        } }))
        agentCtx.tools.register(cancelTool(shared))
        agentCtx.tools.register(tellTool({
          dispatcher: {
            tell: (id, message, answer) => this.handleInbound(
              answer, () => this.dispatcher.tell(id, message, answer), (outcome) => outcome.ok,
            ),
          },
          resolveAnswer: (address) => this.awaitingReply.get(address),
        }))
        if (this.spawner.askPerson !== undefined) {
          agentCtx.tools.register(askPersonTool((id, question, options) => this.askPerson(id, question, options)))
        }
        agentCtx.tools.register(retryTool(shared))
        agentCtx.tools.register(waitTool({ board: this.board, stageOf: (id) => this.dispatcher.stageOf(id) ?? undefined }))
        agentCtx.tools.register(historyTool({
          read: (thread, count) => this.reader.readHistory(thread, count),
          currentThread: () => this.lastThread,
          resolveThread: (hint) => this.directory.find(hint),
          defaultCount: 20,
          maxCount: 50,
        }))
        agentCtx.tools.register(forwardTool({
          read: (thread, forwardId) => this.reader.readForward(thread, forwardId),
          currentThread: () => this.lastThread,
          resolveThread: (hint) => this.directory.find(hint),
        }))
      },
    })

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

  /** The live resident session, when one is open. */
  get session(): SuperSession {
    return this.superSession
  }

  get botId(): string {
    return this.options.bot?.id ?? DEFAULT_BOT_ID
  }

  /**
   * What this bot calls itself.
   *
   * A Bot's own `name` wins, because that is the name its platforms show; the
   * deployment field is the fallback a single-Bot profile relies on. Read per
   * call so a rename reaches the prompt and the channel rules on the next turn.
   */
  get botName(): string {
    return this.options.bot?.name?.trim() || this.options.config.botName
  }

  get stateDir(): string {
    return this.options.stateDir
  }

  get legacyState(): boolean {
    return this.options.legacy === true
  }

  modelRoute(): BotConfig['model'] {
    return this.options.bot?.model
  }

  ownsWorker(sessionId: string): boolean {
    return this.board.ofWorker(sessionId) !== undefined
  }

  sourceForWorker(sessionId: string, kind: string): Source | undefined {
    const ticket = this.board.ofWorker(sessionId)
    return ticket === undefined ? undefined : this.sourceForTicket(ticket, kind)
  }

  private sourceForTicket(ticket: Ticket, kind: string): Source | undefined {
    return this.onlySourceOfKind(kind, new Set(ticket.threads.flatMap(({ thread }) => thread.source === kind ? [thread.instance] : [])))
  }

  sourceForResident(kind: string, requireCurrentTurn = false, channel?: string, allowRepliedTurn = false): Source | undefined {
    if (requireCurrentTurn) {
      if (this.turnReplied && !allowRepliedTurn) return undefined
      const first = this.turnThreads[0]
      if (first === undefined || !this.turnThreads.every((thread) =>
        thread.source === kind && thread.instance === first.instance && (channel === undefined || thread.channel === channel))) {
        return undefined
      }
      return this.sources.get(kind, first.instance)
    }
    const source = this.turnThread
    if (source?.source === kind) return this.sources.get(kind, source.instance)
    return this.onlySourceOfKind(kind)
  }

  sourceForOwnedChild(sessionId: SessionId, kind: string): Source | undefined {
    const parent = this.session.peek()
    const child = this.options.ctx.agents.get(sessionId)
    if (parent === undefined || child === undefined) return undefined
    try {
      if (this.options.ctx.subagents.rootOf(child) !== parent) return undefined
    } catch {
      return undefined
    }
    const ticketId = this.localSpawner.ticketForWorker(sessionId)
    if (ticketId !== undefined) {
      const ticket = this.board.get(ticketId)
      return ticket === undefined ? undefined : this.sourceForTicket(ticket, kind)
    }
    return this.onlySourceOfKind(kind)
  }

  /** The one live source of a kind, among the given instances when there are any. */
  private onlySourceOfKind(kind: string, instances: ReadonlySet<string> = new Set()): Source | undefined {
    const candidates = this.sources.live().filter((source) => source.kind === kind && (instances.size === 0 || instances.has(source.instance)))
    return candidates.length === 1 ? candidates[0] : undefined
  }

  /**
   * Follow the resident session's assistant stream, previewing each
   * conclusion in its conversation while the model is still writing it.
   *
   * @param frame - one frame the resident agent published.
   */
  observeAssistantStream(frame: AssistantStreamFrame): void {
    this.drafts.observe(frame)
  }

  /**
   * Where `super110_reply` would deliver a conclusion with this `to`, by the
   * tool's own rule: the named conversation, or else this turn's conversation
   * while it is the only one owed an answer.
   */
  private draftTarget(to: string | undefined): ThreadRef | undefined {
    if (to !== undefined) return this.directory.findReplyTarget(to)
    const turn = this.turnThread
    if (turn === undefined) return undefined
    const address = replyAddress(turn)
    for (const waiting of this.awaitingReply.values()) {
      if (replyAddress(waiting) !== address) return undefined
    }
    return turn
  }

  useSuperAgent(hook: (agentCtx: Context) => void): () => void {
    return this.session.useAgent(hook)
  }

  /**
   * Open storage, open the resident session, and put back whatever was running.
   *
   * The order matters. Storage first, so a ticket created during recovery is
   * already durable; the session second, because a recovered ticket is a child
   * of that session; the sweep last, because it needs both.
   */
  async start(): Promise<void> {
    await this.persistence.open()
    await this.superSession.ensure()
    await this.recover()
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
    await this.superSession.ensure()
    // Conversations first: they are what every reply needs, and they are worth
    // restoring even when the board is empty.
    const remembered = this.persistence.loadThreads()
    for (const record of remembered) this.directory.threads.set(record.key, record.thread)
    if (remembered.length > 0) {
      this.hostLog('info', `remembered ${remembered.length} conversation(s) from the last run`)
      this.lastThread = remembered[remembered.length - 1]?.thread
    }
    const stored = this.persistence.loadTickets()
    if (stored.length === 0) return 0
    this.board.hydrate(stored)
    const open = this.board.list({ status: 'open' })
    if (open.length === 0) return 0
    this.hostLog('info', `restored ${stored.length} ticket(s), ${open.length} still open`)
    for (const { clarificationDelivery, threads } of open) {
      if (this.spawner.remote) for (const { thread, awaitingFollowup, contextOnly } of threads) {
        if (!contextOnly && awaitingFollowup === undefined && thread.replyToMessageId !== undefined) {
          this.awaitingReply.set(replyAddress(thread), thread)
        }
      }
      if (clarificationDelivery === undefined) continue
      const { thread } = clarificationDelivery
      const address = replyAddress(thread)
      if (this.settledReplies.has(address)) continue
      const key = threadKey(thread)
      if (!this.directory.threads.has(key)) this.directory.threads.set(key, thread)
      this.awaitingReply.set(address, thread)
    }
    let restarted = 0
    for (const ticket of open) {
      if (this.spawner.remote && ticket.assignment?.status === 'ended' && ticket.clarificationDelivery === undefined) continue
      const back = await this.dispatcher.retry(ticket.id, '恢复：上一个进程的 worker 已不存在，按原任务重新派发', this.spawner.remote)
      // Counted by "handed to a worker", not by "still running": a fast worker
      // can settle inside this loop, and the recovery still happened.
      if (back !== undefined) restarted += 1
    }
    return restarted
  }

  async acceptWorkerResult(input: {
    requestId: string
    sessionId: string
    id: string
    status: 'completed' | 'failed' | 'blocked'
    body: string
    milestone?: 'blocked' | 'decision'
    artifacts?: WorkerArtifact[]
    files?: WorkerFile[]
  }): Promise<boolean> {
    const milestone = input.status === 'blocked' ? input.milestone ?? 'blocked' : undefined
    const accepted = this.dispatcher.receiveRemoteResult(
      input.requestId, input.sessionId, input.id, input.status, input.body,
      (ticket) => this.notifyWorkerReport(ticket, input.body, milestone ?? 'blocked'),
      input.artifacts,
      input.files,
      milestone,
    )
    if (accepted) await this.persistence.flush()
    return accepted
  }

  recoverWorkerReply(thread: ThreadRef): boolean {
    if (!this.spawner.remote) return false
    const address = replyAddress(thread)
    const candidates = this.board.list({ status: 'open' }).filter((ticket) =>
      ticket.threads.some((entry) => !entry.contextOnly && entry.awaitingFollowup === undefined &&
        replyAddress(entry.thread) === address))
    if (candidates.length === 0) return false
    this.remember(thread)
    this.awaitingReply.set(address, thread)
    const shared = thread.replyToMessageId === undefined ? [] : candidates.filter((ticket) =>
      ticket.workerQuestionAnswerCommandId === thread.replyToMessageId)
    const recovering = shared.length > 0 ? shared : candidates.slice(0, 1)
    const finished = recovering.filter((ticket) => {
      const report = ticket.reports.at(-1)
      if (report?.kind === 'blocked') this.notifyWorkerReport(ticket, report.text, report.milestone === 'decision' ? 'decision' : 'blocked')
      return report?.kind === 'ready' || report?.kind === 'failed'
    })
    if (finished.length > 0) this.nudgeSuper(finished)
    return true
  }

  async answerWorkerQuestion(sessionId: string, resultId: string, body: string, thread: ThreadRef): Promise<boolean> {
    if (this.recoverWorkerReply(thread)) return true
    const ticket = this.board.list({ status: 'open' }).find((entry) =>
      entry.workerSessionId === sessionId && entry.workerQuestionResultId === resultId && entry.workerResultId === resultId)
    if (ticket === undefined) return false
    this.remember(thread)
    const address = replyAddress(thread)
    this.awaitingReply.set(address, thread)
    const outcome = await this.dispatcher.tell(ticket.id, body, thread)
    await this.persistence.flush()
    if (outcome.ok) return true
    this.awaitingReply.delete(address)
    if (outcome.reason === 'no-worker' || outcome.reason === 'no-slot') {
      throw new Error('Worker question answer is not ready to deliver')
    }
    return false
  }

  /**
   * Turn the router's tool boundary into a whitelist.
   *
   * dsh's registry only ever adds: a plugin mounted globally is visible to
   * every agent, and a preset can mount tools but never take a global one away.
   * The only subtraction is `tools.restrict`, and it takes names — so a deny
   * list is a snapshot of what the unscoped root currently offers, and
   * every new global tool arrives allowed. Denying the global layer wholesale
   * inverts that: the router's tools become its preset's assembly, while a
   * worker keeps inheriting every global tool with no configuration at all.
   *
   * Registered inside `setup`, which is the only place a scoped restriction is
   * legal: a context-global restriction would mask every agent, worker included.
   *
   * @param agentCtx - the resident session's own context.
   */
  private applySupervisorBoundary(agentCtx: Context): void {
    let forbidden: string[]
    try {
      // No scope: the unscoped root view, which is what the scoped restriction
      // inherits. Asking for the agent's own view would describe a half-built
      // world — the preset's tools mount after `setup` runs.
      forbidden = agentCtx.tools.getAll()
        .map((entry) => entry.name)
        .filter((tool) => tool !== RESERVED_RUN_CODE && !SUPERVISOR_ALLOW.includes(tool))
    } catch (error: unknown) {
      this.hostLog('warn', 'could not list the global tools: ' + errorMessage(error))
      return
    }

    // Recorded even when nothing is denied, so the prompt describes this
    // deployment rather than the last one.
    this.forbiddenTools = forbidden

    if (forbidden.length === 0) {
      this.hostLog('info', 'super boundary: the global layer holds nothing beyond the whitelist')
      return
    }
    try {
      // One call, not one per name: the set is derived at this moment, so a
      // tool added later is the only thing that can leak, and nothing in this
      // deployment registers one after startup.
      agentCtx.tools.restrict({ deny: forbidden })
      this.hostLog('info', 'super cannot use: ' + forbidden.join(', '))
    } catch (error: unknown) {
      this.hostLog('warn', 'restriction refused: ' + errorMessage(error))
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
              if (action.kind === 'stalled') this.stalls.set(action.ticketId, action.reason)
              if (action.kind === 'resumed') this.stalls.delete(action.ticketId)
              this.hostLog(action.kind === 'stalled' ? 'warn' : 'info', 'watchdog: ' + action.kind)
            }
          })
          .catch((error: unknown) => {
            this.hostLog('error', 'watchdog sweep failed: ' + errorMessage(error))
          })
      } catch (error) {
        const detail = errorMessage(error)
        this.hostLog('error', 'watchdog sweep failed: ' + detail)
      }
    }, this.options.config.watchdogIntervalMs)
    return () => clearInterval(timer)
  }

  /** Register one source kind. */
  registerSource(factory: SourceFactory): () => Promise<void> {
    return this.sources.register(factory)
  }

  /** Registered kinds with their configured instances, even if a dial failed. */
  listSources(): SourceInfo[] {
    const bound = [...this.sourceConfigs.keys()]
    return this.sources.list().map(({ kind }) => {
      const prefix = kind + '/'
      return { kind, instances: bound.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)).sort() }
    })
  }

  /**
   * Start one configured source instance and route its replies.
   *
   * @param kind - registered kind name.
   * @param instance - instance name from configuration.
   * @param config - the instance's own configuration.
   */
  async startSource(kind: string, instance: string, config: unknown): Promise<void> {
    // Kept before the dial, so a first attempt that fails is not a dead end: the
    // config is what a later reconnect replays.
    this.sourceConfigs.set(`${kind}/${instance}`, config)
    const host: SourceHost = {
      ingest: async (event) => {
        await this.ingest(kind, instance, event)
      },
      onReplyDelivered: (thread) => {
        this.onReplied({
          ...thread, source: kind, instance,
          ...(this.options.bot === undefined ? {} : { botId: this.botId }),
        }, 'conclusion')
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
    if (!this.sourceConfigs.has(key)) {
      throw new Error(`super110: source "${key}" was never started, so there is no config to retry`)
    }
    this.hostLog('info', 'reconnecting ' + key)
    await this.disconnectSource(kind, instance)
    await this.startSource(kind, instance, config)
  }

  /** Remove one source binding and release its routes. */
  async stopSource(kind: string, instance: string): Promise<void> {
    this.sourceConfigs.delete(`${kind}/${instance}`)
    await this.disconnectSource(kind, instance)
  }

  private async disconnectSource(kind: string, instance: string): Promise<void> {
    const key = `${kind}/${instance}`
    this.unbinds.get(key)?.()
    this.unbinds.delete(key)
    await this.sources.stop(kind, instance)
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
    for (const handler of this.observers) {
      try {
        handler(trigger, outcome)
      } catch (error: unknown) {
        // An observer is a guest here: one that throws must not cost the
        // admission it was watching.
        this.hostLog(
          'warn',
          'an ingest observer threw: ' + errorMessage(error),
        )
      }
    }
    return outcome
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
    const trigger: Trigger = {
      ...event,
      thread: { ...event.thread, source: kind, instance, ...(this.options.bot === undefined ? {} : { botId: this.botId }) },
      id: `${kind}/${instance}/${event.eventId}`,
      receivedAt: Date.now(),
    }

    // Asked once and remembered: two places below need it — whether the gate
    // wakes Super, and whether a fanned-out message also gets answered — and two
    // calls could disagree if a source's answer moved between them.
    const called = this.calledBySource(trigger)
    const scheduled = trigger.origin === 'wake'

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
      if (decision.reason !== 'not-listening') this.remember(trigger.thread)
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
    this.remember(trigger.thread)
    // Read once here, before either consumer — the worker it fans out to and
    // the router that answers it — is built: both need the same words.
    const { attachments, quoted, context } = await this.reader.around(trigger, event.eventId)
    // "The picture they just sent" is the most common reference a person means,
    // and asking them for a path instead would be a bot pretending not to see.
    this.lastAttachments = attachments.flatMap((entry) => (entry.path === undefined ? [] : [entry.path]))

    // `/name` from an operator's own chat is DSH's gesture, not prose: a command
    // runs against the resident session without waking the model, and a skill
    // rides along with the message below.
    const slash = trigger.origin === 'person' && trigger.text.trimStart().startsWith('/') &&
      this.sources.get(kind, instance)?.runsCommands === true
      ? await this.resolveSlash(trigger.text)
      : undefined
    if (slash?.kind === 'command') {
      void this.runCommand(trigger.thread, slash.name, slash.run)
      return this.finish(trigger, 'command')
    }

    // A ticket already following this thread owns the message: it goes to that
    // worker instead of waking Super, which is what keeps a long job in one
    // conversation from re-litigating the request on every follow-up.
    const followers = (scheduled ? [] : this.board.followers(trigger.thread)).filter((id) => {
      const ticket = this.board.get(id)
      return ticket?.workerSessionId !== undefined &&
        !this.board.awaitsFollowup(id) && ticket.reports.at(-1)?.kind !== 'blocked'
    })
    const inbound = {
      thread: trigger.thread,
      sender: trigger.sender,
      text: trigger.text,
      at: trigger.receivedAt,
      ...(quoted === undefined ? {} : { quoted }),
      ...(context.length === 0 ? {} : { context }),
      attachments,
    }
    if (followers.length > 0) {
      const text = renderInbound({ ...inbound, addressed: called })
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
            text: `投递失败：${errorMessage(error)}`,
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

    const handle = await this.superSession.ensure()
    const agent = handle.agent
    if (agent.status === 'running') {
      // Queued work is kept: the person's message joins the next turn instead of
      // discarding whatever the model had already accepted.
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    }

    const peer = trigger.origin === 'peer'
    const peerRequest = peer && trigger.thread.replyToMessageId !== undefined
    // Parked asides join a turn a person started, never one this deployment
    // raised itself: a wake, a worker report or a panel poke is not somebody
    // asking to hear them.
    const held = trigger.origin === 'person' ? this.takeHeld() : ''
    const notice = held + (scheduled ? '<notice>Authenticated scheduled wake from the source; not a new message from the user.</notice>\n'
      : !peer ? '' : !peerRequest
      ? '<notice>Peer Bot response; no reply is expected.</notice>\n'
      : `<notice>Peer Bot request. Reply with plain text using super110_reply to=${JSON.stringify(replyAddress(trigger.thread))}. If replying with a Worker result or clarification, also specify ticket_id.</notice>\n`)
    const wake = createUserMessage(
      {
        content: [
          {
            type: 'text',
            text: notice + renderInbound({ ...inbound, addressed: trigger.addressed }),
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
      },
    )
    // This turn was woken by a message from exactly this conversation, so it is
    // what a reply without a target means. Recorded beside the debt, not
    // derived from it: what is owed and what this turn is about are two facts,
    // and reading the second off the first is how one group's answer landed in
    // another's chat.
    if (!peer || peerRequest) this.awaitingReply.set(replyAddress(trigger.thread), trigger.thread)
    if (this.spawner.remote && trigger.thread.channel === 'session') {
      this.dispatchRequests.set(replyAddress(trigger.thread), trigger.text)
    }
    this.startTurn([trigger.thread])
    if (called && !peer) this.unhandledWakes.set(replyAddress(trigger.thread), wake.id)
    agent.followup(wake)
    if (slash?.kind === 'skill') agent.followup(slash.message)
    if (called && !peer) void this.remindUnansweredTurn(agent, trigger.thread, wake.id)
    return this.finish(trigger, 'woken')
  }

  /** Resolve a slash line; a registry that cannot answer leaves it ordinary text. */
  private async resolveSlash(text: string): Promise<SlashAction | undefined> {
    try {
      return await this.slash.resolve((await this.superSession.ensure()).agent, text)
    } catch (error: unknown) {
      this.hostLog('warn', 'slash command lookup failed; delivering the message as text: ' + errorMessage(error))
      return undefined
    }
  }

  /**
   * Run one slash command and answer its message with the outcome, the way
   * DSH's composer shows it. The model never sees the command.
   */
  private async runCommand(thread: ThreadRef, name: string, run: (signal: AbortSignal) => Promise<CommandResult>): Promise<void> {
    let text: string
    try {
      const result = await run(AbortSignal.timeout(this.options.config.commandTimeoutMs))
      text = result.text?.trim() || (result.kind === 'success' ? `Command /${name} completed.` : `Command /${name} failed.`)
    } catch (error: unknown) {
      this.hostLog('warn', `command /${name} failed: ${errorMessage(error)}`)
      text = `Command /${name} could not be completed.`
    }
    try {
      await this.router.deliver(thread, { text })
    } catch (error: unknown) {
      this.hostLog('warn', `command /${name} result was not delivered: ${errorMessage(error)}`)
    }
  }

  /** Every slash command and user-invocable skill the resident session offers. */
  async slashCatalog(): Promise<SlashCatalog> {
    const agent = this.superSession.peek()
    return agent === undefined ? { commands: [], skills: [] } : this.slash.catalog(agent)
  }

  private async remindUnansweredTurn(agent: Agent, thread: ThreadRef, wake: UserMessage['id']): Promise<void> {
    const address = replyAddress(thread)
    try {
      if (typeof agent.whenIdle !== 'function') return
      await agent.whenIdle()
      if (this.unhandledWakes.get(address) !== wake || this.superSession.peek() !== agent ||
        !this.awaitingReply.has(address) || this.outgoingReplies.has(address)) return
      this.unhandledWakes.delete(address)
      this.hostLog('warn', 'super ended a turn without replying; reminding it (' + address + ')')
      this.notify(
        '<notice>这一轮还没有处理。请用 super110_reply 回复 ' + address + '（to 直接抄这个地址）。</notice>',
        '这一轮没有回话',
        thread,
      )
    } catch (error: unknown) {
      this.hostLog('warn', 'unanswered-turn check failed: ' + errorMessage(error))
    } finally {
      if (this.unhandledWakes.get(address) === wake) this.unhandledWakes.delete(address)
    }
  }

  private async handleInbound<T>(thread: ThreadRef | undefined, action: () => Promise<T>, handled: (result: T) => boolean): Promise<T> {
    const address = thread === undefined ? undefined : replyAddress(thread)
    const wake = address === undefined ? undefined : this.unhandledWakes.get(address)
    const result = await action()
    if (address !== undefined && wake !== undefined && this.unhandledWakes.get(address) === wake && handled(result)) {
      this.unhandledWakes.delete(address)
    }
    return result
  }

  /**
   * Tell the resident session that finished work is waiting to be delivered.
   *
   * A notice, not a person's words: there is nothing to answer, one thing to do.
   * It names the tickets so the model does not have to read the whole board to
   * find out what changed.
   *
   * @param tickets - open tickets whose newest report is a result.
   */
  private nudgeSuper(tickets: readonly Ticket[]): void {
    const lines = tickets.map((ticket) => {
      const targets = ticket.threads.filter(({ thread, contextOnly }) => !contextOnly && thread.replyToMessageId !== undefined)
        .map(({ thread }) => replyAddress(thread))
      return ticket.id + '（' + ticket.goal + '）' + (targets.length === 0 ? '' : ' reply_to: ' + targets.join('、'))
    }).join('、')
    // The ticket knows who asked, so the nudge says where the answer belongs.
    // One conversation among them and it is the default target; several, and
    // the wake names no room at all — a turn that covers two groups cannot pick
    // one of them to speak in.
    const threads = new Map<string, ThreadRef>()
    for (const ticket of tickets) {
      for (const { thread, contextOnly } of ticket.threads) {
        if (!contextOnly) threads.set(replyAddress(thread), thread)
      }
    }
    this.notifyForThreads(
      '<notice>下属已经结束，结果还没交给人：' + lines +
        '。用 super110_status 指定 ticket_id 查看报告与证据，核对后再用 super110_reply 指定 ticket_id 和查验结论。若同一条答复澄清了多张票，用 ticket_ids 一次交付全部结果；已经回过的跳过。</notice>',
      '下属完成 ' + tickets.map((ticket) => ticket.id).join('、'),
      [...threads.values()],
    )
  }

  /**
   * Tell the resident session that tickets stopped, so it can resume or drop them.
   *
   * Not a result and not a failure: the work simply is not running any more. The
   * notice names the way back (`super110_retry`), because a stopped ticket keeps
   * its id, its history and its worker session.
   *
   * @param stopped - tickets that stopped since the last announcement.
   */
  private announceTerminated(stopped: readonly { ticket: Ticket; reason: string }[]): void {
    const lines = stopped.map(({ ticket, reason }) => ticket.id + '（' + ticket.goal + '）停了：' + reason)
    const threads = new Map<string, ThreadRef>()
    for (const { ticket } of stopped) {
      for (const { thread, contextOnly } of ticket.threads) {
        if (!contextOnly) threads.set(replyAddress(thread), thread)
      }
    }
    this.notifyForThreads(
      '<notice>这些票停了：' + lines.join('、') +
        '。要接着做就用 super110_retry 接续（原票号、历史回报、验收标准和下属会话都保留）；确实不做了就用 super110_reply 告诉人。</notice>',
      '票据已停 ' + stopped.map(({ ticket }) => ticket.id).join('、'),
      [...threads.values()],
    )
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
    readonly milestone: WorkerMilestone
  }): { ok: true; ticketId: string; kind: 'progress' | 'blocked' } | { ok: false; reason: 'no-ticket' } {
    const ticket = this.board.ofWorker(input.sessionId)
    if (ticket === undefined) return { ok: false, reason: 'no-ticket' }
    const now = Date.now()
    const kind = waitsForReply(input.milestone) ? 'blocked' : 'progress'
    this.board.report(
      ticket.id,
      { kind, text: input.text, at: now, milestone: input.milestone },
      now,
    )
    this.notifyWorkerReport(ticket, input.text, input.milestone)
    return { ok: true, ticketId: ticket.id, kind }
  }

  /**
   * A milestone a remote worker reported while it keeps working: an opened PR
   * or a line of progress. Filed and woken for like a local report; a waiting
   * milestone never comes this way, it arrives as the blocked result.
   */
  async acceptWorkerMilestone(input: {
    requestId: string
    sessionId: string
    milestone: 'progress' | 'pr_opened'
    body: string
  }): Promise<boolean> {
    const ticket = this.dispatcher.remoteTicket(input.requestId, input.sessionId)
    if (ticket === undefined) return false
    if (ticket === 'stale') return true
    const now = Date.now()
    if (ticket.status === 'open' && ticket.assignment?.status === 'running') {
      this.board.report(ticket.id, { kind: 'progress', text: input.body, at: now, milestone: input.milestone }, now)
      this.notifyWorkerReport(ticket, input.body, input.milestone)
    } else {
      // The attempt's result overtook this milestone. File it into history
      // ahead of that result, which stays the latest report and so keeps the
      // stage and the reply; the result already woke Super.
      this.board.update(ticket.id, (current) => {
        const result = current.reports.at(-1)
        const at = Math.min(now, result?.at ?? now)
        const milestone = { kind: 'progress' as const, text: input.body, at, milestone: input.milestone }
        return { ...current, reports: [...current.reports.slice(0, -1), milestone, ...current.reports.slice(-1)] }
      }, undefined, now)
    }
    await this.persistence.flush()
    return true
  }

  private notifyWorkerReport(ticket: Ticket, text: string, milestone: WorkerMilestone): void {
    // One conversation among the ticket threads makes that conversation the
    // default target; several, and the wake names no room at all.
    const only = ticket.threads.length === 1 ? ticket.threads[0]?.thread : undefined
    const head = '下属 ' + ticket.id + '（' + ticket.goal.slice(0, 40) + '）'
    const askPerson = this.spawner.askPerson === undefined
      ? '把问题发给人用 super110_reply，ticket_id=' + ticket.id + '。'
      : '只有用户本人能决定时，用 super110_ask_person 把这张票放进 Needs you，再用 super110_reply 给原消息一句交代。'
    const waiting = waitsForReply(milestone)
    const notice = waiting
      ? head + (milestone === 'decision' ? '停下来等人拍板：' : '卡住了，等答复：') + text +
        '。能代答就用 super110_tell；' + askPerson +
        '收到用户对澄清问题的答复后，用 super110_tell，并把该消息的 reply_to 传给它。无关消息不要转作答复。'
      : milestone === 'pr_opened'
        ? head + '开了 PR：' + text + '。它还在继续干，不必回它；问你的人还不知道的话，用 super110_reply（kind=progress）把 PR 链接告诉他；当前信道不让推送进度就跳过。'
        : head + '报了一句进展：' + text + '。这是进展，不必回话；只有用户该知道的事才用 super110_reply 说出去。'
    const summary = { progress: '下属进展 ', pr_opened: '下属开了 PR ', blocked: '下属等答复 ', decision: '下属等拍板 ' }[milestone]
    this.notify('<notice>' + notice + '</notice>', summary + ticket.id, only)
  }

  private async askPerson(id: string, question: string, options: readonly string[]): Promise<{ ok: boolean; message?: string }> {
    const ticket = this.board.get(id)
    const report = ticket?.reports.at(-1)
    const owner = ticket?.threads.find((entry) => !entry.contextOnly && entry.thread.replyToMessageId !== undefined &&
      entry.thread.channel === 'session')
    if (this.spawner.askPerson === undefined || !question || ticket?.status !== 'open' || report?.kind !== 'blocked' || owner === undefined ||
        ticket.workerSessionId === undefined || ticket.workerResultId === undefined || ticket.clarificationDelivery !== undefined) {
      return { ok: false, message: '这张票没有可转给用户的澄清问题。' }
    }
    if (this.spawner.taskByteLimit !== undefined && Buffer.byteLength(question) > this.spawner.taskByteLimit) {
      return { ok: false, message: '问题太长，请缩短后再发。' }
    }
    if (options.length > 6 || new Set(options).size !== options.length ||
        options.some((option) => option === '' || Buffer.byteLength(option) > 200)) {
      return { ok: false, message: '备选回答最多 6 项，不能为空或重复，每项不超过 200 字节。' }
    }
    const { workerSessionId, workerResultId } = ticket
    const { thread } = owner
    try {
      if (ticket.workerQuestionResultId !== workerResultId || owner.awaitingFollowup === undefined) {
        this.board.expectFollowup(thread, { id, question: { ...report, text: question }, resultId: workerResultId })
      }
      await this.persistence.flush()
      await this.spawner.askPerson(workerSessionId, workerResultId, question, thread, options)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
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
  async peekWorker(id: string, limit = 10, signal?: AbortSignal): Promise<WorkerPeekView | undefined> {
    const ticket = this.board.get(id)
    if (ticket === undefined) return undefined
    const latest = ticket.reports.at(-1)
    let running = ticket.assignment?.status === 'running'
    let lastActivity = ticket.heartbeatAt
    let recent: readonly string[] = []
    if (!this.spawner.remote) {
      recent = await this.workerSessions.lastEvents(ticket.workerSessionId, limit)
    } else if (ticket.workerSessionId !== undefined && this.spawner.peek !== undefined) {
      try {
        const activity = await this.spawner.peek(ticket.workerSessionId, Math.max(1, Math.min(limit, 10)), signal)
        running = activity.running
        lastActivity = Math.max(lastActivity, ...activity.steps.map(({ recordedAt }) => recordedAt))
        recent = activity.steps.map(({ title, status }) => status + ': ' + title.replace(/\s+/gu, ' ').trim())
      } catch (error) {
        if (!signal?.aborted) this.hostLog('warn', 'could not read remote Worker activity: ' + errorMessage(error))
      }
    }
    return {
      ticketId: ticket.id,
      goal: ticket.goal,
      stage: this.dispatcher.stageOf(ticket.id) ?? 'unknown',
      running,
      quietMs: Math.max(0, Date.now() - lastActivity),
      ...(latest === undefined ? {} : { latestReport: { kind: latest.kind, text: latest.text, at: latest.at } }),
      recent,
    }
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
   */
  notify(text: string, summary?: string, thread?: ThreadRef): void {
    this.notifyForThreads(text, summary, thread === undefined ? [] : [thread])
  }

  /**
   * Put an aside in front of Super — now, or when somebody next speaks.
   *
   * The seam a package uses for something nobody asked it to look at. Whether
   * that interrupts is the deployment's choice, not the package's: a guess
   * delivered into silence is the bot talking to itself, and the same words
   * cost nothing when they ride along with the next turn.
   *
   * @param text - the aside, already phrased for the model.
   * @param summary - one line for the transcript row.
   * @param thread - the conversation it is about, when it is about one.
   */
  hold(text: string, summary?: string, thread?: ThreadRef): void {
    if (thread?.botId !== undefined && thread.botId !== this.botId) {
      throw new Error('super110: aside belongs to another Bot')
    }
    if ((this.options.config.proactiveDelivery ?? 'immediate') === 'immediate') {
      this.notify(text, summary, thread)
      return
    }
    this.held.push({ text, threads: thread === undefined ? [] : [thread] })
    if (this.held.length > HELD_ASIDE_LIMIT) this.held.shift()
    this.hostLog('info', 'held an aside for the next turn: ' + (summary ?? text).slice(0, 60))
  }

  /**
   * Everything `hold` parked, as one block for the turn now starting.
   *
   * Emptied on read: an aside is news once, and a bot that repeats last
   * night's guess in every conversation it is woken in is worse than one that
   * said it to nobody.
   */
  private takeHeld(): string {
    if (this.held.length === 0) return ''
    const taken = this.held.splice(0)
    this.hostLog('info', 'released ' + String(taken.length) + ' held aside(s) into this turn')
    const lines = taken.map((entry) => entry.threads[0] === undefined
      ? entry.text
      : entry.text + '\n（要回就 to=' + JSON.stringify(replyAddress(entry.threads[0])) + '）')
    return '<notice>这些是没人叫它的时候攒下的，现在有人说话了，一并处理。</notice>\n' + lines.join('\n')
  }

  private notifyForThreads(text: string, summary: string | undefined, threads: readonly ThreadRef[]): void {
    if (threads.some((thread) => thread.botId !== undefined && thread.botId !== this.botId)) {
      throw new Error('super110: notice belongs to another Bot')
    }
    const agent = this.superSession.peek()
    if (agent === undefined) return
    this.startTurn(threads)
    const wake = createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'super110',
        form: 'notice',
        summary: boundContextSummary(summary ?? text),
        sourceKind: 'super110',
        notice: true,
      },
    })
    agent.followup(wake)
    this.hostLog('info', 'notified super: ' + (summary ?? text).slice(0, 60))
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
          errorMessage(error),
      )
      return trigger.addressed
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
    for (const ticket of this.board.list({ status: 'open' })) {
      this.quietTerminations.add(ticket.id)
      await this.dispatcher.cancel(ticket.id, '对话已重置').catch(() => undefined)
    }
    const dropped = this.board.clear()
    void this.persistence.forget(dropped)
    this.awaitingReply.clear()
    this.dispatchRequests.clear()
    this.unhandledWakes.clear()
    this.outgoingReplies.clear()
    this.lastAttachments = []
    this.lastThread = undefined
    this.startTurn([])
    this.quietTerminations.clear()
    const sessionId = await this.superSession.reset()
    await this.superSession.ensure()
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
    return this.lastThread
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

  private workerContinuation(ticket: Ticket | undefined, thread: ThreadRef): DispatchRequest['continuation'] {
    if (ticket?.status !== 'ended' || ticket.ended?.by !== 'super' ||
      ticket.workerSessionId === undefined ||
      !ticket.threads.some((entry) => !entry.contextOnly && entry.key === threadKey(thread))) return undefined
    const report = ticket.reports.at(-1)
    if (report?.kind !== 'ready') return undefined
    const offset = firstClarificationOffset(ticket)
    const request = ticket.originalRequest ?? ticket.plan?.slice(0, offset === undefined ? undefined : offset - 2) ?? ticket.goal
    const clarifications = offset === undefined ? undefined : ticket.plan?.slice(offset)
    return {
      sessionId: ticket.workerSessionId,
      request,
      result: report.text,
      ...(clarifications === undefined ? {} : { clarifications }),
      ...(ticket.workerArtifacts === undefined ? {} : { artifacts: ticket.workerArtifacts }),
    }
  }

  private continuations(thread: ThreadRef | undefined): string[] {
    if (!this.spawner.remote || thread === undefined) return []
    const completed = this.board.list({ status: 'ended', thread })
      .filter((ticket) => this.workerContinuation(ticket, thread) !== undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 5)
    if (completed.length === 0) return []
    return [
      '【当前聊天中已完成的 Worker 票据】',
      ...completed.map((ticket) => '- ' + ticket.id + '：' + ticket.goal.replace(/\s+/g, ' ').slice(0, 80)),
      '仅当用户在接着做上面的旧任务时，派活请明确填写 super110_dispatch 的 continue_ticket_id；不要为无关任务选旧票。',
    ]
  }

  /**
   * What the system is doing right now, rendered into the prompt each request.
   *
   * Deliberately terse: a report line, a stage, and one instruction. A summary
   * that grows with the work is the same failure the process card had — noise a
   * person scrolls past, then noise the model scrolls past.
   *
   * @returns the section text, or an empty string when nothing is running.
   */
  situationalContext(): string {
    // What the workers have and the router does not — first, because it is true
    // whether or not anything is running, and because a router reasoning from
    // its own toolset will deny the deployment a capability it delegates
    // perfectly well. One told a worker "there is no text-to-image tool this
    // time" and pushed it into drawing with System.Drawing.
    const handover =
      this.forbiddenTools.length === 0
        ? []
        : [
            '【你的下属】',
            '它们各有自己的会话，装的是另一套工具；全局工具里它们有而你没有的是：' + this.forbiddenTools.join('、') + '。',
            '它们另外还有 shell、文件读写、检索和后台任务。要画图、要网页原文、要读写文件、要在某个目录里跑命令，就派活给它们，不要因为自己手上没有就说做不到。',
          ]

    const completed = this.continuations(this.turnThread)
    const open = this.board.list({ status: 'open' })
    if (open.length === 0) return [...handover, ...completed].join('\n')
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
    const stalled = [...this.stalls.entries()]
      .slice(0, 5)
      .map(([id, reason]) => '- ' + id + '：' + reason + '，可能卡住了')

    return [
      ...(handover.length === 0 ? [] : [...handover, '']),
      '【正在进行的活】',
      ...lines,
      ...(stalled.length === 0 ? [] : ['', '【看起来卡住的】', ...stalled]),
      ...(hidden > 0 ? ['（还有 ' + hidden + ' 件未列出）'] : []),
      ...(waiting.length > 0 ? ['', '【卡在等人回答】', ...waiting] : []),
      ...(completed.length === 0 ? [] : ['', ...completed]),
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
      ...(ticket.acceptance === undefined ? {} : { acceptance: [...ticket.acceptance] }),
      stage: this.dispatcher.stageOf(ticket.id) ?? 'unknown',
      priority: ticket.priority,
      status: ticket.status,
      ...(ticket.workerSessionId === undefined ? {} : { workerSessionId: ticket.workerSessionId }),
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

  get ticketBoardDurable(): boolean {
    return this.persistence.durable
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

  private async sendReply(reply: ReplyInput, selection?: string | readonly string[]) {
    if (reply.kind === 'progress') return this.replies.send(reply)
    const address = replyAddress(reply.thread)
    const pending = this.outgoingReplies.get(address)
    const ticketIds = typeof selection === 'string' ? [selection] : selection
    const sameTickets = (ids: readonly string[]) => ticketIds?.length === ids.length && ids.every((id) => ticketIds.includes(id))
    if (pending !== undefined && ticketIds !== undefined && !sameTickets(pending.map(({ id }) => id))) {
      return { ok: false, reason: 'reply-pending', message: '这条用户消息已有待送达的回复。' } as const
    }
    let deliveries = pending ?? []
    const ticketId = typeof selection === 'string' ? selection : undefined
    if (pending === undefined) {
      const source = this.sources.get(reply.thread.source, reply.thread.instance)
      const linkedWorker = ticketId === undefined ? undefined : source?.linkedWakeWorker?.(reply.thread)
      const candidates = this.board.replyCandidates(reply.thread, this.spawner.remote, linkedWorker)
      const commandId = reply.thread.replyToMessageId
      const shared = commandId === undefined ? [] : this.board.list({ status: 'open' }).filter((ticket) =>
        (ticket.workerQuestionAnswerCommandId === commandId && ticket.reports.at(-1)?.kind !== 'dropped' &&
          ticket.threads.some((entry) => !entry.contextOnly && replyAddress(entry.thread) === address)) ||
        (ticket.workerQuestionResultId !== undefined && ticket.clarificationDelivery !== undefined &&
          replyAddress(ticket.clarificationDelivery.thread) === address))
      if (shared.length > 1) {
        const ids = shared.map(({ id }) => id)
        if (shared.some((ticket) => !candidates.includes(ticket))) {
          return { ok: false, reason: 'shared-answer-in-progress', message: '这条澄清答复对应多张票，等全部可交付再合并回复：' + ids.join('、') } as const
        }
        if (!sameTickets(ids)) {
          return { ok: false, reason: 'shared-answer-needs-all-tickets', message: '用 ticket_ids 交付这条澄清答复对应的全部票：' + ids.join('、') } as const
        }
        deliveries = shared.map((ticket) => ({ id: ticket.id, report: ticket.reports.at(-1)! }))
      } else if (selection !== undefined && typeof selection !== 'string') {
        return { ok: false, reason: 'invalid-ticket-selection', message: 'ticket_ids 只用于同一条澄清答复关联的多张票。' } as const
      }
      if (deliveries.length === 0) {
        const terminal = (entry: Ticket) => {
          const kind = entry.reports.at(-1)?.kind
          return kind === 'ready' || (this.spawner.remote && kind === 'failed')
        }
        const implicit = reply.thread.replyToMessageId !== undefined
          ? candidates
          : reply.verification === undefined ? [] : candidates.filter((entry) => entry.reports.at(-1)?.kind === 'ready')
        if (ticketId === undefined && implicit.length > 1) {
          return {
            ok: false, reason: 'ambiguous-ticket',
            message: '多张票正在回复这条消息，请指定 ticket_id：' + implicit.map(({ id }) => id).join('、'),
          } as const
        }
        const ticket = ticketId === undefined
          ? implicit.find(terminal)
          : candidates.find(({ id }) => id === ticketId)
        if (ticketId !== undefined && ticket === undefined) {
          return { ok: false, reason: 'unknown-ticket', message: '指定的票没有要发给这条消息的结果或澄清问题。' } as const
        }
        const report = ticket?.reports.at(-1)
        if (ticket !== undefined && report !== undefined) deliveries = [{ id: ticket.id, report }]
      }
    }
    const ready = deliveries.filter(({ report }) => report.kind === 'ready').flatMap(({ id }) => this.board.get(id) ?? [])
    if (ready.length > 0) {
      const review = reply.verification
      if (!review?.notes || review.notes.length > 500) {
        return { ok: false, reason: 'verification-required', message: '先核对 Worker 报告：用 super110_status 查看证据；再填写 verification_verdict 和说明实际查验结果的 verification_notes（最多 500 字）。证据不足时填 unverified。' } as const
      }
      // Artifact names are local to one result, so a combined reply cites them as ticket_id:name.
      const scope = (ticket: Ticket, name: string) => ready.length > 1 ? ticket.id + ':' + name : name
      const evidenceByTicket = ready.map((ticket) => [
        ...(ticket.workerArtifacts ?? []).filter(({ body }) => body.trim() !== '').map(({ name }) => scope(ticket, name)),
        ...(ticket.workerFiles ?? []).map(({ id }) => id),
      ])
      const available = new Set(evidenceByTicket.flat())
      const cited = review.evidence ?? []
      const missingInteraction = review.verdict === 'verified' && ready.some((ticket) => ticket.interactive &&
        !(ticket.workerArtifacts ?? []).some((artifact) => isCompletedUiInteraction(artifact) && cited.includes(scope(ticket, artifact.name))))
      if (missingInteraction) {
        return { ok: false, reason: 'verification-interaction', message: '这是交互类任务：标 verified 必须引用一份 status 为 completed 的 ui-interaction 记录，证明 Worker 在真实浏览器里实际操作过。没有就让 Worker 用 computer_use 补做，或填写 unverified。' } as const
      }
      if (cited.some((item) => !available.has(item)) ||
          (review.verdict === 'verified' && ready.some((ticket, index) =>
            ticket.workerResultId !== undefined && !evidenceByTicket[index]!.some((item) => cited.includes(item))))) {
        return { ok: false, reason: 'verification-evidence', message: '引用必须来自这次 Worker 结果附带的证据；远程结果标 verified 至少需要一个可确认的引用。否则追问 Worker 或填写 unverified。' } as const
      }
      const zh = /\p{Script=Han}/u.test(reply.text || ready[0]!.originalRequest || ready[0]!.goal)
      const label = zh
        ? review.verdict === 'verified' ? '已核验' : '未完全核验'
        : review.verdict === 'verified' ? 'Verified' : 'Not fully verified'
      const suffix = label + (zh ? '：' : ': ') + review.notes
      const text = [reply.text?.trim(), suffix].filter(Boolean).join('\n\n')
      const limit = this.sources.get(reply.thread.source, reply.thread.instance)?.replyByteLimit
      if (limit !== undefined && Buffer.byteLength(text) > limit) {
        const budget = limit - Buffer.byteLength(suffix) - 2
        return { ok: false, reason: 'reply-too-long', message: '回复加上核验说明超过信道限制。请将 text 缩短至 ' + budget + ' UTF-8 字节以内，再重试。' } as const
      }
      reply = { ...reply, text, workerVerification: review.verdict }
    }
    if (pending === undefined) {
      this.outgoingReplies.set(address, deliveries)
    }
    try {
      const result = await this.replies.send(reply)
      if (!result.ok && pending === undefined) this.outgoingReplies.delete(address)
      return result
    } catch (error) {
      if (reply.thread.replyToMessageId === undefined) this.outgoingReplies.delete(address)
      throw error
    }
  }

  private onReplied(thread: ThreadRef, kind: ReplyKind): void {
    const address = replyAddress(thread)
    if (kind === 'conclusion' && thread.replyToMessageId !== undefined) {
      if (this.settledReplies.has(address)) return
      this.settledReplies.add(address)
    }
    this.unhandledWakes.delete(address)
    this.hostLog('info', `sent ${kind} to ${threadLabel(thread)}`)
    if (kind !== 'conclusion') return
    this.clearReplyDebt(address)
    this.closeDelivered(thread)
  }

  private clearReplyDebt(address: string): void {
    this.unhandledWakes.delete(address)
    this.awaitingReply.delete(address)
    this.dispatchRequests.delete(address)
    if (this.turnThreads.every((target) => replyAddress(target) === address || this.settledReplies.has(replyAddress(target)))) {
      this.turnReplied = true
    }
  }

  /**
   * End the ticket whose result a conclusion just delivered.
   *
   * A ticket is the work, not the record. Once its result has gone out to the
   * people who asked, nothing waits on it: leaving it open is what made 等人
   * mean "nobody will ever look at this", because the stage table had a row
   * for a result awaiting a person and no action that answered it.
   *
   * Only the tickets identified when sending can settle or await a follow-up.
   *
   * @param thread - the conversation that just received a conclusion.
   */
  private closeDelivered(thread: ThreadRef): void {
    const address = replyAddress(thread)
    const delivered = this.outgoingReplies.get(address)
    this.outgoingReplies.delete(address)
    const source = this.sources.get(thread.source, thread.instance)
    const key = threadKey(thread)
    // A sibling ticket dispatched from the same request still answers there,
    // so the original address stays owed until the last of them delivers.
    const ending = new Set((delivered ?? []).flatMap(({ id, report }) => report.kind === 'blocked' ? [] : [id]))
    const siblings = this.board.list({ status: 'open', thread }).filter((other) => !ending.has(other.id))
    for (const { id, report } of delivered ?? []) {
      const ticket = this.board.get(id)
      if (ticket?.status !== 'open' || ticket.reports.at(-1) !== report) continue
      if (report.kind === 'blocked') {
        if (ticket.workerQuestionResultId === undefined || ticket.workerQuestionResultId !== ticket.workerResultId) {
          this.board.expectFollowup(thread, { id, question: report })
        }
      } else {
        if (ticket.workerSessionId !== undefined && source?.linkedWakeWorker?.(thread) === ticket.workerSessionId) {
          for (const entry of ticket.threads) {
            const original = replyAddress(entry.thread)
            if (!entry.contextOnly && entry.key === key && entry.thread.replyToMessageId !== undefined &&
                original !== address && this.awaitingReply.has(original) &&
                !siblings.some((other) => other.threads.some((it) => !it.contextOnly && replyAddress(it.thread) === original))) {
              this.settledReplies.add(original)
              this.clearReplyDebt(original)
            }
          }
        }
        this.board.end(id, 'super', '结论已发出', Date.now())
        this.hostLog('info', `closed ${id}: its result went out to ${threadLabel(thread)}`)
      }
    }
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
    return [...this.lastAttachments]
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
  async dispose(preserveRemoteWorkers = false): Promise<void> {
    await Promise.allSettled(this.sources.live().map(({ kind, instance }) => this.stopSource(kind, instance)))
    for (const [key, unbind] of this.unbinds) {
      unbind()
      this.unbinds.delete(key)
    }
    if (preserveRemoteWorkers && this.spawner.remote) this.dispatcher.detachRemoteWorkers()
    else for (const ticket of this.board.list({ status: 'open' })) {
      // Unload is not a person's decision, so the tickets end as watched, not
      // as called off.
      this.quietTerminations.add(ticket.id)
      await this.dispatcher.cancel(ticket.id, 'super110 is shutting down', 'watchdog')
    }
    await this.superSession.dispose()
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

  private remember(thread: ThreadRef): void {
    this.lastThread = thread
    this.directory.threads.set(threadKey(thread), thread)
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
    if (this.spawner.remote) return Promise.resolve({ ok: false, output: '', reason: 'remote workers require a ticket' })
    return this.localSpawner.spawnDetached(job)
  }
}
