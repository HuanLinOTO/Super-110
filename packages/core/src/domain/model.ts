/**
 * The four concepts Super-110 owns.
 *
 * Everything else this system needs already exists in DeepSeek Harness and is
 * referenced rather than re-modelled: a pending human question is a
 * `ctx.userQuestions` call, a worker is a subagent activation, a background
 * stretch of work is a `ctx.jobs` job, and long-term recall is
 * `ctx.sessionQuery`. What DSH has no concept of is the conversation the bot
 * lives in, so only these four are defined here.
 *
 * @module @super110/core/domain/model
 */

import { z } from 'zod'

export { parseListSpec, specNamesThread, type ListSpec } from './list-spec.ts'

/**
 * Where a message came from, and where a reply has to go back to.
 *
 * It carries the source kind and instance, not just the channel: a thread is
 * only addressable through the source that owns it, so routing a reply back
 * must not need a second lookup that could disagree with this one.
 */
export const threadRefSchema = z.object({
  botId: z.string().min(1).optional(),
  /** Source kind that owns this thread (`onebot`). */
  source: z.string().min(1),
  /** Which configured instance of that kind owns it. */
  instance: z.string().min(1),
  /** Source-defined write side: `group` | `private` | `issue` | `chat`. */
  channel: z.string().min(1),
  /** Group id, user id, issue number — whatever the channel addresses. */
  channelId: z.string().min(1),
  /** Human label (a group name). Workers get this so a report can name the place. */
  channelName: z.string().optional(),
  /** Platform message to answer when the source requires correlated replies. Not part of the thread identity. */
  replyToMessageId: z.string().min(1).optional(),
})

export type ThreadRef = z.infer<typeof threadRefSchema>

/**
 * Stable identity of one thread, used as the ticket's subscription key.
 *
 * The source is part of the key: the same numeric id means different things in
 * a group and in a private chat, and two platforms can hand out the same id.
 */
export function threadKey(thread: ThreadRef): string {
  return `${thread.source}/${thread.instance}/${thread.channel}:${thread.channelId}`
}

/**
 * One thread's full address, as a person or a model writes it down.
 *
 * `source:instance:channel:channelId` — every part that can collide. A channel
 * id is only unique *within* a platform: Telegram's private chat ids are user
 * ids, and a user id is a number a QQ number can also be. `group:123` is a
 * different conversation on every platform that has groups.
 *
 * Colons rather than {@link threadKey}'s slashes, because a GitHub channel id
 * carries slashes of its own (`owner/repo#12`) and a reader splitting on the
 * first one would take `owner` for a platform name.
 *
 * @param thread - the conversation.
 * @returns the address to show a person, hand a model, or log.
 */
export function threadLabel(thread: ThreadRef): string {
  return thread.source + ':' + thread.instance + ':' + thread.channel + ':' + thread.channelId
}

export function replyAddress(thread: ThreadRef): string {
  const address = threadLabel(thread)
  return thread.replyToMessageId === undefined ? address : address + '#reply=' + encodeURIComponent(thread.replyToMessageId)
}

/**
 * Whether this conversation is read in a chat window.
 *
 * The one place the judgement is made, because two things depend on it and they
 * must not disagree: the prompt block that shapes how long an answer is, and
 * the outbound path that decides whether that answer leaves as one message or
 * several. A bot told to write short and delivering one wall of text is worse
 * than either rule on its own.
 *
 * `github` is the only channel that is not a chat — an issue comment is read
 * once, sitting down, and a reasoning chain does not fit in forty characters.
 * A platform this project has never heard of is a chat, because most are, and
 * guessing wrong in that direction costs a short answer rather than a wall.
 *
 * @param source - the source kind that owns the thread.
 * @returns true when the window is a chat.
 */
export function isChatChannel(source: string | undefined): boolean {
  return source !== 'github'
}

/** One piece of non-text content carried by an inbound message. */
export const attachmentRefSchema = z.object({
  kind: z.enum(['image', 'file', 'audio', 'video']),
  /** Local path once the source has landed the bytes. */
  path: z.string().optional(),
  /** Remote address when nothing was landed. */
  url: z.string().optional(),
  name: z.string().optional(),
  mediaType: z.string().optional(),
  bytes: z.number().int().nonnegative().optional(),
})

export type AttachmentRef = z.infer<typeof attachmentRefSchema>

/**
 * One normalized inbound event — the single shape every source produces.
 *
 * `id` is the idempotency key: the same trigger delivered twice must produce
 * one ticket, not two.
 */
export const triggerSchema = z.object({
  id: z.string().min(1),
  receivedAt: z.number().int().nonnegative(),
  thread: threadRefSchema,
  sender: z.object({
    id: z.string().min(1),
    /** Display name. Anyone can change it, so it is never an identity. */
    name: z.string(),
    roles: z.array(z.string()).optional(),
  }),
  /** Message text with elements already flattened to placeholders. */
  text: z.string(),
  attachments: z.array(attachmentRefSchema),
  /** The message addressed the bot (an @ or a reply to it). */
  addressed: z.boolean(),
  /**
   * Platform id of the message this one quotes.
   *
   * The quoted words are not here: a quote is a pointer, and only the source
   * can resolve it. Without it the model reads "这个" with nothing attached
   * and has to guess what it refers to — which is exactly what it did.
   */
  replyTo: z.string().min(1).optional(),
  /**
   * `bot` is self-traffic; `peer` is an authenticated message from a different Bot; `wake` is a scheduled wake raised by the source itself.
   */
  origin: z.enum(['person', 'bot', 'peer', 'wake']),
})

export type Trigger = z.infer<typeof triggerSchema>

export const reportKindSchema = z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped'])

export type ReportKind = z.infer<typeof reportKindSchema>

/**
 * One account of progress from a worker. `questioned` is set only when the
 * worker actually asked through `ctx.userQuestions` — waiting for a person is
 * never inferred from prose.
 */
export const reportSchema = z.object({
  kind: reportKindSchema,
  text: z.string(),
  at: z.number().int().nonnegative(),
  questioned: z.boolean().optional(),
  /** What a worker's own report marked: an opened PR, a blocker, a decision it waits on. */
  milestone: z.enum(['progress', 'pr_opened', 'blocked', 'decision']).optional(),
})

export type Report = z.infer<typeof reportSchema>

export const assignmentStatusSchema = z.enum(['queued', 'running', 'suspended', 'ended'])

export type AssignmentStatus = z.infer<typeof assignmentStatusSchema>

export const workerArtifactSchema = z.object({ name: z.string().min(1), body: z.string() })
export type WorkerArtifact = z.infer<typeof workerArtifactSchema>
export const workerFileSchema = z.object({ id: z.string().min(1), name: z.string().min(1) })
export type WorkerFile = z.infer<typeof workerFileSchema>

/**
 * The IM-side extension over one DSH subagent activation. A worker's authority
 * is a ticket's `goal`; this records only how far along that ticket is.
 */
export const ticketSchema = z.object({
  botId: z.string().min(1).optional(),
  id: z.string().min(1),
  /** Compare-and-set value; every mutation increments it. */
  revision: z.number().int().nonnegative(),
  /** The terminal state the work should reach — not a list of steps. */
  goal: z.string().min(1),
  status: z.enum(['open', 'ended']),
  priority: z.enum(['urgent', 'normal', 'low']),
  /** What the system is willing to spend. Reaching either limit demotes the ticket. */
  budget: z.object({
    maxTurns: z.number().int().positive(),
    wallMs: z.number().int().positive(),
  }),
  /** Absolute epoch-ms deadline, when the requester set one. */
  deadline: z.number().int().nonnegative().optional(),
  /** When this run of the budget started. A resumed ticket gets a fresh clock. */
  budgetSince: z.number().int().nonnegative().optional(),
  /**
   * Threads this ticket follows. A trigger on one of them fans out straight to
   * the worker instead of waking Super again.
   */
  threads: z.array(
    z.object({
      key: z.string().min(1),
      thread: threadRefSchema,
      /** Context-only subscriptions deliver messages but hand over no ownership. */
      contextOnly: z.boolean().optional(),
      /** A clarification consumed this command's reply; the worker needs a follow-up. */
      awaitingFollowup: z.union([reportSchema, z.literal(true).transform(() => undefined)]).optional(),
      /** Monotonic question delivery identity within a thread without message-specific replies. */
      clarificationSequence: z.number().int().positive().optional(),
    }),
  ),
  originTriggerId: z.string().min(1),
  originCommandId: z.string().optional(),
  originalRequest: z.string().optional(),
  announcement: z.string().optional(),
  title: z.string().optional(),
  /** Checks the delivered result must pass, as the dispatcher wrote them. */
  acceptance: z.array(z.string().min(1)).optional(),
  /** The deliverable is an interface a person operates; verification needs a real interaction. */
  interactive: z.literal(true).optional(),
  firstClarificationOffset: z.number().int().nonnegative().optional(),
  /** Worker session, retained so a restart can resume instead of restart. */
  workerSessionId: z.string().optional(),
  remoteWorkerAttempt: z.number().int().nonnegative().optional(),
  remoteWorkerCreateSkipped: z.literal(true).optional(),
  workerResultId: z.string().optional(),
  workerQuestionResultId: z.string().optional(),
  workerQuestionAnswerCommandId: z.string().optional(),
  workerArtifacts: z.array(workerArtifactSchema).optional(),
  workerFiles: z.array(workerFileSchema).optional(),
  clarificationDelivery: z.object({ thread: threadRefSchema, planOffset: z.number().int().nonnegative() }).optional(),
  assignment: z
    .object({
      status: assignmentStatusSchema,
      startedAt: z.number().int().nonnegative().optional(),
      endedAt: z.number().int().nonnegative().optional(),
      /** Whether this assignment holds a worker slot. */
      slot: z.boolean(),
    })
    .optional(),
  reports: z.array(reportSchema),
  /** Worker task text, including clarifications received since dispatch. */
  plan: z.string().optional(),
  /** Liveness for the watchdog. */
  heartbeatAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  ended: z
    .object({
      at: z.number().int().nonnegative(),
      by: z.enum(['person', 'worker', 'super', 'watchdog']),
      reason: z.string(),
    })
    .optional(),
})

export type Ticket = z.infer<typeof ticketSchema>

/** A ticket before the store has assigned its revision and timestamps. */
export type NewTicket = Omit<Ticket, 'revision' | 'createdAt' | 'updatedAt' | 'heartbeatAt' | 'reports'> &
  Partial<Pick<Ticket, 'reports' | 'heartbeatAt'>>

/** The source kind and instance a thread belongs to. */
export function threadOwner(thread: ThreadRef): string {
  return `${thread.source}/${thread.instance}`
}

/** What a group may override at runtime; the config supplies the seed values. */
export const groupPolicySchema = z.object({
  /** Only group owners/admins (and the bot's owners) may wake it here. */
  adminOnly: z.boolean(),
})

export type GroupPolicy = z.infer<typeof groupPolicySchema>
