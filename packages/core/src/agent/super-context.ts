/**
 * The turn state of one Super.
 *
 * A Bot *is* its Super, so every fact that answers "what is this Super doing
 * right now" — which conversation woke this turn, what it still owes an answer,
 * how many replies it has sent — belongs to one Super and to no other. Held as
 * singular fields on the orchestrator, those facts were process-wide: with two
 * Bots, one Bot's owed reply made the other's untargeted reply ambiguous, and
 * one Bot's delivery silenced the other's reminder.
 *
 * The deployment's own resident Super has exactly one of these, and traffic
 * that names no Bot resolves to it, which is why today's single-Bot behaviour
 * is unchanged. A product Bot gets its own when work first names it.
 *
 * @module @super110/core/agent/super-context
 */

import type { ThreadRef } from '../domain/model.ts'
import type { SuperSession } from './super-session.ts'

export class SuperContext {
  /**
   * Threads this Super has been spoken to in, keyed by thread key.
   *
   * One conversation is the only address a reply can go to, so losing every one
   * of them on restart is how the bot ends up telling a person "I cannot see
   * that conversation" about a room it was talking in five minutes ago.
   */
  readonly threads = new Map<string, ThreadRef>()
  /**
   * Conversations this Super owes an answer, keyed by thread.
   *
   * Super carries every group's conversation at once, so "reply to the newest
   * message" is not a routing rule — with two groups waiting it is a coin flip.
   * A thread stays here until a conclusion goes out for it.
   */
  readonly awaitingReply = new Map<string, ThreadRef>()
  /**
   * Tickets whose worker's session stopped moving.
   *
   * Kept off the ticket on purpose: writing it there would mean a board mutation
   * from a loop that only observes, and it would move the heartbeat this check
   * exists to distrust.
   */
  readonly stalls = new Map<string, string>()
  /**
   * The conversation this turn was woken *for*, as opposed to the one that
   * happens to be waiting.
   *
   * These are two different questions and only one of them can be answered by
   * looking at the queue: with one group waiting and a worker reporting back
   * from another, "the only conversation waiting" is the wrong room. Every wake
   * names its own source — a person's message names its thread, a finished
   * ticket names the threads it was filed for, a panel poke names none — so the
   * default target is a fact carried by the wake rather than a guess about the
   * queue. Cleared when its conclusion goes out, and undefined when the wake
   * covers several conversations: then nothing may be assumed.
   *
   * The queue was the wrong oracle twice over. On 2026-11-16 "the last thread
   * seen" answered a panel poke into two real groups, one of them a stranger's;
   * the harder case was quieter — one group waiting while a worker reported
   * back from another, where "the only conversation waiting" is a room that
   * asked nothing and the group that did is left reading silence.
   */
  turnThread: ThreadRef | undefined
  /** The conversation this Super last heard from, at either length of address. */
  lastThread: ThreadRef | undefined
  /**
   * How many replies this Super has sent through the tool, ever.
   *
   * A counter rather than a flag, so a turn can remember where it started and
   * ask "did anything go out since". Read only by the unanswered-turn reminder,
   * whose whole question is "did this turn use the one exit at all" — which is
   * why one Super's reply must not count as another's, or the Super that said
   * nothing is never told.
   */
  repliesSent = 0
  /** Attachments of the message being answered, so "session" can mean the picture they just sent. */
  lastAttachments: string[] = []
  /** When this Super's current turn was last woken. */
  lastWakeAt: number | undefined
  /**
   * Global tools this Super is denied, which is exactly what its workers have
   * and it does not.
   *
   * Kept because the router has to be told: one that reasons from its own
   * toolset concludes the deployment cannot do what it delegates perfectly well.
   * Recorded per Super because it is derived from that Super's own scope.
   */
  forbiddenTools: readonly string[] = []

  /**
   * @param botId - the product Bot this state belongs to; undefined is the
   *   deployment's own resident Super, which is what every caller meant before
   *   a Guest could host more than one Bot.
   * @param session - that Super's resident session.
   */
  constructor(
    readonly botId: string | undefined,
    readonly session: SuperSession,
  ) {}
}
