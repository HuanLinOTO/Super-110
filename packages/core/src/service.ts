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
import type { Config } from './index.ts'
import type { ThreadRef, Trigger } from './domain/model.ts'
import { threadKey } from './domain/model.ts'
import type { HistoryEntry } from './source/contract.ts'
import { decideIngest, SeenTriggers, type DropReason, type ListenMode } from './ingest/gate.ts'
import { ReplyOrchestrator } from './outbound/reply.ts'
import { SourceRouter } from './outbound/router.ts'
import { renderInbound, type ContextMessage, type QuotedMessage } from './prompt/persona.ts'
import { SourceRegistry } from './source/registry.ts'
import type { DeliverReceipt, InboundEvent, OutboundMessage, SourceFactory, SourceHost, SourceInfo, SourceStatus } from './source/contract.ts'
import { Dispatcher } from './dispatch/dispatcher.ts'
import { WorkerPool } from './dispatch/pool.ts'
import { SubagentSpawner } from './dispatch/subagent-spawner.ts'
import { TicketBoard } from './dispatch/tickets.ts'
import { cancelTool, dispatchTool, retryTool, statusTool } from './tools/dispatch.ts'
import { waitTool } from './tools/wait.ts'
import { Watchdog } from './watchdog/watchdog.ts'
import { forwardTool, historyTool } from './tools/history.ts'
import { replyTool } from './tools/reply.ts'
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

/**
 * Tools the resident session must not have.
 *
 * The whole design rests on Super being unable to do the work rather than
 * unwilling: a prompt that says "delegate" is a suggestion, while a tool that
 * is not there is a boundary. Only read-shaped tools survive — reading is how
 * Super answers a question without handing it out, and `md2img` / image
 * generation are presentation, not work.
 *
 * Names are denied one at a time and unknown names are ignored, because a
 * deployment that never installed `pwsh` must not fail to start over it.
 */
export const SUPERVISOR_DENY = [
  'bash',
  'pwsh',
  'write',
  'edit',
  'patch',
  'multi_edit',
  'fs_write',
  'subagent',
  'subagent_control',
  'present',
  'todo_write',
  'cordis',
  'schedule',
  'workflow',
  'skill',
  'goal',
  'browser',
  'browser_use',
] as const

/** What a deployment allows, as the panel edits it. */
export interface GroupPolicyView {
  /** Whether the two lists admit or exclude. */
  readonly listenMode: ListenMode
  readonly listenGroups: readonly string[]
  readonly adminOnlyGroups: readonly string[]
  readonly listenPrivate: readonly string[]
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
  private readonly superSession: SuperSession
  /** Threads this session has been spoken to in, keyed by thread key. */
  private readonly threads = new Map<string, ThreadRef>()
  /** Route disposers, so stopping an instance also stops it receiving replies. */
  private readonly unbinds = new Map<string, () => void>()
  private lastThread: ThreadRef | undefined
  /** Attachments of the message being answered, so "session" can mean the picture they just sent. */
  private lastAttachments: string[] = []
  /** When the resident session's current turn was last woken. */
  private lastWakeAt: number | undefined
  private readonly watchdog: Watchdog
  private readonly persistence: BoardPersistence
  /**
   * Conversations whose message has not been answered yet, keyed by thread.
   *
   * Super carries every group's conversation at once, so "reply to the newest
   * message" is not a routing rule — with two groups waiting it is a coin flip.
   * A thread stays here until a conclusion goes out for it.
   */
  private readonly awaitingReply = new Map<string, ThreadRef>()
  /** Tools other packages asked to install into the resident session. */
  private readonly externalTools: ((agentCtx: Context) => void)[] = []

  constructor(private readonly options: OrchestratorOptions) {
    const { ctx, config } = options

    // Persistence first: the board's mutation hook is wired at construction, so
    // a ticket created in the first second of uptime is already durable.
    this.persistence = new BoardPersistence({
      ctx,
      log: (level, message) => this.hostLog(level, message),
    })
    this.board = new TicketBoard((ticket) => this.persistence.saveTicket(ticket))

    this.pool = new WorkerPool(config.maxWorkers)
    this.replies = new ReplyOrchestrator(this.router, {
      replyMaxChars: config.replyMaxChars,
      longDocMinChars: config.longDocMinChars,
    })

    this.spawner = new SubagentSpawner({
      ctx,
      // The worker is a child of the resident session, so it can only be
      // spawned while that session is open.
      parent: () => this.superSession.peek(),
      agentPreset: config.workerAgentPreset,
      reasoningEffort: () => config.workerReasoningEffort,
      cwdFor: (ticketId) => join(options.stateDir, 'work', ticketId),
    })
    this.dispatcher = new Dispatcher({
      board: this.board,
      pool: this.pool,
      spawner: this.spawner,
      onSettled: (ticket) => {
        // The outcome is delivered by Super, not injected into its inbox: a
        // report landing mid-turn would interrupt whatever it was saying.
        this.hostLog('info', `ticket ${ticket.id} settled: ${this.dispatcher.stageOf(ticket.id) ?? 'ended'}`)
      },
    })

    this.watchdog = new Watchdog(
      {
        board: this.board,
        spawner: this.spawner,
        superRunning: () => this.superSession.peek()?.status === 'running',
        superTurnStartedAt: () => this.lastWakeAt,
        cancelSuper: (reason) => {
          const agent = this.superSession.peek()
          // Queued input survives: the turn is what is wedged, not the request.
          agent?.cancel({ kind: 'hook', reason }, { keepInbox: true })
        },
      },
      {
        heartbeatTimeoutMs: config.heartbeatTimeoutMs,
        workerTurnTimeoutMs: config.workerTurnTimeoutMs,
        superTurnTimeoutMs: config.superTurnTimeoutMs,
      },
    )

    this.superSession = new SuperSession({
      ctx,
      stateDir: options.stateDir,

      maxTokens: config.maxOutputTokens,
      owners: config.owners,
      persona: config.persona,
      permissionPreset: config.permissionPreset,
      agentPreset: config.superAgentPreset,
      situationalContext: () => this.situationalContext(),
      installTools: (agentCtx) => {
        this.applySupervisorBoundary(agentCtx)
        agentCtx.tools.register(
          replyTool({
            orchestrator: this.replies,
            currentThread: () => this.currentReplyThread(),
            resolveThread: (hint) => this.findThread(hint),
            awaiting: () => [...this.awaitingReply.values()],
            addressable: () => this.addressable(),
            onReplied: (thread, kind) => {
              this.hostLog('info', `sent ${kind} to ${thread.channel}:${thread.channelId}`)
              if (kind === 'conclusion') this.awaitingReply.delete(threadKey(thread))
            },
          }),
        )
        const shared = {
          dispatcher: this.dispatcher,
          board: this.board,
          currentThread: () => this.lastThread,
          stageOf: (ticketId: string) => this.dispatcher.stageOf(ticketId) ?? undefined,
        }
        agentCtx.tools.register(dispatchTool(shared))
        agentCtx.tools.register(statusTool(shared))
        agentCtx.tools.register(cancelTool(shared))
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
        for (const install of this.externalTools) install(agentCtx)
      },
    })
  }

  /** The live resident session, when one is open. */
  get session(): SuperSession {
    return this.superSession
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
    const stored = this.persistence.loadTickets()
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
   * Take away the tools that would let the resident session do the work itself.
   *
   * Registered inside `setup`, which is the only place a scoped restriction is
   * legal: a context-global restriction would mask every agent, worker included.
   *
   * @param agentCtx - the resident session's own context.
   */
  private applySupervisorBoundary(agentCtx: Context): void {
    const tools = agentCtx.tools as unknown as { restrict?: (filter: { deny?: string[] }) => () => void }
    if (typeof tools.restrict !== 'function') {
      this.hostLog('warn', 'tools.restrict() is unavailable: Super keeps the work tools it should not have')
      return
    }
    // What the deployment actually offers, so an operator can see whether the
    // boundary was drawn where they think it was. Diagnostic only: a registry
    // without `definitions()` still gets the restriction below.
    const definitions = (tools as unknown as { definitions?: (scope?: unknown) => readonly { name?: string }[] })
      .definitions
    let visible: string[] = []
    if (typeof definitions === 'function') {
      // The agent's own view first. After the presets took over the assembly the
      // global list is nearly empty (it is a different world), so reporting that
      // one would describe a tool set this agent cannot touch.
      try {
        visible = definitions.call(agentCtx.tools, agentCtx as unknown as never).map((entry) => entry.name ?? '?')
      } catch {
        try {
          visible = definitions.call(agentCtx.tools).map((entry) => entry.name ?? '?')
        } catch (error: unknown) {
          this.hostLog('warn', 'could not list the tools: ' + (error instanceof Error ? error.message : String(error)))
        }
      }
      // Deliberately not "Super's tools": with presets in play the assembly owns
      // the tool set, and what a plugin can see from inside `setup` is only the
      // global layer. The preset's own tools mount after this point, so listing
      // them here would print a half-built world.
      this.hostLog('info', 'super sees ' + String(visible.length) + ' global tool(s): ' + visible.join(', '))
    }

    const denied: string[] = []
    const refused: string[] = []
    for (const tool of SUPERVISOR_DENY) {
      try {
        tools.restrict({ deny: [tool] })
        denied.push(tool)
      } catch (error: unknown) {
        // A name this deployment does not offer is not a boundary that needs
        // drawing; a name it *does* offer but refuses is a bug worth seeing.
        if (visible.includes(tool)) refused.push(tool + ': ' + (error instanceof Error ? error.message : String(error)))
      }
    }
    this.hostLog(
      'info',
      denied.length === 0 ? 'super boundary: none of the work tools are present' : 'super cannot use: ' + denied.join(', '),
    )
    if (refused.length > 0) this.hostLog('warn', 'restriction refused: ' + refused.join(' | '))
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
        for (const action of this.watchdog.sweep()) {
          this.hostLog(action.kind === 'cancel-super' ? 'warn' : 'info', 'watchdog: ' + action.kind)
        }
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
    const trigger: Trigger = {
      ...event,
      id: `${kind}/${instance}/${event.eventId}`,
      receivedAt: Date.now(),
    }

    const config = this.options.config
    const decision = decideIngest({
      trigger,
      policy: {
        listenMode: config.listenMode ?? 'allowlist',
        listenGroups: config.listenGroups ?? [],
        listenPrivate: config.listenPrivate ?? [],
        adminOnlyGroups: config.adminOnlyGroups ?? [],
        owners: config.owners,
        admins: config.admins ?? [],
        permissionPolicy: config.permissionPolicy ?? {},
      },
      seen: this.seen,
    })
    if (decision.action === 'drop') {
      // Logged because "the bot did not answer" is the question an operator
      // actually asks, and a dropped trigger is the most common answer. Without
      // this line the only evidence is silence.
      this.hostLog(
        'info',
        'dropped ' + decision.reason + ' from ' + trigger.thread.channel + ':' + trigger.thread.channelId +
          ' (event ' + event.eventId + ')',
      )
      return `dropped-${decision.reason}`
    }

    this.seen.add(trigger.id)
    this.remember(trigger.thread)
    // Remembered for `images: ["session"]`: "the picture they just sent" is the
    // most common reference a person means, and asking them for a path instead
    // would be a bot pretending not to see.
    this.lastAttachments = trigger.attachments.flatMap((entry) => (entry.path === undefined ? [] : [entry.path]))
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
        addressed: trigger.addressed,
        at: trigger.receivedAt,
        ...(quoted === undefined ? {} : { quoted }),
        ...(context.length === 0 ? {} : { context }),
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
      // An addressed message does not stop at the worker. The worker needs it as
      // context, but answering the person is still Super's job — swallowing it
      // here would leave a person talking to a bot that went quiet because it
      // happened to have work in progress. Ambient traffic (not addressed) does
      // stop here: a worker following a group should not make the bot chattier.
      if (!trigger.addressed) return 'fanned-out'
    }

    const handle = await this.superSession.ensure()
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
            }),
          },
        ],
        source: {
          kind: 'super110',
          form: 'notice',
          summary: boundContextSummary(
            `${trigger.thread.channel} ${trigger.thread.channelId} ← ${trigger.sender.name}`,
          ),
          sourceKind: trigger.thread.source,
          threadKey: threadKey(trigger.thread),
          addressed: trigger.addressed,
        },
      }),
    )
    this.awaitingReply.set(threadKey(trigger.thread), trigger.thread)
    this.lastWakeAt = Date.now()
    return 'woken'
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
      return { sender: entry.sender, text: entry.text, at: entry.at }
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
    this.lastAttachments = []
    this.lastThread = undefined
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
  situationalContext(): string {
    const open = this.board.list({ status: 'open' })
    if (open.length === 0) return ''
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
    return [
      '【正在进行的活】',
      ...lines,
      ...(hidden > 0 ? ['（还有 ' + hidden + ' 件未列出）'] : []),
      ...(waiting.length > 0 ? ['', '【卡在等人回答】', ...waiting] : []),
      '',
      '这些活是下属代理在做，你不用自己动手。要用结果就用 super110_reply 说给人听，要停就 super110_cancel。',
    ].join('\n')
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
      listenGroups: [...(config.listenGroups ?? [])],
      adminOnlyGroups: [...(config.adminOnlyGroups ?? [])],
      listenPrivate: [...(config.listenPrivate ?? [])],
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

  /**
   * Judge a reply without sending it — what the panel's preview shows.
   *
   * @param input - text, kind and attachments as they would be sent.
   * @returns whether it would go out, and why not when it would not.
   */
  previewOutbound(input: {
    text?: string
    kind?: 'progress' | 'conclusion'
    attachments?: readonly string[]
  }): { ok: boolean; kind: string; message: string } {
    const thread = this.lastThread
    if (thread === undefined) return { ok: false, kind: 'no-thread', message: '还没有任何会话，无从预览。' }
    const kind = input.kind ?? 'conclusion'
    const rejection = this.replies.inspect({
      thread,
      kind,
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    })
    if (rejection !== undefined) return { ok: false, kind: rejection.kind, message: this.replies.explain(rejection) }
    return { ok: true, kind, message: '可以发出。' }
  }

  /** Local paths of the attachments on the message being answered. */
  currentAttachments(): string[] {
    return [...this.lastAttachments]
  }

  /**
   * Let another package install tools into the resident session.
   *
   * Registration happens inside the session's `setup`, which runs when a
   * session opens. A tool registered while a session is already open therefore
   * takes effect on the next open — and says so, instead of looking installed
   * and being unreachable.
   *
   * @param install - receives the session's scoped context.
   * @returns a disposer that stops installing it.
   */
  registerTool(install: (agentCtx: Context) => void): () => void {
    this.externalTools.push(install)
    if (this.superSession.peek() !== undefined) {
      this.hostLog('warn', 'a tool was registered after the resident session opened; it applies on the next open')
    }
    return () => {
      const index = this.externalTools.indexOf(install)
      if (index >= 0) this.externalTools.splice(index, 1)
    }
  }

  /** Deliver one outbound message through the source that owns the thread. */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    return this.router.deliver(thread, message)
  }

  /** Release every source route, every running ticket, and the resident session. */
  async dispose(): Promise<void> {
    for (const [key, unbind] of this.unbinds) {
      unbind()
      this.unbinds.delete(key)
    }
    for (const ticket of this.board.list({ status: 'open' })) {
      // Unload is not a person's decision, so the tickets end as watched, not
      // as called off.
      this.board.end(ticket.id, 'watchdog', 'super110 is shutting down', Date.now())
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

  /**
   * Where a reply with no explicit `to` should go.
   *
   * One waiting conversation: that one. Several: undefined, so the tool refuses
   * and names them instead of picking. None (a session that was poked from the
   * Web UI, say): the last thread seen.
   */
  private currentReplyThread(): ThreadRef | undefined {
    const waiting = [...this.awaitingReply.values()]
    if (waiting.length === 1) return waiting[0]
    if (waiting.length > 1) return undefined
    return this.lastThread
  }

  private remember(thread: ThreadRef): void {
    this.lastThread = thread
    this.threads.set(threadKey(thread), thread)
  }

  /**
   * Every conversation this deployment may address.
   *
   * Two sources and no third: the threads this process has actually heard from,
   * and the listening lists in the config. The listening lists are the
   * deployment's own statement of where the bot belongs, so a conversation on
   * them is addressable before anyone has spoken there — without that fallback
   * "tell the owner" is impossible on a fresh boot, because nobody has messaged
   * this process yet, and a model told "unknown target" has no way to fix it.
   *
   * One list feeds both the resolver and the refusal message, so the model is
   * never told "not allowed" and "available" about the same id.
   *
   * @returns the addressable threads, seen ones first.
   */
  private addressable(): ThreadRef[] {
    const out = new Map<string, ThreadRef>()
    for (const thread of this.threads.values()) out.set(threadKey(thread), thread)
    const origin = this.sourceFor()
    if (origin === undefined) return [...out.values()]
    // A denylist names conversations the bot must stay out of, so folding it into
    // the addressable set would hand the model a target it may not speak in.
    if ((this.options.config.listenMode ?? 'allowlist') === 'denylist') return [...out.values()]
    const lists: readonly (readonly [string, readonly string[]])[] = [
      ['group', this.options.config.listenGroups ?? []],
      ['private', this.options.config.listenPrivate ?? []],
    ]
    for (const [channel, ids] of lists) {
      for (const raw of ids) {
        const channelId = raw.trim()
        if (channelId === '') continue
        const thread: ThreadRef = { ...origin, channel, channelId }
        const key = threadKey(thread)
        if (!out.has(key)) out.set(key, thread)
      }
    }
    return [...out.values()]
  }

  /**
   * Which source owns a thread the config names but this process has not seen.
   *
   * The last thread is the truthful answer in every real deployment (one bot,
   * one platform). The bound-source list is the fallback for a config-driven
   * send from a process that has not received a single message yet.
   *
   * @returns the source identity, or undefined when nothing is bound.
   */
  private sourceFor(): { source: string; instance: string } | undefined {
    if (this.lastThread !== undefined) {
      return { source: this.lastThread.source, instance: this.lastThread.instance }
    }
    const [first] = this.router.list()
    if (first === undefined) return undefined
    const cut = first.indexOf('/')
    if (cut <= 0) return undefined
    return { source: first.slice(0, cut), instance: first.slice(cut + 1) }
  }

  /** Resolve a model-supplied hint: the full key, `channel:id`, or a bare id. */
  private findThread(hint: string): ThreadRef | undefined {
    const trimmed = hint.trim()
    if (trimmed === '') return undefined
    for (const thread of this.addressable()) {
      if (threadKey(thread) === trimmed) return thread
      if (`${thread.channel}:${thread.channelId}` === trimmed) return thread
      if (thread.channelId === trimmed) return thread
    }
    return undefined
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

  constructor(ctx: Context, options: Super110Options) {
    super(ctx, 'super110')
    this.core = new Orchestrator({ ctx, config: options.config, stateDir: options.stateDir })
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

  /** Every ticket, projected for readers outside the core. */
  listTickets(filter: { status?: Ticket['status'] } = {}): TicketView[] {
    return this.core.listTickets(filter)
  }

  /** One ticket by id. */
  getTicket(id: string): TicketView | undefined {
    return this.core.getTicket(id)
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

  /** Judge a reply without sending it. */
  previewOutbound(input: {
    text?: string
    kind?: 'progress' | 'conclusion'
    attachments?: readonly string[]
  }): { ok: boolean; kind: string; message: string } {
    return this.core.previewOutbound(input)
  }

  /** Local paths attached to the message currently being answered. */
  currentAttachments(): string[] {
    return this.core.currentAttachments()
  }

  /** Install a tool into the resident session. */
  registerTool(install: (agentCtx: Context) => void): () => void {
    return this.core.registerTool(install)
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
