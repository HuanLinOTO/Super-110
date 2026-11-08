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
import type { AssignmentStatus, Report, Ticket } from './model.ts';
export type Stage = 'person/answer' | 'person/review' | 'person/blocked' | 'person/failed' | 'working/queued' | 'idle' | 'working';
/** The stored facts a stage is derived from. */
export interface StageFacts {
    /** Open tickets only — an ended ticket has no stage. */
    status: 'open' | 'ended';
    assignment: {
        status: AssignmentStatus;
    } | undefined;
    /** The most recent report, when any. */
    latestReport: Report | undefined;
    /** How many `ctx.userQuestions` calls on this ticket are still unanswered. */
    pendingQuestions: number;
    /**
     * A person wrote to one of the ticket's threads after the latest blocking
     * report, which releases `blocked`/`failed` back into work.
     */
    personSpokeAfterLatestReport: boolean;
}
/**
 * Derive the ticket stage.
 *
 * @param facts - stored facts plus the two live inputs DSH owns (pending
 *   questions and whether a person has since spoken).
 * @returns the stage, or `undefined` for an ended ticket.
 */
export declare function deriveStage(facts: StageFacts): Stage | undefined;
/** Whether a stage means the ticket cannot advance without a person. */
export declare function needsPerson(stage: Stage | undefined): boolean;
/** True once the ticket has reached its terminal state. */
export declare function isEnded(ticket: Pick<Ticket, 'status'>): boolean;
//# sourceMappingURL=stage.d.ts.map