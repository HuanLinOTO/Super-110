/**
 * The ticket board's durable side.
 *
 * A worker is a subagent activation and dies with the process that spawned it;
 * a ticket is a person's request and must not. This adapter keeps them from
 * being confused with each other: what survives is the request, its reports and
 * the exact task text a worker was given, so restarting the process can run the
 * same work again rather than reconstructing it from prose.
 *
 * The storage facility is optional. A trial run without `storage-domain` still
 * works — it only forgets, and says so once at startup instead of failing.
 *
 * @module @super110/core/persistence/board-store
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Domain, DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import type { ThreadRef, Ticket } from '../domain/model.ts'
import { threadKey } from '../domain/model.ts'
import { SEEN_DOMAIN, TICKET_DOMAIN, seenRecordKey, type SeenThread } from '../domain/store.ts'

/** The one method this adapter needs from `ctx.storageDomain`. */
interface FacilityLike {
  open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
}

export type PersistenceLog = (level: 'info' | 'warn' | 'error', message: string) => void

export interface BoardPersistenceOptions {
  readonly ctx: Context
  readonly botId?: string | undefined
  readonly legacy?: boolean | undefined
  readonly log: PersistenceLog
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class BoardPersistence {
  private tickets: Domain<typeof TICKET_DOMAIN> | undefined
  /** Conversations heard from, so a restart does not make the bot forget them. */
  private seen: Domain<typeof SEEN_DOMAIN> | undefined
  /**
   * Writes are chained rather than awaited by the caller: a heartbeat must not
   * block the turn that produced it, and two writes to one ticket must still
   * land in the order they were made.
   */
  private chain: Promise<void> = Promise.resolve()
  /** One attempt per process: a real facility rejects a second open of the same name. */
  private attempted = false

  constructor(private readonly options: BoardPersistenceOptions) {}

  private domainName(name: string): string {
    const { botId, legacy } = this.options
    return botId === undefined || legacy ? name : name + '_' + Buffer.from(botId).toString('hex')
  }

  private owns(botId: string | undefined): boolean {
    return botId === this.options.botId || (botId === undefined && this.options.legacy === true)
  }

  /** Whether tickets will survive a restart. */
  get durable(): boolean {
    return this.tickets !== undefined
  }

  /**
   * Open both domains, or fall back to memory.
   *
   * Read through `ctx.get` rather than declaring `storageDomain` in `inject`:
   * a deployment without durable storage is still a working bot, and refusing
   * to activate would trade the whole feature for a nicety.
   */
  async open(): Promise<void> {
    if (this.attempted) return
    this.attempted = true
    const getter = (this.options.ctx as unknown as { get?: (name: string) => unknown }).get
    const facility = typeof getter === 'function' ? (getter.call(this.options.ctx, 'storageDomain') as FacilityLike | undefined) : undefined
    if (facility === undefined || typeof facility.open !== 'function') {
      this.options.log('warn', 'no storage domain: tickets are in-memory and will not survive a restart')
      return
    }
    // Two domains, two try blocks: a facility that only knows the ticket domain
    // (an older deployment, a test double) must still persist tickets. Folding
    // them into one attempt would trade the board for the newer feature.
    try {
      this.tickets = await facility.open({ ...TICKET_DOMAIN, name: this.domainName(TICKET_DOMAIN.name) })
      this.options.log('info', `ticket board persisted (${this.tickets.table('ticket').size} restored)`)
    } catch (error: unknown) {
      this.tickets = undefined
      this.options.log('warn', 'ticket persistence unavailable: ' + describe(error))
    }
    try {
      this.seen = await facility.open({ ...SEEN_DOMAIN, name: this.domainName(SEEN_DOMAIN.name) })
      this.options.log('info', `conversations remembered (${this.seen.table('thread').size} restored)`)
    } catch (error: unknown) {
      this.seen = undefined
      this.options.log('warn', 'conversation memory unavailable: ' + describe(error))
    }
  }

  /** Queue one ticket write. Cheap to call from a mutation hook. */
  saveTicket(ticket: Ticket): void {
    const domain = this.tickets
    if (domain === undefined) return
    this.chain = this.chain.then(async () => {
      try {
        await domain.table('ticket').put(ticket.id, { ...ticket, botId: this.options.botId })
      } catch (error: unknown) {
        // A failed write must not stop the next one: the board in memory is
        // still the truth the bot is acting on.
        this.options.log('error', `ticket "${ticket.id}" write failed: ` + describe(error))
      }
    })
  }

  /**
   * Drop stored tickets.
   *
   * Queued on the same chain as the writes, so a save already in flight cannot
   * land after the delete and resurrect a ticket the person just threw away.
   *
   * @param ids - tickets to remove; missing ones are ignored.
   * @returns resolution once the removal is durable.
   */
  forget(ids: readonly string[]): Promise<void> {
    const domain = this.tickets
    if (domain === undefined || ids.length === 0) return Promise.resolve()
    this.chain = this.chain.then(async () => {
      try {
        await domain.table('ticket').deleteMany(ids)
      } catch (error: unknown) {
        this.options.log('error', 'ticket purge failed: ' + describe(error))
      }
    })
    return this.chain
  }

  /** Every stored ticket, as of now. */
  loadTickets(): Ticket[] {
    const domain = this.tickets
    if (domain === undefined) return []
    const out: Ticket[] = []
    for (const [, ticket] of domain.table('ticket').entries()) {
      if (this.owns(ticket.botId)) out.push(ticket)
    }
    return out
  }

  /**
   * Write down one conversation this process heard from.
   *
   * Queued on the same chain as the tickets: it is one storage facility, and two
   * chains would interleave a remember with a purge for no benefit.
   *
   * @param thread - the conversation.
   * @param at - when it was heard from, epoch milliseconds.
   */
  rememberThread(thread: ThreadRef, at: number): void {
    const domain = this.seen
    if (domain === undefined) return
    const record: SeenThread = { botId: this.options.botId, key: threadKey(thread), thread, at }
    const recordKey = seenRecordKey(thread)
    this.chain = this.chain.then(async () => {
      try {
        await domain.table('thread').put(recordKey, record)
      } catch (error: unknown) {
        // Losing a remembered address costs a "I cannot see that conversation"
        // later; it must not take the message being answered right now with it.
        this.options.log('error', 'conversation "' + record.key + '" write failed: ' + describe(error))
      }
    })
  }

  /** Every conversation heard from in a previous life, oldest first. */
  loadThreads(): SeenThread[] {
    const domain = this.seen
    if (domain === undefined) return []
    const out: SeenThread[] = []
    for (const [, record] of domain.table('thread').entries()) {
      if (this.owns(record.botId)) out.push(record)
    }
    return out.sort((left, right) => left.at - right.at)
  }

  /** Wait for every queued write to land. */
  async flush(): Promise<void> {
    await this.chain
  }

  /** Drain and release the domain. */
  async close(): Promise<void> {
    await this.chain.catch(() => undefined)
    await this.tickets?.close().catch(() => undefined)
    await this.seen?.close().catch(() => undefined)
    this.tickets = undefined
    this.seen = undefined
  }
}
