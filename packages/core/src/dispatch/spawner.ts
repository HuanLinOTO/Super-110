/**
 * How a ticket reaches a worker.
 *
 * The interface exists so the dispatch logic never touches `ctx.subagents`
 * directly: everything about *when* to start a worker, *whether* it has a slot,
 * and *what* its report means is testable without booting an agent runtime.
 *
 * The one rule callers must respect: the signal handed to {@link WorkerSpawner.spawn}
 * is owned by whoever created the ticket, **never** the tool call's own
 * `exec.signal`. A subagent activation treats its signal as the canonical
 * cancellation channel, so passing the turn's signal would cancel the worker the
 * moment a person says anything — precisely the behaviour this project exists to
 * avoid.
 *
 * @module @super110/core/dispatch/spawner
 */

import type { Ticket } from '../domain/model.ts'

/** What a worker is asked to do. */
export interface WorkerJob {
  readonly ticketId: string
  /** The terminal state the work should reach. */
  readonly goal: string
  /** Self-contained task text: goal, conversation context, expected report. */
  readonly task: string
  /** Cancellation owned by the ticket, not by the turn that created it. */
  readonly signal: AbortSignal
}

/** The terminal outcome a worker reported. */
export interface WorkerResult {
  /** Mirrors `SubagentStopReason`; `completed` is the only success. */
  readonly stopReason: string
  /** Last assistant output, flattened. */
  readonly output: string
  /** Structured report when the worker satisfied its output schema. */
  readonly structured?: unknown
  /** Provider-authored failure detail, when not completed. */
  readonly diagnostic?: string
}

export interface WorkerHandle {
  readonly sessionId: string
  readonly result: Promise<WorkerResult>
  /** Stop the worker and release it. Idempotent. */
  dispose(): Promise<void>
}

export interface WorkerSpawner {
  spawn(job: WorkerJob): Promise<WorkerHandle>
  /** Deliver a follow-up message to a running or idle worker. */
  send(sessionId: string, content: string, signal: AbortSignal): Promise<void>
  /** Interrupt one worker turn without discarding its pending inbox. */
  interrupt(sessionId: string): void
}

/** How the dispatcher interprets a worker's terminal result. */
export type TicketOutcome =
  | { readonly kind: 'ready'; readonly text: string }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'dropped'; readonly reason: string }

/**
 * Map a worker result onto a ticket outcome.
 *
 * @param result - what the worker reported.
 * @returns the outcome; only `completed` counts as success, because a provider
 *   can end a run with partial output and calling that "done" is a lie.
 */
export function outcomeOf(result: WorkerResult): TicketOutcome {
  if (result.stopReason === 'completed') return { kind: 'ready', text: result.output }
  if (result.stopReason === 'refusal') return { kind: 'dropped', reason: 'worker declined the task' }
  const detail = result.diagnostic ?? result.output ?? ''
  return {
    kind: 'failed',
    reason: `worker stopped with "${result.stopReason}"${detail === '' ? '' : ': ' + detail}`,
  }
}

/**
 * Build the self-contained task text a worker receives.
 *
 * A worker shares no history with the Super session, so anything it needs must
 * be in here: what to achieve, where the conversation is, who spoke, and what
 * shape the report should take.
 *
 * How *much* work to do is deliberately not here. That is a property of the
 * worker, so it lives in the worker's system prompt (@super110/worker-prompt);
 * a rule repeated in every task text reads as a request for this ticket, and
 * the previous wording ("自包含、结构清晰、给出关键数据与来源依据") was read
 * exactly that way — as an invitation to write more.
 *
 * @param ticket - the ticket being dispatched.
 * @param trigger - the message that started it, if it started one.
 * @returns the task text.
 */
export function buildWorkerTask(ticket: Ticket, trigger?: { text: string; sender: string; channel?: string }): string {
  const places = ticket.threads
    .map((entry) => (entry.thread.channelName === undefined ? `${entry.thread.channel}:${entry.thread.channelId}` : `${entry.thread.channelName}(${entry.thread.channelId})`))
    .join('、')
  return [
    '【任务目标】',
    ticket.goal,
    '',
    '【上下文】',
    `会话：${places === '' ? '（未提供）' : places}`,
    ...(trigger === undefined ? [] : [`发起人：${trigger.sender}`, `原话：${trigger.text}`]),
    '',
    '【交付要求】',
    '- 你与其他代理不共享对话历史，所需信息以本条消息为准；信息不足时按合理假设推进，不要反问。',
    '- 做完给结论：不要过程、不要客套，也不要编造没做过的事——读者是另一个 AI 代理，它会决定怎么转述给人。',
    '- 你无法直接与用户对话；需要人做决定时，在报告里明确写出要人做什么。',
  ].join('\n')
}
