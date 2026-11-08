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

export type TicketDomain = typeof TICKET_DOMAIN
export type GroupDomain = typeof GROUP_DOMAIN
