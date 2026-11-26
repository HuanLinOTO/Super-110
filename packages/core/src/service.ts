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
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SuperSession } from './agent/super-session.ts'
import type { Config } from './index.ts'
import { BOT_ID_PATTERN, BotConfig, DEFAULT_BOT_ID } from './bot-config.ts'
import type { AttachmentRef, Report, ThreadRef, Trigger, WorkerArtifact } from './domain/model.ts'
import { replyAddress, threadKey, threadLabel, threadOwner } from './domain/model.ts'
import { parseListSpec } from './domain/list-spec.ts'
import type { HistoryEntry } from './source/contract.ts'
import { decideIngest, SeenTriggers, type DropReason, type ListenMode } from './ingest/gate.ts'
import { landImages } from './inbound/land.ts'
import { MessageLedger } from './journal/ledger.ts'
import type { MessageRecord } from './journal/ledger.ts'
import { ReplyOrchestrator, type ReplyInput, type ReplyKind } from './outbound/reply.ts'
import { SourceRouter } from './outbound/router.ts'
import { renderChannelStyle, renderInbound, type ContextMessage, type QuotedMessage } from './prompt/persona.ts'
import { SourceRegistry } from './source/registry.ts'
import type { DeliverReceipt, InboundEvent, OutboundMessage, Source, SourceFactory, SourceHost, SourceInfo, SourceStatus } from './source/contract.ts'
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
  readonly bot?: BotConfig
  readonly legacy?: boolean
  readonly workerSpawner?: WorkerSpawner
}

export class Orchestrator {
  private readonly sources = new SourceRegistry()
  private readonly router: SourceRouter
  private readonly seen = new SeenTriggers()
  private readonly replies: ReplyOrchestrator
  private readonly board: TicketBoard
  private readonly pool: WorkerPool
  private readonly dispatcher: Dispatcher
  private readonly spawner: WorkerSpawner
  private readonly localSpawner: SubagentSpawner
  private readonly superSession: SuperSession
  /** Threads this session has been spoken to in, keyed by thread key. */
  private readonly threads = new Map<string, ThreadRef>()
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

  private get turnThread(): ThreadRef | undefined {
    return this.turnThreads.length === 1 ? this.turnThreads[0] : undefined
  }
  /** Attachments of the message being answered, so "session" can mean the picture they just sent. */
  private lastAttachments: string[] = []
  /** When the resident session's current turn was last woken. */
  private lastWakeAt: number | undefined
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
  private readonly outgoingReplies = new Map<string, { id: string; report: Report } | null>()

  constructor(private readonly options: OrchestratorOptions) {
    const { ctx, config, bot, legacy } = options
    this.router = new SourceRouter(bot?.id)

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
    })

    this.watchdog = new Watchdog(
      {
        board: this.board,
        spawner: this.spawner,
        ...(this.spawner.remote ? { onWorkerTimeout: (ticket: Ticket, reason: string) => this.dispatcher.timeoutRemoteWorker(ticket, reason) } : {}),
        superRunning: () => this.superSession.peek()?.status === 'running',
        superTurnStartedAt: () => this.lastWakeAt,
        cancelSuper: (reason) => {
          const agent = this.superSession.peek()
          // Queued input survives: the turn is what is wedged, not the request.
          agent?.cancel({ kind: 'hook', reason }, { keepInbox: true })
        },
        wakeSuper: (tickets) => {
          this.nudgeSuper(tickets)
        },
        includeFailures: this.spawner.remote === true,
        progressOf: (sessionId) => this.spawner.remote ? Promise.resolve(undefined) : this.workerProgress(sessionId),
      },
      {
        heartbeatTimeoutMs: config.heartbeatTimeoutMs,
        workerTurnTimeoutMs: config.workerTurnTimeoutMs,
        superTurnTimeoutMs: config.superTurnTimeoutMs,
        workerStallTimeoutMs: config.workerStallTimeoutMs,
      },
    )

    this.superSession = new SuperSession({
      ctx,
      stateDir: options.stateDir,
      botId: legacy ? undefined : bot?.id,
      botName: bot?.name,
      model: bot?.model,

      maxTokens: config.maxOutputTokens,
      owners: config.owners,
      persona: config.persona,
      permissionPreset: config.permissionPreset,
      agentPreset: config.superAgentPreset,
      situationalContext: () => this.situationalContext(),
      channelStyle: () => renderChannelStyle(this.lastThread?.source),
      selfIdentity: () => this.selfIdentities(),
      installTools: (agentCtx) => {
        this.applySupervisorBoundary(agentCtx)
        agentCtx.tools.register(
          replyTool({
            orchestrator: { send: (reply, ticketId) => this.sendReply(reply, ticketId) },
            currentThread: () => this.turnThread,
            resolveThread: (hint) => this.findReplyTarget(hint),
            awaiting: () => [...this.awaitingReply.values()],
            addressable: () => this.replyTargets(),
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
        agentCtx.tools.register(peekTool({ peek: (id) => this.peekWorker(id) }))
        agentCtx.tools.register(cancelTool(shared))
        agentCtx.tools.register(tellTool({
          dispatcher: {
            tell: (id, message, answer) => this.handleInbound(
              answer, () => this.dispatcher.tell(id, message, answer), (outcome) => outcome.ok,
            ),
          },
          resolveAnswer: (address) => this.awaitingReply.get(address),
        }))
        agentCtx.tools.register(retryTool(shared))
        agentCtx.tools.register(waitTool({ board: this.board, stageOf: (id) => this.dispatcher.stageOf(id) ?? undefined }))
        agentCtx.tools.register(historyTool({
          read: (thread, count) => this.readHistory(thread, count),
          currentThread: () => this.lastThread,
          resolveThread: (hint) => this.findThread(hint),
          defaultCount: 20,
          maxCount: 50,
        }))
        agentCtx.tools.register(forwardTool({
          read: (thread, forwardId) => this.readForward(thread, forwardId),
          currentThread: () => this.lastThread,
          resolveThread: (hint) => this.findThread(hint),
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
    if (ticket === undefined) return undefined
    const instances = new Set(ticket.threads.map(({ thread }) => thread).filter((thread) => thread.source === kind).map((thread) => thread.instance))
    const candidates = this.sources.live().filter((source) => source.kind === kind && (instances.size === 0 || instances.has(source.instance)))
    return candidates.length === 1 ? candidates[0] : undefined
  }

  sourceForResident(kind: string, requireCurrentTurn = false, channel?: string): Source | undefined {
    if (requireCurrentTurn) {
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

  sourceForDetached(sessionId: SessionId, kind: string): Source | undefined {
    const parent = this.session.peek()
    if (parent === undefined || !this.options.ctx.agents.isOwnedBy(sessionId, parent)) return undefined
    return this.onlySourceOfKind(kind)
  }

  private onlySourceOfKind(kind: string): Source | undefined {
    const candidates = this.sources.live().filter((source) => source.kind === kind)
    return candidates.length === 1 ? candidates[0] : undefined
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
    for (const record of remembered) this.threads.set(record.key, record.thread)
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
      if (!this.threads.has(key)) this.threads.set(key, thread)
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
    artifacts?: WorkerArtifact[]
  }): Promise<boolean> {
    const accepted = this.dispatcher.receiveRemoteResult(
      input.requestId, input.sessionId, input.id, input.status, input.body,
      (ticket) => this.notifyWorkerReport(ticket, input.body, true),
      input.artifacts,
    )
    if (accepted) await this.persistence.flush()
    return accepted
  }

  recoverWorkerReply(thread: ThreadRef): boolean {
    if (!this.spawner.remote) return false
    const address = replyAddress(thread)
    const ticket = this.board.list({ status: 'open' }).find((ticket) =>
      ticket.threads.some((entry) => !entry.contextOnly && entry.awaitingFollowup === undefined &&
        replyAddress(entry.thread) === address))
    if (ticket === undefined) return false
    this.remember(thread)
    this.awaitingReply.set(address, thread)
    const report = ticket.reports.at(-1)
    if (report?.kind === 'ready' || report?.kind === 'failed') this.nudgeSuper([ticket])
    if (report?.kind === 'blocked') this.notifyWorkerReport(ticket, report.text, true)
    return true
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
   * @param agentCtx - the resident session's own context.
   */
  private applySupervisorBoundary(agentCtx: Context): void {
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
    this.forbiddenTools = forbidden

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
              if (action.kind === 'stalled') this.stalls.set(action.ticketId, action.reason)
              if (action.kind === 'resumed') this.stalls.delete(action.ticketId)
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
    // Pictures are stored here, before either consumer sees them: the model is
    // the only one that can read one, and it reads them by path.
    const attachments = await this.land(trigger.attachments)
    // "The picture they just sent" is the most common reference a person means,
    // and asking them for a path instead would be a bot pretending not to see.
    this.lastAttachments = attachments.flatMap((entry) => (entry.path === undefined ? [] : [entry.path]))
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
      return ticket?.workerSessionId !== undefined &&
        !this.board.awaitsFollowup(id) && ticket.reports.at(-1)?.kind !== 'blocked'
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

    const handle = await this.superSession.ensure()
    const agent = handle.agent
    if (agent.status === 'running') {
      // Queued work is kept: the person's message joins the next turn instead of
      // discarding whatever the model had already accepted.
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    }

    const peer = trigger.origin === 'peer'
    const peerRequest = peer && trigger.thread.replyToMessageId !== undefined
    const peerNotice = !peer ? '' : !peerRequest
      ? '<notice>Peer Bot response; no reply is expected.</notice>\n'
      : `<notice>Peer Bot request. Reply with plain text using super110_reply to=${JSON.stringify(replyAddress(trigger.thread))}. If replying with a Worker result or clarification, also specify ticket_id.</notice>\n`
    const wake = createUserMessage(
      {
        content: [
          {
            type: 'text',
            text: peerNotice + renderInbound({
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
      },
    )
    // This turn was woken by a message from exactly this conversation, so it is
    // what a reply without a target means. Recorded beside the debt, not
    // derived from it: what is owed and what this turn is about are two facts,
    // and reading the second off the first is how one group's answer landed in
    // another's chat.
    if (!peer || peerRequest) this.awaitingReply.set(replyAddress(trigger.thread), trigger.thread)
    if (this.spawner.remote && trigger.thread.source === 'nearbot' && trigger.thread.channel === 'session') {
      this.dispatchRequests.set(replyAddress(trigger.thread), trigger.text)
    }
    this.turnThreads = [trigger.thread]
    if (called && !peer) this.unhandledWakes.set(replyAddress(trigger.thread), wake.id)
    this.lastWakeAt = Date.now()
    agent.followup(wake)
    if (called && !peer) void this.remindUnansweredTurn(agent, trigger.thread, wake.id)
    return this.finish(trigger, 'woken')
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
        '<notice>这条用户消息还没有处理。请用 super110_reply 回复 ' + address + '（to 直接抄这个地址）。</notice>',
        '这一轮没有回话',
        thread,
      )
    } catch (error: unknown) {
      this.hostLog('warn', 'unanswered-turn check failed: ' + (error instanceof Error ? error.message : String(error)))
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
        '。用 super110_status 看它的报告，用 super110_reply 指定 ticket_id 把结果回给问你的人；已经回过的跳过。</notice>',
      '下属完成 ' + tickets.map((ticket) => ticket.id).join('、'),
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
    readonly needReply: boolean
  }): { ok: true; ticketId: string; kind: 'progress' | 'blocked' } | { ok: false; reason: 'no-ticket' } {
    const ticket = this.board.ofWorker(input.sessionId)
    if (ticket === undefined) return { ok: false, reason: 'no-ticket' }
    const now = Date.now()
    const kind = input.needReply ? 'blocked' : 'progress'
    this.board.report(
      ticket.id,
      { kind, text: input.text, at: now },
      now,
    )
    this.notifyWorkerReport(ticket, input.text, input.needReply)
    return { ok: true, ticketId: ticket.id, kind }
  }

  private notifyWorkerReport(ticket: Ticket, text: string, needReply: boolean): void {
    // One conversation among the ticket threads makes that conversation the
    // default target; several, and the wake names no room at all.
    const only = ticket.threads.length === 1 ? ticket.threads[0]?.thread : undefined
    const head = '下属 ' + ticket.id + '（' + ticket.goal.slice(0, 40) + '）'
    this.notify(
      needReply
        ? '<notice>' + head + '停下来等答复：' + text +
          '。要回它就 super110_tell；把问题发给人用 super110_reply，ticket_id=' + ticket.id + '。' +
          '收到用户对澄清问题的答复后，用 super110_tell，并把该消息的 reply_to 传给它。无关消息不要转作答复。</notice>'
        : '<notice>' + head + '报了一句进展：' + text +
          '。这是进展，不必回话；只有用户该知道的事才用 super110_reply 说出去。</notice>',
      (needReply ? '下属等答复 ' : '下属进展 ') + ticket.id,
      only,
    )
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

  private notifyForThreads(text: string, summary: string | undefined, threads: readonly ThreadRef[]): void {
    if (threads.some((thread) => thread.botId !== undefined && thread.botId !== this.botId)) {
      throw new Error('super110: notice belongs to another Bot')
    }
    const agent = this.superSession.peek()
    if (agent === undefined) return
    this.turnThreads = threads
    // A notice starts a turn too, so the watchdog's clock for "how long has
    // this turn been running" starts here rather than inheriting the age of the
    // turn that finished before it.
    this.lastWakeAt = Date.now()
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
    for (const ticket of this.board.list({ status: 'open' })) {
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
    this.turnThreads = []
    const sessionId = await this.superSession.reset()
    await this.superSession.ensure()
    this.hostLog('info', `conversation reset; ${dropped.length} ticket(s) dropped, new session ${sessionId}`)
    return { sessionId, tickets: dropped.length }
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
    if (thread.source !== 'nearbot' || ticket?.status !== 'ended' || ticket.ended?.by !== 'super' ||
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
    if (!this.spawner.remote || thread?.source !== 'nearbot') return []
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

  private async sendReply(reply: ReplyInput, ticketId?: string) {
    if (reply.kind === 'progress') return this.replies.send(reply)
    const address = replyAddress(reply.thread)
    const pending = this.outgoingReplies.get(address)
    if (pending !== undefined && ticketId !== undefined && pending?.id !== ticketId) {
      return { ok: false, reason: 'reply-pending', message: '这条用户消息已有待送达的回复。' } as const
    }
    if (pending === undefined) {
      const candidates = this.board.replyCandidates(reply.thread, this.spawner.remote)
      const terminal = (entry: Ticket) => {
        const kind = entry.reports.at(-1)?.kind
        return kind === 'ready' || (this.spawner.remote && kind === 'failed')
      }
      const implicit = reply.thread.replyToMessageId === undefined
        ? candidates.filter(terminal)
        : candidates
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
      this.outgoingReplies.set(address, ticket !== undefined && report !== undefined ? { id: ticket.id, report } : null)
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
    this.awaitingReply.delete(address)
    this.dispatchRequests.delete(address)
    if (this.turnThreads.every((target) => replyAddress(target) === address || this.settledReplies.has(replyAddress(target)))) {
      this.turnThreads = []
    }
    this.closeDelivered(thread)
  }

  /**
   * End the ticket whose result a conclusion just delivered.
   *
   * A ticket is the work, not the record. Once its result has gone out to the
   * people who asked, nothing waits on it: leaving it open is what made 等人
   * mean "nobody will ever look at this", because the stage table had a row
   * for a result awaiting a person and no action that answered it.
   *
   * Only the ticket identified when sending can settle or await a follow-up.
   *
   * @param thread - the conversation that just received a conclusion.
   */
  private closeDelivered(thread: ThreadRef): void {
    const address = replyAddress(thread)
    const delivered = this.outgoingReplies.get(address)
    this.outgoingReplies.delete(address)
    if (delivered == null) return
    if (delivered.report.kind === 'blocked') {
      this.board.expectFollowup(thread, { id: delivered.id, question: delivered.report })
      return
    }
    const ticket = this.board.get(delivered.id)
    if (ticket?.status !== 'open' || ticket.reports.at(-1) !== delivered.report) return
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
    this.threads.set(threadKey(thread), thread)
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
   * @returns the addressable threads, seen ones first.
   */
  private addressable(): ThreadRef[] {
    const out = new Map<string, ThreadRef>()
    const bound = this.options.bot === undefined ? undefined : this.sourceConfigs
    for (const thread of this.threads.values()) {
      if (bound === undefined || bound.has(threadOwner(thread))) out.set(threadKey(thread), thread)
    }
    // A denylist names conversations the bot must stay out of, so folding it into
    // the addressable set would hand the model a target it may not speak in.
    if ((this.options.config.listenMode ?? 'allowlist') === 'denylist') return [...out.values()]
    for (const raw of this.options.config.listen ?? []) {
      const parsed = parseListSpec(raw)
      if (parsed?.source === undefined || parsed.instance === undefined || parsed.channel === undefined) continue
      const thread: ThreadRef = {
        ...(this.options.bot === undefined ? {} : { botId: this.botId }),
        source: parsed.source,
        instance: parsed.instance,
        channel: parsed.channel,
        channelId: parsed.channelId,
      }
      if (bound !== undefined && !bound.has(threadOwner(thread))) continue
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
   */
  private findThread(hint: string): ThreadRef | undefined {
    const trimmed = hint.trim()
    if (trimmed === '') return undefined
    const short: ThreadRef[] = []
    for (const thread of this.addressable()) {
      if (threadLabel(thread) === trimmed || threadKey(thread) === trimmed) return thread
      if (`${thread.channel}:${thread.channelId}` === trimmed || thread.channelId === trimmed) short.push(thread)
    }
    return short.length === 1 ? short[0] : undefined
  }

  private replyTargets(): ThreadRef[] {
    const addressable = this.addressable()
    const bound = new Set(addressable.map(threadKey))
    return [
      ...addressable.filter((thread) => thread.replyToMessageId === undefined),
      ...[...this.awaitingReply.values()].filter((thread) => thread.replyToMessageId !== undefined && bound.has(threadKey(thread))),
    ]
  }

  private findReplyTarget(hint: string): ThreadRef | undefined {
    const targets = this.replyTargets()
    const exact = targets.find((thread) => replyAddress(thread) === hint.trim())
    if (exact !== undefined) return exact
    const thread = this.findThread(hint)
    if (thread?.replyToMessageId === undefined) return thread
    const pending = targets.filter((target) => threadKey(target) === threadKey(thread))
    return pending.length === 1 ? pending[0] : undefined
  }
}

/** Options carried into the service shell. */
export interface Super110Options {
  readonly config: Config
  readonly stateDir: string
}

interface BotEntry {
  readonly config: BotConfig
  readonly core: Orchestrator
  readonly workerSpawner?: WorkerSpawner
  readonly sourceDisposers: Map<string, () => Promise<void>>
  readonly hookDisposers: Map<BotHook, () => void>
  start?: Promise<void>
  stopWatchdog?: () => void
}

type BotHook = (bot: Orchestrator) => (() => void) | void

/** Owns the Bot registry and keeps the existing convenience API on the default Bot. */
export class Super110 extends Service {
  private readonly entries = new Map<string, BotEntry>()
  private readonly factories = new Map<string, SourceFactory>()
  private readonly hooks = new Set<BotHook>()
  private readonly inputs = new Map<string, { kind: string; instance: string; botId: string; config: unknown }>()
  private readonly options: Super110Options
  private lifecycle: Promise<unknown> = Promise.resolve()
  private started = false
  private watching = false
  private closed = false
  private readonly legacy: boolean

  constructor(ctx: Context, options: Super110Options) {
    super(ctx, 'super110')
    this.options = options
    this.legacy = (options.config.bots?.length ?? 0) === 0
    const bots = this.legacy ? [{ id: DEFAULT_BOT_ID }] : options.config.bots!
    const parsed = bots.map((config) => BotConfig(config))
    if (new Set(parsed.map(({ id }) => id)).size !== parsed.length) throw new Error('super110: duplicate Bot id')
    for (const config of parsed) this.add(config)
  }

  readonly bots = {
    list: (): readonly string[] => [...this.entries.keys()],
    get: (id: string): Orchestrator | undefined => this.entries.get(id)?.core,
    create: (input: BotConfig, workerSpawner?: WorkerSpawner): Promise<Orchestrator> => this.mutate(async () => {
      const config = BotConfig(input)
      if (this.entries.has(config.id)) throw new Error('super110: duplicate Bot id: ' + config.id)
      const entry = this.add(config, workerSpawner)
      if (this.started) await this.launch(entry)
      return entry.core
    }),
    configure: (id: string, changes: Omit<BotConfig, 'id'>): Promise<Orchestrator> => this.mutate(async () => {
      const previous = this.entries.get(id)
      if (previous === undefined) throw new Error('super110: unknown Bot: ' + id)
      const config = BotConfig({ ...previous.config, ...changes, id })
      await this.release(previous)
      const entry = this.add(config, previous.workerSpawner)
      if (this.started) await this.launch(entry)
      return entry.core
    }),
    updateProfile: (id: string, changes: Pick<BotConfig, 'name' | 'persona' | 'model'>): Promise<Orchestrator> => this.mutate(async () => {
      const entry = this.entries.get(id)
      if (entry === undefined) throw new Error('super110: unknown Bot: ' + id)
      const config = BotConfig({ ...entry.config, ...changes, id })
      await entry.core.session.updateProfile({
        botName: config.name,
        persona: config.persona ?? this.options.config.persona,
        model: config.model ?? entry.config.model,
      })
      Object.assign(entry.config, { name: config.name, persona: config.persona, model: config.model ?? entry.config.model })
      return entry.core
    }),
    remove: (id: string, preserveRemoteWorkers = false): Promise<boolean> => this.mutate(async () => {
      const entry = this.entries.get(id)
      if (entry === undefined) return false
      await this.release(entry, preserveRemoteWorkers)
      return true
    }),
  }

  private get core(): Orchestrator {
    const core = this.bots.get(DEFAULT_BOT_ID)
    if (core === undefined) throw new Error('super110: the default Bot is not configured')
    return core
  }

  get legacyState(): boolean {
    return this.legacy && this.entries.size === 1 && this.entries.has(DEFAULT_BOT_ID)
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(() => {
      if (this.closed) throw new Error('super110: service is closed')
      return operation()
    })
    this.lifecycle = result.catch(() => undefined)
    return result
  }

  private add(config: BotConfig, workerSpawner?: WorkerSpawner): BotEntry {
    if (!BOT_ID_PATTERN.test(config.id)) throw new Error('super110: invalid Bot id')
    const legacy = this.legacy && config.id === DEFAULT_BOT_ID
    const base = this.options.config
    const core = new Orchestrator({
      ctx: this.ctx,
      bot: config,
      legacy,
      ...(workerSpawner === undefined ? {} : { workerSpawner }),
      stateDir: legacy ? this.stateDir : join(this.stateDir, 'bots', config.id),
      config: {
        ...base,
        persona: config.persona ?? base.persona,
        permissionPreset: config.permissions?.preset ?? base.permissionPreset,
        permissionPolicy: config.permissions?.policy ?? base.permissionPolicy,
        workerWorkspace: legacy ? base.workerWorkspace : '',
      },
    })
    const entry: BotEntry = { config, core, ...(workerSpawner === undefined ? {} : { workerSpawner }), sourceDisposers: new Map(), hookDisposers: new Map() }
    this.entries.set(config.id, entry)
    for (const [kind, factory] of this.factories) entry.sourceDisposers.set(kind, core.registerSource(factory))
    for (const hook of this.hooks) this.attachHook(entry, hook)
    if (this.watching) entry.stopWatchdog = core.startWatchdog()
    return entry
  }

  private accepts(entry: BotEntry, kind: string, instance: string): boolean {
    const allowed = entry.config.sources
    return allowed === undefined || allowed.includes(kind + '/' + instance)
  }

  private async launch(entry: BotEntry): Promise<void> {
    entry.start ??= entry.core.start()
    await entry.start
    await Promise.allSettled([...this.inputs.values()]
      .filter(({ botId, kind, instance }) => botId === entry.config.id && this.accepts(entry, kind, instance))
      .map(({ kind, instance, config }) => entry.core.startSource(kind, instance, config)))
  }

  private async release(entry: BotEntry, preserveRemoteWorkers = false): Promise<void> {
    this.entries.delete(entry.config.id)
    entry.stopWatchdog?.()
    for (const dispose of entry.hookDisposers.values()) dispose()
    await entry.start?.catch(() => undefined)
    await entry.core.dispose(preserveRemoteWorkers)
    await Promise.allSettled([...entry.sourceDisposers.values()].map((dispose) => dispose()))
  }

  private attachHook(entry: BotEntry, hook: BotHook): void {
    const dispose = hook(entry.core)
    if (dispose !== undefined) entry.hookDisposers.set(hook, dispose)
  }

  useBots(hook: BotHook): () => void {
    this.hooks.add(hook)
    for (const entry of this.entries.values()) this.attachHook(entry, hook)
    return () => {
      this.hooks.delete(hook)
      for (const entry of this.entries.values()) {
        entry.hookDisposers.get(hook)?.()
        entry.hookDisposers.delete(hook)
      }
    }
  }

  botOfWorker(sessionId: string): Orchestrator | undefined {
    for (const { core } of this.entries.values()) if (core.ownsWorker(sessionId)) return core
    return undefined
  }

  sourceForSession(sessionId: string, kind: string, { requireCurrentTurn = false, channel }: { requireCurrentTurn?: boolean; channel?: string } = {}): Source | undefined {
    for (const { core } of this.entries.values()) {
      if (sessionId === core.session.sessionId) return core.sourceForResident(kind, requireCurrentTurn, channel)
      if (!requireCurrentTurn && core.ownsWorker(sessionId)) return core.sourceForWorker(sessionId, kind)
    }
    if (requireCurrentTurn) return undefined
    const id = brandString<SessionId>(sessionId)
    for (const { core } of this.entries.values()) {
      const source = core.sourceForDetached(id, kind)
      if (source !== undefined) return source
    }
    return undefined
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
    return this.mutate(async () => {
      if (this.started) return
      this.started = true
      const results = await Promise.allSettled([...this.entries.values()].map((entry) => this.launch(entry)))
      const failures = results.filter((result) => result.status === 'rejected')
      if (failures.length !== 0) throw new AggregateError(failures.map(({ reason }) => reason), 'super110: Bot startup failed')
    })
  }

  startWatchdog(): () => void {
    this.watching = true
    for (const entry of this.entries.values()) entry.stopWatchdog ??= entry.core.startWatchdog()
    return () => {
      this.watching = false
      for (const entry of this.entries.values()) {
        entry.stopWatchdog?.()
        delete entry.stopWatchdog
      }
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

  /** Put one notice into the resident session's inbox. */
  notify(text: string, summary?: string, thread?: ThreadRef): void {
    this.core.notify(text, summary, thread)
  }

  /** One line from a running worker: filed on its ticket and Super woken for it. */
  reportFromWorker(input: {
    readonly sessionId: string
    readonly text: string
    readonly needReply: boolean
  }): ReturnType<Orchestrator['reportFromWorker']> {
    return this.botOfWorker(input.sessionId)?.reportFromWorker(input) ?? { ok: false, reason: 'no-ticket' }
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
    if (this.factories.has(factory.kind)) throw new Error('super110: duplicate source kind: ' + factory.kind)
    this.factories.set(factory.kind, factory)
    for (const entry of this.entries.values()) entry.sourceDisposers.set(factory.kind, entry.core.registerSource(factory))
    return () => this.closed ? Promise.resolve() : this.mutate(async () => {
      this.factories.delete(factory.kind)
      for (const [key, input] of this.inputs) {
        if (input.kind !== factory.kind) continue
        this.inputs.delete(key)
        await this.entries.get(input.botId)?.core.stopSource(input.kind, input.instance)
      }
      for (const entry of this.entries.values()) {
        await entry.sourceDisposers.get(factory.kind)?.()
        entry.sourceDisposers.delete(factory.kind)
      }
    })
  }

  listSources(): SourceInfo[] {
    return this.core.listSources()
  }

  startSource(kind: string, instance: string, config: unknown, botId = DEFAULT_BOT_ID): Promise<void> {
    return this.mutate(async () => {
      const key = kind + '/' + instance
      if (this.inputs.has(key)) throw new Error('super110: duplicate source instance: ' + key)
      const entry = this.entries.get(botId)
      this.inputs.set(key, { kind, instance, botId, config })
      if (entry !== undefined && this.accepts(entry, kind, instance)) await entry.core.startSource(kind, instance, config)
    })
  }

  stopSource(kind: string, instance: string): Promise<void> {
    if (this.closed) return Promise.resolve()
    return this.mutate(async () => {
      const key = kind + '/' + instance
      const input = this.inputs.get(key)
      if (input === undefined) return
      this.inputs.delete(key)
      await this.entries.get(input.botId)?.core.stopSource(kind, instance)
    })
  }

  reconnectSource(kind: string, instance: string): Promise<void> {
    return this.core.reconnectSource(kind, instance)
  }

  ingest(kind: string, instance: string, event: InboundEvent): Promise<IngestOutcome> {
    const input = this.inputs.get(kind + '/' + instance)
    const bot = input === undefined ? undefined : this.entries.get(input.botId)
    if (bot === undefined || !this.accepts(bot, kind, instance)) throw new Error('super110: source has no active Bot binding')
    return bot.core.ingest(kind, instance, event)
  }

  deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    return this.core.deliver(thread, message)
  }

  async dispose(): Promise<void> {
    this.closed = true
    await this.lifecycle
    await Promise.all([...this.entries.values()].map((entry) => this.release(entry, true)))
  }
}
