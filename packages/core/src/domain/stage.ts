/**
 * Ticket stage derivation — a pure function over stored facts.
 *
 * Stage is derived, never stored: storing it would mean two sources of truth
 * for the same question, and a restart could resurrect a stale one. The table
 * is read top to bottom and the first matching row wins, so an outstanding
 * question always outranks whatever the last report said.
 *
 * @module @super110/core/domain/stage
 */

import type { AssignmentStatus, Report, Ticket } from './model.ts'

export type Stage =
  | 'person/answer'
  | 'person/review'
  | 'person/blocked'
  | 'person/failed'
  | 'working/queued'
  | 'idle'
  | 'working'

/** The stored facts a stage is derived from. */
export interface StageFacts {
  /** Open tickets only — an ended ticket has no stage. */
  status: 'open' | 'ended'
  assignment: { status: AssignmentStatus } | undefined
  /** The most recent report, when any. */
  latestReport: Report | undefined
  /** How many `ctx.userQuestions` calls on this ticket are still unanswered. */
  pendingQuestions: number
  /**
   * A person wrote to one of the ticket's threads after the latest blocking
   * report, which releases `blocked`/`failed` back into work.
   */
  personSpokeAfterLatestReport: boolean
}

/**
 * Derive the ticket stage.
 *
 * @param facts - stored facts plus the two live inputs DSH owns (pending
 *   questions and whether a person has since spoken).
 * @returns the stage, or `undefined` for an ended ticket.
 */
export function deriveStage(facts: StageFacts): Stage | undefined {
  if (facts.status === 'ended') return undefined

  // 1. Someone owes an answer. Nothing else can be true at the same time,
  //    because the worker cannot make progress past an unanswered question.
  if (facts.pendingQuestions > 0) return 'person/answer'

  const kind = facts.latestReport?.kind

  // 2. There is a result and it needs a person to look at it.
  if (kind === 'ready') return 'person/review'

  // 3. The worker stopped and said why. A later message from a person releases it.
  if (kind === 'blocked' && !facts.personSpokeAfterLatestReport) return 'person/blocked'
  if (kind === 'failed' && !facts.personSpokeAfterLatestReport) return 'person/failed'

  // 4. No executor, or one waiting for a slot.
  if (facts.assignment === undefined || facts.assignment.status === 'queued') return 'working/queued'

  // 5. Turn over, nothing outstanding: the ticket naps until a trigger wakes it.
  if (kind === 'progress' || kind === 'dropped') return 'idle'
  if (facts.assignment.status === 'ended') return 'idle'

  // 6. Everything else is busy.
  return 'working'
}

/** Whether a stage means the ticket cannot advance without a person. */
export function needsPerson(stage: Stage | undefined): boolean {
  return stage === 'person/answer' || stage === 'person/review' || stage === 'person/blocked' || stage === 'person/failed'
}

/** True once the ticket has reached its terminal state. */
export function isEnded(ticket: Pick<Ticket, 'status'>): boolean {
  return ticket.status === 'ended'
}
