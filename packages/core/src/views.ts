/**
 * Read-only projections Orchestrator hands to the panel, tools and services.
 *
 * @module @super110/core/views
 */

import type { Ticket } from './domain/model.ts'
import type { DropReason, ListenMode } from './ingest/gate.ts'
import type { SourceStatus } from './source/contract.ts'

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
  readonly acceptance?: readonly string[]
  readonly stage: string
  readonly priority: Ticket['priority']
  readonly status: Ticket['status']
  readonly workerSessionId?: string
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
  /** Whether the remote Session or local assignment is running. */
  readonly running: boolean
  /** Milliseconds since the last known Worker activity. */
  readonly quietMs: number
  readonly latestReport?: { readonly kind: string; readonly text: string; readonly at: number }
  /** Recent session events, oldest first, each already trimmed. Empty when unreadable. */
  readonly recent: readonly string[]
}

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
export type IngestOutcome = 'woken' | 'fanned-out' | 'command' | `dropped-${DropReason}`
