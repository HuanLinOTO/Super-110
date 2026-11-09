/**
 * Durable declarations for the two things Super-110 must not lose across a
 * restart: its tickets and the per-group wake policy overrides.
 *
 * Record schemas are zod (that is what `ctx.storageDomain` validates at the
 * durable boundary); plugin Config stays schemastery. Nothing else is stored
 * here on purpose — recall reads `ctx.sessionQuery`, big payloads go to
 * `ctx.spillStore`, compression is `ctx.compaction`, and pending questions
 * belong to `ctx.userQuestions`.
 *
 * @module @super110/core/domain/store
 */

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { groupPolicySchema, ticketSchema, type GroupPolicy, type Ticket } from './model.ts'

/**
 * Tickets live one document per record: they are individually created, updated
 * and disposed, and a single-document layout would rewrite the whole board on
 * every heartbeat.
 */
export const TICKET_DOMAIN = defineDomain({
  name: 'super110_ticket',
  version: 1,
  layout: 'per-record',
  tables: {
    ticket: domainTable<string, Ticket>(ticketSchema),
  },
})

/** Per-group runtime overrides; the config holds the seed values. */
export const GROUP_DOMAIN = defineDomain({
  name: 'super110_group',
  version: 1,
  global: {
    schema: z.record(z.string(), groupPolicySchema),
    initial: {} as Record<string, GroupPolicy>,
  },
  tables: {},
})

/** Which conversations may wake the bot at all. */
export interface Listening {
  readonly allowGroups: string[]
  readonly allowPrivate: string[]
}

/**
 * The stored boundary. `configured` has to be its own field: the medium treats
 * an absent record and null as the same thing, and "nobody set a boundary here"
 * must stay distinguishable from "somebody set it to nothing" — the first keeps
 * the deployment's Config, the second deliberately mutes every conversation.
 */
export const listeningSchema = z.object({
  configured: z.boolean(),
  allowGroups: z.array(z.string()),
  allowPrivate: z.array(z.string()),
})

export type StoredListening = z.infer<typeof listeningSchema>

/**
 * The listening boundary as an operator last set it.
 *
 * Once `configured` is true this value wins over the plugin Config, because a
 * boundary edited in the panel that silently reverted on the next restart is
 * indistinguishable from one that never applied.
 */
export const LISTEN_DOMAIN = defineDomain({
  name: 'super110_listen',
  version: 1,
  global: {
    schema: listeningSchema,
    initial: { configured: false, allowGroups: [], allowPrivate: [] } as StoredListening,
  },
  tables: {},
})

export type TicketDomain = typeof TICKET_DOMAIN
export type GroupDomain = typeof GROUP_DOMAIN
export type ListenDomain = typeof LISTEN_DOMAIN
