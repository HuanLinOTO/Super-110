import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BOT_ID_PATTERN, BotConfig, errorMessage, type SlashEntry, type Super110 } from '@super110/core'
import { workerFileReport } from './present.ts'
import { NEARBOT_KIND, NearBotBridge, NearBotSource, truncateUtf8, type BridgeCommand, type Credentials } from './source.ts'
import { NearBotWorkerSpawner } from './worker-spawner.ts'

type ManagedBot = Pick<BotConfig, 'id' | 'model'> & { name: string; persona: string; peerToken?: string }
type LifecycleCommand = Extract<BridgeCommand, { type: 'bot.create' | 'bot.update' | 'bot.delete' }>

/** One adaptor package as the runtime catalog names it. */
export interface CatalogAdaptor {
  /** The source kind the adaptor registers. */
  id: string
  name: string
}

/** The chat adaptors the Super-110 bundle ships, by source kind. */
export const BUNDLED_ADAPTORS: readonly CatalogAdaptor[] = [
  { id: 'nearbot', name: 'NearBot' },
  { id: 'onebot', name: 'OneBot' },
  { id: 'telegram', name: 'Telegram' },
  { id: 'matrix', name: 'Matrix' },
  { id: 'slack', name: 'Slack' },
  { id: 'discord', name: 'Discord' },
  { id: 'feishu', name: 'Feishu' },
  { id: 'dingtalk', name: 'DingTalk' },
  { id: 'wecom', name: 'WeCom' },
  { id: 'qqbot', name: 'QQ Bot' },
  { id: 'github', name: 'GitHub' },
]

/** The `runtime.catalog` bridge event. */
export interface RuntimeCatalog {
  type: 'runtime.catalog'
  commands: SlashEntry[]
  skills: SlashEntry[]
  adaptors: (CatalogAdaptor & { enabled: boolean })[]
}

/** How often the catalog is compared with the last one Control accepted. */
const CATALOG_INTERVAL_MS = 5_000
/** Control reads at most 64 KiB of one bridge event. */
const CATALOG_MAX_BYTES = 60_000
const CATALOG_DESCRIPTION_CHARS = 200

function catalogEntry({ name, description }: SlashEntry): SlashEntry {
  const flat = description.replaceAll(/\s+/g, ' ').trim()
  return { name, description: flat.length <= CATALOG_DESCRIPTION_CHARS ? flat : flat.slice(0, CATALOG_DESCRIPTION_CHARS - 1) + '…' }
}

/** Drop trailing skills, then commands, until the event fits Control's request limit. */
function fitCatalog(catalog: RuntimeCatalog): RuntimeCatalog {
  while (Buffer.byteLength(JSON.stringify(catalog)) > CATALOG_MAX_BYTES) {
    if (catalog.skills.length > 0) catalog.skills.pop()
    else if (catalog.commands.length > 0) catalog.commands.pop()
    else break
  }
  return catalog
}

export class NearBotControl {
  private readonly bridge: NearBotBridge
  private readonly statePath: string
  private readonly abort = new AbortController()
  private readonly managed = new Map<string, ManagedBot>()
  private readonly shadowed = new Map<string, ManagedBot>()
  private readonly applied = new Set<string>()
  private readonly publishedTasks = new Map<string, Map<string, number>>()
  private run: Promise<void> | undefined
  /** Aborted to compare the catalog now rather than at the next interval. */
  private catalogDue = new AbortController()

  constructor(
    private readonly service: Super110,
    private readonly credentials: Credentials,
    private readonly warn: (message: string) => void,
    private readonly adaptors: readonly CatalogAdaptor[] = BUNDLED_ADAPTORS,
    private readonly debug: (message: string) => void = (message) => console.debug('[super110/nearbot/control]', message),
  ) {
    this.bridge = new NearBotBridge(credentials, true)
    this.statePath = join(service.stateDir, 'nearbot-bots.json')
  }

  start(): Promise<void> {
    return this.run ??= this.restoreAndPoll()
  }

  async stop(): Promise<void> {
    this.abort.abort()
    await this.run?.catch(() => undefined)
    for (const id of this.managed.keys()) {
      await this.remove(id, true)
    }
  }

  private async restoreAndPoll(): Promise<void> {
    const stored = await readFile(this.statePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (stored !== undefined) {
      const { bots, applied } = JSON.parse(stored)
      if (!Array.isArray(bots) || !Array.isArray(applied) || !applied.every((id) => typeof id === 'string')) {
        throw new Error('invalid saved NearBot lifecycle state')
      }
      for (const raw of bots) {
        if (this.abort.signal.aborted) return
        const { id, name, persona, model } = BotConfig(raw)
        if (name === undefined || persona === undefined) throw new Error('invalid saved NearBot Bot')
        const bot = { id, name, persona, model, ...(typeof raw.peerToken === 'string' ? { peerToken: raw.peerToken } : {}) }
        if (this.service.bots.get(id) !== undefined) {
          this.warn('Skipping saved NearBot Bot ' + id + ': ID is configured outside NearBot control')
          this.shadowed.set(id, bot)
        } else {
          await this.upsert(bot)
        }
      }
      for (const id of applied) this.applied.add(id)
    }
    await Promise.all([
      this.bridge.poll(this.abort.signal, (command) => this.accept(command), this.warn),
      this.publishTasks(),
      this.publishCatalog(),
    ])
  }

  /**
   * Report the runtime catalog once connected and again whenever it changes.
   *
   * A Control that predates the event answers HTTP 400; that catalog is then
   * treated as delivered, so nothing is retried until the catalog changes.
   */
  private async publishCatalog(): Promise<void> {
    const { signal } = this.abort
    let delivered: string | undefined
    let reported: string | undefined
    while (!signal.aborted) {
      const due = this.catalogDue.signal
      let digest: string | undefined
      try {
        const catalog = await this.catalog()
        digest = JSON.stringify(catalog)
        if (digest !== delivered) {
          const response = await this.bridge.post('events', signal, 10_000, catalog)
          await response.body?.cancel()
          if (response.status !== 204 && response.status !== 400) throw new Error(`NearBot runtime catalog returned HTTP ${response.status}`)
          if (response.status === 400) this.debug('NearBot Control does not accept the runtime catalog')
          delivered = digest
        }
      } catch (error) {
        if (!signal.aborted && reported !== (digest ?? '')) {
          reported = digest ?? ''
          this.debug('runtime catalog not delivered: ' + errorMessage(error))
        }
      }
      await delay(CATALOG_INTERVAL_MS, undefined, { signal: AbortSignal.any([signal, due]) }).catch(() => {})
    }
  }

  private refreshCatalog(): void {
    this.catalogDue.abort()
    this.catalogDue = new AbortController()
  }

  /** Commands and skills of the first managed Bot with an open session, and every bundled adaptor. */
  private async catalog(): Promise<RuntimeCatalog> {
    const bot = [...this.managed.keys()].map((id) => this.service.bots.get(id))
      .find((core) => core?.session.peek() !== undefined)
    const { commands, skills } = bot === undefined ? { commands: [], skills: [] } : await bot.slashCatalog()
    const registered = new Set(this.service.sourceKinds())
    return fitCatalog({
      type: 'runtime.catalog',
      commands: commands.map(catalogEntry),
      skills: skills.map(catalogEntry),
      adaptors: this.adaptors.map(({ id, name }) => ({ id, name, enabled: registered.has(id) })),
    })
  }

  private async publishTasks(): Promise<void> {
    const { signal } = this.abort
    while (!signal.aborted) {
      for (const botId of this.managed.keys()) {
        const bot = this.service.bots.get(botId)
        if (bot === undefined || signal.aborted) continue
        let revisions = this.publishedTasks.get(botId)
        if (revisions === undefined) {
          try {
            const ids = bot.ticketBoardDurable ? await this.listPublishedTasks(botId, signal) : []
            if (signal.aborted || !this.managed.has(botId)) continue
            revisions = new Map(ids.map(id => [id, 0]))
            this.publishedTasks.set(botId, revisions)
          } catch (error) {
            if (!signal.aborted) this.warn(errorMessage(error))
            continue
          }
        }
        const tickets = new Map(bot.listTickets().map(ticket => [ticket.id, ticket]))
        for (const id of revisions.keys()) {
          if (signal.aborted || !this.managed.has(botId)) break
          if (tickets.has(id)) continue
          try {
            const result = await this.bridge.post('events', signal, 10_000, { type: 'worker.task.remove', botId, ticketId: id })
            if (result.status !== 204) await this.bridge.fail(result, 'Worker task removal')
            revisions.delete(id)
          } catch (error) {
            if (!signal.aborted) this.warn(errorMessage(error))
          }
        }
        for (const ticket of tickets.values()) {
          if (signal.aborted || !this.managed.has(botId)) break
          const revision = revisions.get(ticket.id) ?? 0
          if (revision >= ticket.revision) continue
          revisions.set(ticket.id, revision)
          try {
            const workerTask = {
              ticketId: ticket.id, revision: ticket.revision, goal: truncateUtf8(ticket.goal),
              status: ticket.status === 'ended' ? 'ended' : ticket.stage,
              createdAt: new Date(ticket.createdAt).toISOString(),
              updatedAt: new Date(ticket.updatedAt).toISOString(),
              ...(ticket.workerSessionId === undefined ? {} : { sessionId: ticket.workerSessionId }),
            }
            const acceptance = ticket.acceptance?.slice(0, 10).map((criterion) => truncateUtf8(criterion, 500))
            let result = await this.bridge.post('events', signal, 10_000, {
              type: 'worker.task.update', botId,
              workerTask: acceptance === undefined ? workerTask : { ...workerTask, acceptance },
            })
            if (acceptance !== undefined && result.status === 400) {
              // A Control release without acceptance criteria rejects the field; the task itself still publishes.
              const problem = await result.json().catch(() => undefined) as { error?: string } | undefined
              if (problem?.error !== 'invalid JSON body') throw new Error('NearBot Worker task update returned HTTP 400')
              result = await this.bridge.post('events', signal, 10_000, { type: 'worker.task.update', botId, workerTask })
            }
            if (result.status !== 204) await this.bridge.fail(result, 'Worker task update')
            revisions.set(ticket.id, ticket.revision)
          } catch (error) {
            if (!signal.aborted) this.warn(errorMessage(error))
          }
        }
      }
      await delay(1000, undefined, { signal }).catch(() => {})
    }
  }

  private async listPublishedTasks(botId: string, signal: AbortSignal): Promise<string[]> {
    const result = await this.bridge.post('events', signal, 10_000, { type: 'worker.tasks.list', botId })
    if (result.status !== 200) await this.bridge.fail(result, 'Worker task inventory')
    const ids: unknown = await result.json()
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('Invalid NearBot Worker task inventory')
    return ids
  }

  private instance(id: string): string {
    return 'control-' + id
  }

  private async upsert(bot: ManagedBot): Promise<void> {
    const { id, peerToken, ...profile } = bot
    const instance = this.instance(id)
    const config = { id, ...profile, sources: [NEARBOT_KIND + '/' + instance] }
    const previous = this.managed.get(id)
    if (previous !== undefined) {
      if (JSON.stringify(previous) !== JSON.stringify(bot)) {
        await this.service.bots.updateProfile(id, { name: bot.name, persona: bot.persona, model: bot.model })
      }
      const source = this.service.bots.get(id)?.sourceForResident(NEARBOT_KIND)
      if (peerToken !== undefined && source instanceof NearBotSource) source.setPeerToken(peerToken)
    } else {
      if (this.service.bots.get(id) !== undefined) throw new Error('Bot ID is already configured outside NearBot control')
      try {
        await this.service.bots.create(config, new NearBotWorkerSpawner(this.bridge, id, this.warn))
        await this.service.startSource(NEARBOT_KIND, instance, { ...this.credentials, managedBotId: id, ...(peerToken === undefined ? {} : { peerToken }) }, id)
      } catch (error) {
        await this.remove(id)
        throw error
      }
    }
    this.managed.set(id, bot)
    this.refreshCatalog()
  }

  private async remove(id: string, preserveRemoteWorkers = false): Promise<void> {
    await this.service.stopSource(NEARBOT_KIND, this.instance(id))
    await this.service.bots.remove(id, preserveRemoteWorkers)
    this.managed.delete(id)
    this.publishedTasks.delete(id)
    this.refreshCatalog()
  }

  private async persist(commandId: string): Promise<void> {
    const next = JSON.stringify({ bots: [...this.managed.values(), ...this.shadowed.values()], applied: [...this.applied, commandId] })
    const part = this.statePath + '.' + randomUUID()
    await mkdir(this.service.stateDir, { recursive: true, mode: 0o700 })
    try {
      await writeFile(part, next, { mode: 0o600, flag: 'wx' })
      await rename(part, this.statePath)
    } finally {
      await rm(part, { force: true })
    }
    this.applied.add(commandId)
  }

  private async accept(command: BridgeCommand): Promise<void> {
    if (command.type === 'worker.result') {
      if (!this.applied.has(command.id)) {
        const bot = this.managed.has(command.botId) ? this.service.bots.get(command.botId) : undefined
        const accepted = await bot?.acceptWorkerResult({ ...command, body: workerFileReport(command.body, command.files) })
        if (!accepted) {
          this.warn('NearBot Worker result has no active ticket; leaving the command to re-lease')
          return
        }
        await this.persist(command.id)
      }
      await this.ack(command)
      return
    }
    if (command.type === 'worker.milestone') {
      if (!this.applied.has(command.id)) {
        const bot = this.managed.has(command.botId) ? this.service.bots.get(command.botId) : undefined
        if (!await bot?.acceptWorkerMilestone(command)) {
          this.warn('NearBot Worker milestone has no active ticket; leaving the command to re-lease')
          return
        }
        await this.persist(command.id)
      }
      await this.ack(command)
      return
    }
    const { botId } = command
    if (command.type === 'session.message' || command.type === 'bot.message' || command.type === 'bot.wake') {
      const bot = this.managed.has(botId) ? this.service.bots.get(botId) : undefined
      const source = bot?.sourceForResident(NEARBOT_KIND)
      if (!(source instanceof NearBotSource)) {
        this.warn('NearBot message has no active managed Bot; leaving the command to re-lease')
        return
      }
      if (command.type === 'bot.message') {
        if (!this.applied.has(command.id)) {
          await source.acceptPeer(command)
          await this.persist(command.id)
        }
        await this.ack(command)
      } else {
        const question = command.type === 'session.message' && command.question !== undefined
          ? { ...command.question, answer: command.body }
          : undefined
        await source.accept(command, (thread) => question === undefined
          ? bot?.recoverWorkerReply(thread) ?? false
          : bot?.answerWorkerQuestion(question.workerSessionId, question.resultId, question.answer, thread) ?? false)
      }
      return
    }
    await this.lifecycle(command)
  }

  private async lifecycle(command: LifecycleCommand): Promise<void> {
    const { id, botId } = command
    let error: string | undefined
    if (!this.applied.has(id)) {
      if (!BOT_ID_PATTERN.test(botId)) {
        error = 'invalid Bot ID'
      } else if (this.service.bots.get(botId) !== undefined && !this.managed.has(botId)) {
        error = 'Bot ID is already configured outside NearBot control'
      } else {
        try {
          if (command.type === 'bot.create' || command.type === 'bot.update') {
            const model = command.type === 'bot.update' && command.clearModel ? undefined : command.model ?? this.managed.get(botId)?.model
            const peerToken = command.peerToken ?? this.managed.get(botId)?.peerToken
            await this.upsert({ id: botId, name: command.name, persona: command.persona, model, ...(peerToken === undefined ? {} : { peerToken }) })
          } else if (this.managed.has(botId)) {
            await this.remove(botId)
          }
        } catch {
          error = 'could not apply Bot lifecycle command'
          this.warn(error)
        }
      }
      if (error === undefined) await this.persist(id)
    }
    await this.ack(command, error)
  }

  private async ack({ id, leaseId }: { id: string; leaseId: string }, error?: string): Promise<void> {
    const result = await this.bridge.post('events', this.abort.signal, 10_000, {
      type: 'command.ack', commandId: id, leaseId, ok: error === undefined,
      ...(error === undefined ? {} : { error }),
    })
    if (result.status !== 204) await this.bridge.fail(result, 'command acknowledgement')
  }
}
