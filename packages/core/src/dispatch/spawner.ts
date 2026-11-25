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
  readonly requestId?: string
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
  readonly result?: Promise<WorkerResult>
  /** Stop the worker and release it. Idempotent. */
  dispose(): Promise<void>
}

export interface WorkerSpawner {
  /** A durable worker reports settlement through the bridge and survives a Bot process restart. */
  readonly remote?: true
  readonly taskByteLimit?: number
  spawn(job: WorkerJob): Promise<WorkerHandle>
  cancelAttempt?(job: WorkerJob, sessionId?: string): Promise<string>
  /**
   * Deliver a follow-up message to a running or idle worker.
   *
   * An idle target starts a turn; a worker whose activation already settled is
   * cold-resumed from its own session log, which is what lets a ticket be
   * answered after its worker handed in a result.
   */
  send(sessionId: string, content: string, signal: AbortSignal): Promise<void>
  /** Interrupt one worker turn without discarding its pending inbox. */
  interrupt(sessionId: string): void | Promise<void>
  /**
   * Wait for one worker session to finish the turn a {@link send} started.
   *
   * A resumed turn hands back no result — the activation that produced the
   * first one is gone, and `send` promises inbox acceptance only. So the end of
   * that turn is observed on the agent: it must first be seen running (an idle
   * agent resolves `whenIdle` immediately, which would report "finished" before
   * it began), then seen idle again.
   *
   * @param sessionId - the worker's session.
   * @param signal - the ticket's cancellation; aborting stops the wait only.
   * @returns whether the turn was observed to start and finish.
   */
  waitIdle(sessionId: string, signal: AbortSignal): Promise<boolean>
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
 * A worker shares no history with the Super session, so everything only this
 * ticket knows has to be here: what to achieve, where the conversation is, who
 * spoke.
 *
 * Nothing that is the same for every ticket is, and the reason is mechanical
 * rather than stylistic: an activation is a fresh session, so a task message
 * can never reuse prompt cache. How much work to do and what shape the report
 * takes are properties of the worker — they live in its system prompt
 * (@super110/worker-prompt), where the identical text is a cache hit instead of
 * a repeated prefill. The earlier wording was worse than wasteful: a per-ticket
 * copy of the delivery contract read as a request for *this* ticket, which is
 * how one `echo` came back as an essay.
 *
 * @param ticket - the ticket being dispatched.
 * @param trigger - the message that started it, if it started one.
 * @returns the task text.
 */
export function buildWorkerTask(
  ticket: Pick<Ticket, 'goal' | 'threads'>,
  trigger?: { text: string; sender: string; channel?: string },
  original?: string,
  byteLimit = Infinity,
  priorContext?: string,
): string {
  const places = ticket.threads
    .map((entry) => (entry.thread.channelName === undefined ? `${entry.thread.channel}:${entry.thread.channelId}` : `${entry.thread.channelName}(${entry.thread.channelId})`))
    .join('、')
  const supplemental = [
    '【上下文】',
    `会话：${places === '' ? '（未提供）' : places}`,
    ...(trigger === undefined ? [] : [
      `发起人：${trigger.sender}`,
      `${original === undefined ? '原话' : 'Bot 补充说明'}：${trigger.text}`,
    ]),
  ].join('\n')
  let task = ''
  for (const [body, heading, reserved = 0] of [
    [original, '【用户原话】\n', 2 + Buffer.byteLength(ticket.goal)],
    [ticket.goal, '【任务目标】\n'],
    [priorContext, ''],
    [supplemental, ''],
  ] as const) {
    if (body === undefined) continue
    const separator = task === '' ? '' : '\n\n'
    const remaining = byteLimit - Buffer.byteLength(task + separator)
    if (remaining <= 0) break
    if (Buffer.byteLength(heading + body) <= remaining - reserved) {
      task += separator + heading + body
    } else {
      const bytes = Buffer.from(body)
      if (bytes.length <= remaining) {
        task += separator + body
        continue
      }
      let end = remaining
      while ((bytes[end]! & 0xc0) === 0x80) end--
      if (end > 0) task += separator + bytes.subarray(0, end).toString('utf8')
      break
    }
  }
  return task
}
