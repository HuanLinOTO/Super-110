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
import type { GroupPolicy, Ticket } from '../domain/model.ts'
import { GROUP_DOMAIN, LISTEN_DOMAIN, TICKET_DOMAIN, type Listening } from '../domain/store.ts'

/** The one method this adapter needs from `ctx.storageDomain`. */
interface FacilityLike {
  open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
}

export type PersistenceLog = (level: 'info' | 'warn' | 'error', message: string) => void

export interface BoardPersistenceOptions {
  readonly ctx: Context
  readonly log: PersistenceLog
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class BoardPersistence {
  private tickets: Domain<typeof TICKET_DOMAIN> | undefined
  private groups: Domain<typeof GROUP_DOMAIN> | undefined
  private listen: Domain<typeof LISTEN_DOMAIN> | undefined
  /**
   * Writes are chained rather than awaited by the caller: a heartbeat must not
   * block the turn that produced it, and two writes to one ticket must still
   * land in the order they were made.
   */
  private chain: Promise<void> = Promise.resolve()
  /** One attempt per process: a real facility rejects a second open of the same name. */
  private attempted = false

  constructor(private readonly options: BoardPersistenceOptions) {}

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
    try {
      this.tickets = await facility.open(TICKET_DOMAIN)
      this.groups = await facility.open(GROUP_DOMAIN)
      this.listen = await facility.open(LISTEN_DOMAIN)
      this.options.log('info', `ticket board persisted (${this.tickets.table('ticket').size} restored)`)
    } catch (error: unknown) {
      this.tickets = undefined
      this.groups = undefined
      this.listen = undefined
      this.options.log('warn', 'ticket persistence unavailable: ' + describe(error))
    }
  }

  /** Queue one ticket write. Cheap to call from a mutation hook. */
  saveTicket(ticket: Ticket): void {
    const domain = this.tickets
    if (domain === undefined) return
    this.chain = this.chain.then(async () => {
      try {
        await domain.table('ticket').put(ticket.id, ticket)
      } catch (error: unknown) {
        // A failed write must not stop the next one: the board in memory is
        // still the truth the bot is acting on.
        this.options.log('error', `ticket "${ticket.id}" write failed: ` + describe(error))
      }
    })
  }

  /** Every stored ticket, as of now. */
  loadTickets(): Ticket[] {
    const domain = this.tickets
    if (domain === undefined) return []
    const out: Ticket[] = []
    for (const [, ticket] of domain.table('ticket').entries()) out.push(ticket)
    return out
  }

  /** Stored per-group policy overrides. */
  readGroupPolicy(): Record<string, GroupPolicy> {
    const domain = this.groups
    if (domain === undefined) return {}
    try {
      return { ...domain.global.get() }
    } catch {
      return {}
    }
  }

  /** Replace the stored per-group overrides. Rejects when nothing is durable. */
  async writeGroupPolicy(policy: Record<string, GroupPolicy>): Promise<void> {
    const domain = this.groups
    if (domain === undefined) throw new Error('super110: group policy storage is unavailable')
    await domain.global.set(policy)
  }

  /** The stored listening boundary, or undefined when the config is still the answer. */
  readListening(): Listening | undefined {
    const domain = this.listen
    if (domain === undefined) return undefined
    try {
      const stored = domain.global.get()
      if (stored?.configured !== true) return undefined
      return { allowGroups: [...stored.allowGroups], allowPrivate: [...stored.allowPrivate] }
    } catch {
      return undefined
    }
  }

  /** Replace the stored listening boundary. Rejects when nothing is durable. */
  async writeListening(listening: Listening): Promise<void> {
    const domain = this.listen
    if (domain === undefined) throw new Error('super110: listening storage is unavailable')
    await domain.global.set({
      configured: true,
      allowGroups: [...listening.allowGroups],
      allowPrivate: [...listening.allowPrivate],
    })
  }

  /** Wait for every queued write to land. */
  async flush(): Promise<void> {
    await this.chain
  }

  /** Drain and release both domains. */
  async close(): Promise<void> {
    await this.chain.catch(() => undefined)
    await this.tickets?.close().catch(() => undefined)
    await this.groups?.close().catch(() => undefined)
    await this.listen?.close().catch(() => undefined)
    this.tickets = undefined
    this.groups = undefined
    this.listen = undefined
  }
}
