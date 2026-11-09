/**
 * The one thing Super-110 must not lose across a restart: its tickets.
 *
 * The wake policy is not here. It is ordinary plugin config, which the profile's
 * `cordis.patch.yml` already stores and the Settings page already edits — a
 * second copy in a storage domain is a second answer to "who may wake the bot",
 * and the two drift the first time only one of them is written.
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
import { ticketSchema, type Ticket } from './model.ts'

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

export type TicketDomain = typeof TICKET_DOMAIN
