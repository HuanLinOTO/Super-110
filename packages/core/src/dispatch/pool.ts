/**
 * Worker slots: how many tickets may run at once, and which one goes next.
 *
 * Three rules carry the whole design:
 *
 * 1. **One slot is reserved for a person.** A new request can never starve the
 *    person already in a conversation: their wake uses a slot nobody else may
 *    take. Without this, a busy bot stops answering exactly when it is most
 *    needed.
 * 2. **Priority, then arrival order.** `urgent` jumps the queue and may preempt a
 *    `low` holder; everything else is FIFO, the only ordering a person can
 *    predict.
 * 3. **Suspension releases the slot, not the work.** A suspended ticket keeps its
 *    worker session, so what resumes is the same work rather than a restart.
 *
 * @module @super110/core/dispatch/pool
 */

import type { Ticket } from '../domain/model.ts'

/** Lower rank runs first. */
const RANK: Record<Ticket['priority'], number> = { urgent: 0, normal: 1, low: 2 }

export interface SlotRequest {
  readonly id: string
  readonly priority: Ticket['priority']
  /** Whether this wake came from a person, who may use the reserved slot. */
  readonly fromPerson: boolean
  /** True waits even if preemption is possible; false never enters the queue. */
  readonly queue?: boolean
}

export type SlotGrant =
  | { readonly ok: true; readonly slot: 'normal' | 'reserved' }
  | { readonly ok: false; readonly reason: 'no-slot'; readonly preemptable?: string }

interface Holder {
  readonly priority: Ticket['priority']
}

interface Waiting extends SlotRequest {
  readonly sequence: number
}

export class WorkerPool {
  private readonly holders = new Map<string, Holder>()
  private readonly queue: Waiting[] = []
  private sequence = 0

  constructor(
    private readonly maxWorkers: number,
    private readonly reserveForPerson = true,
  ) {
    if (maxWorkers < 1) throw new Error('super110: maxWorkers must be at least 1')
  }

  /** Tickets holding a slot, sorted for a stable panel. */
  get active(): string[] {
    return [...this.holders.keys()].sort()
  }

  /** Tickets waiting, in the order they will be served. */
  get waiting(): string[] {
    return [...this.queue].sort(byPriorityThenArrival).map((t) => t.id)
  }

  /** Whether this ticket holds a slot right now. */
  holds(id: string): boolean {
    return this.holders.has(id)
  }

  /**
   * Ask for a slot.
   *
   * @param request - the ticket and whether a person asked for it.
   * @returns the granted slot, or a refusal naming a preemptable low holder.
   */
  acquire(request: SlotRequest): SlotGrant {
    if (this.holders.has(request.id)) return { ok: true, slot: 'normal' }

    const capacity = this.maxWorkers
    if (this.holders.size < capacity) {
      this.holders.set(request.id, { priority: request.priority })
      return { ok: true, slot: 'normal' }
    }
    if (this.reserveForPerson && request.fromPerson && this.holders.size < capacity + 1) {
      this.holders.set(request.id, { priority: request.priority })
      return { ok: true, slot: 'reserved' }
    }
    if (request.priority === 'urgent' && request.queue !== true) {
      const victim = this.lowestHolder()
      if (victim !== undefined) return { ok: false, reason: 'no-slot', preemptable: victim }
    }

    if (request.queue !== false) this.queue.push({ ...request, sequence: this.sequence++ })
    return { ok: false, reason: 'no-slot' }
  }

  /**
   * Release a slot and hand it to the head of the queue.
   *
   * @param id - the ticket giving its slot up.
   * @returns the ticket that took the freed slot, if any.
   */
  release(id: string): Waiting | undefined {
    if (!this.holders.delete(id) || this.holders.size >= this.maxWorkers) return undefined
    return this.admitNext()
  }

  /** Remove a ticket from the queue; it never receives a slot. */
  forget(id: string): void {
    const index = this.queue.findIndex((entry) => entry.id === id)
    if (index >= 0) this.queue.splice(index, 1)
  }

  private admitNext(): Waiting | undefined {
    if (this.queue.length === 0) return undefined
    this.queue.sort(byPriorityThenArrival)
    const next = this.queue.shift()
    if (next === undefined) return undefined
    this.holders.set(next.id, { priority: next.priority })
    return next
  }

  private lowestHolder(): string | undefined {
    for (const [id, holder] of this.holders) {
      if (holder.priority === 'low') return id
    }
    return undefined
  }
}

function byPriorityThenArrival(a: Waiting, b: Waiting): number {
  const byPriority = RANK[a.priority] - RANK[b.priority]
  return byPriority !== 0 ? byPriority : a.sequence - b.sequence
}
