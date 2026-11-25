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

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { threadKey, threadRefSchema, ticketSchema, type ThreadRef, type Ticket } from './model.ts'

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

/**
 * Conversations this process has actually heard from.
 *
 * Kept because a thread is the only address a reply can be sent to, and the
 * address lives in memory until it is written down. Without this, restarting the
 * process makes the bot forget every room it has ever spoken in: a person asks it
 * to send something to another platform and it answers "I cannot see that
 * conversation" — which is true, and entirely its own fault.
 *
 * The listening lists in config remain the deployment's statement of where the
 * bot belongs. This is the other half: where people have already found it.
 */
export const SEEN_DOMAIN = defineDomain({
  name: 'super110_seen_thread',
  version: 1,
  layout: 'per-record',
  tables: {
    thread: domainTable<string, SeenThread>(z.object({
      botId: z.string().min(1).optional(),
      key: z.string().min(1),
      thread: threadRefSchema,
      /** Epoch milliseconds of the most recent message heard there. */
      at: z.number().int().nonnegative(),
    })),
  },
})

export type SeenThreadDomain = typeof SEEN_DOMAIN

/**
 * The per-record storage key of one conversation.
 *
 * A per-record layout writes each key as a file segment, and a thread key
 * carries a slash and a colon — neither is allowed in a file name. That is a
 * property of how the record is filed, not of what it means, so the readable key
 * stays inside the record and only the file name is escaped.
 *
 * The escape covers every character outside `[a-zA-Z0-9-]`, underscore
 * included, which keeps the mapping one-to-one: an underscore in the output is
 * always the start of an escape.
 *
 * @param thread - the conversation.
 * @returns a key safe as a path segment on every platform.
 */
export function seenRecordKey(thread: ThreadRef): string {
  return threadKey(thread).replace(
    /[^a-zA-Z0-9-]/g,
    (ch) => '_' + ch.charCodeAt(0).toString(16).padStart(2, '0'),
  )
}

/** One remembered conversation, as it is written down. */
export interface SeenThread {
  readonly botId?: string | undefined
  readonly key: string
  readonly thread: ThreadRef
  readonly at: number
}
