/**
 * The service shell: the Bot registry, each Bot's {@link Orchestrator}, and the
 * convenience API on the default Bot.
 *
 * @module @super110/core/super110
 */

import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SuperSession } from './agent/super-session.ts'
import type { Config } from './index.ts'
import { BOT_ID_PATTERN, BotConfig, DEFAULT_BOT_ID } from './bot-config.ts'
import type { Report, ThreadRef, Ticket, Trigger } from './domain/model.ts'
import type { WorkerMilestone } from './tools/report.ts'
import type { MessageRecord } from './journal/ledger.ts'
import type { DeliverReceipt, InboundEvent, OutboundMessage, Source, SourceFactory, SourceInfo } from './source/contract.ts'
import type { WorkerSpawner } from './dispatch/spawner.ts'

import { Orchestrator } from './service.ts'
import type { GroupPolicyView, IngestOutcome, SourceHealthView, TicketView } from './views.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    super110: Super110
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
    name: (id: string): string | undefined => this.entries.get(id)?.config.name,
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
        selfName: config.name?.trim() || this.options.config.botName,
        persona: config.persona ?? this.options.config.persona,
        model: config.model,
      })
      Object.assign(entry.config, { name: config.name, persona: config.persona, model: config.model })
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

  /**
   * The name a Bot calls itself when its own config says nothing.
   *
   * Exposed on the container as well as on each Orchestrator because packages
   * that mount before the Bot registry does (or a profile running a single
   * unnamed Bot) still need one place to read it from.
   */
  get botName(): string {
    return this.entries.get(DEFAULT_BOT_ID)?.core.botName ?? this.options.config.botName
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

  /**
   * Route one assistant-stream frame to the Bot whose resident session
   * produced it. Workers and other agents are not previewed.
   *
   * @param agent - the agent that published the frame.
   * @param frame - the frame itself.
   */
  observeAssistantStream(agent: Agent, frame: AssistantStreamFrame): void {
    for (const { core } of this.entries.values()) {
      if (agent.session.id === core.session.sessionId) {
        core.observeAssistantStream(frame)
        return
      }
    }
  }

  botOfWorker(sessionId: string): Orchestrator | undefined {
    for (const { core } of this.entries.values()) if (core.ownsWorker(sessionId)) return core
    return undefined
  }

  sourceForSession(sessionId: string, kind: string, { requireCurrentTurn = false, channel, allowRepliedTurn = false }:
    { requireCurrentTurn?: boolean; channel?: string; allowRepliedTurn?: boolean } = {}): Source | undefined {
    for (const { core } of this.entries.values()) {
      if (sessionId === core.session.sessionId) return core.sourceForResident(kind, requireCurrentTurn, channel, allowRepliedTurn)
      if (!requireCurrentTurn && core.ownsWorker(sessionId)) return core.sourceForWorker(sessionId, kind)
    }
    if (requireCurrentTurn) return undefined
    const id = brandString<SessionId>(sessionId)
    for (const { core } of this.entries.values()) {
      const source = core.sourceForOwnedChild(id, kind)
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
   * @returns a disposer that stops the hook from running on later scopes.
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

  /** Put an aside nobody asked for in front of Super, now or at the next turn. */
  hold(text: string, summary?: string, thread?: ThreadRef): void {
    this.core.hold(text, summary, thread)
  }

  /** One line from a running worker: filed on its ticket and Super woken for it. */
  reportFromWorker(input: {
    readonly sessionId: string
    readonly text: string
    readonly milestone: WorkerMilestone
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

  /** Every source kind an installed adaptor has registered, configured or not. */
  sourceKinds(): string[] {
    return [...this.factories.keys()]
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
