/**
 * The production {@link WorkerSpawner}: one DSH subagent activation per ticket.
 *
 * Two facts about `ctx.subagents` shape this file and nothing here is incidental:
 *
 * - an activation spec's `signal` owns cancellation only before publication.
 *   Passing the tool call's `exec.signal` would cancel startup the moment a
 *   person speaks, so the only signal that ever reaches this method is the
 *   ticket's own controller; after publication the same signal disposes the
 *   activation.
 * - `provider: 'spawn'` is the only backend that accepts an independent
 *   `agentPreset`, which is how a worker gets work tools while the Super session
 *   is denied them. `fork` would inherit the parent's assembly and hand the
 *   worker exactly the wrong toolset.
 *
 * @module @super110/core/dispatch/subagent-spawner
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { WorkerHandle, WorkerJob, WorkerResult, WorkerSpawner } from './spawner.ts'

export interface SubagentSpawnerOptions {
  readonly ctx: Context
  /** The live Super agent; workers are its children, so it must exist first. */
  readonly parent: () => Agent | undefined
  /** Preset carrying the work tools. */
  readonly agentPreset: string
  /**
   * Reasoning effort for a worker, read per spawn.
   *
   * Only the effort is ours: the child inherits the parent's provider and model
   * from the delegation itself, so a deployment cannot end up with Super on one
   * route and a worker on another. Undefined or blank means "inherit whatever
   * the parent turn is running with".
   */
  readonly reasoningEffort?: () => string | undefined
  /**
   * The directory every worker opens in.
   *
   * Shared on purpose rather than one directory per ticket. A worker's job is to
   * work on something that already exists — a repository, a dataset — and asking
   * each ticket to clone its own copy would spend the disk and the network on
   * duplicates that then disagree with each other. Two workers that collide in
   * here collide in the same way two people do: they see each other's changes
   * and have to sort it out, which is the behaviour the双层 design expects.
   */
  readonly cwd: () => string
}

/** Flatten model-facing content blocks into the text a person will read. */
export function flattenContent(blocks: readonly { type: string; text?: string }[]): string {
  return blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim()
}

export class SubagentSpawner implements WorkerSpawner {
  private readonly ticketsByChild = new Map<string, string>()

  constructor(private readonly options: SubagentSpawnerOptions) {}

  ticketForWorker(sessionId: string): string | undefined {
    return this.ticketsByChild.get(sessionId)
  }

  async spawn(job: WorkerJob): Promise<WorkerHandle> {
    const parent = this.options.parent()
    if (!parent) throw new Error('super110: the resident session is not open')

    // The worker's cwd has to exist before the activation is announced: the
    // session boundary validates it as an absolute directory, and nothing
    // upstream creates it. Leaving it to the caller meant the first person to
    // dispatch a ticket got "ENOENT ... super110\work" instead of an answer.
    const cwd = this.options.cwd()
    mkdirSync(cwd, { recursive: true })
    const effort = (this.options.reasoningEffort?.() ?? '').trim()

    const childId = brandString<SessionId>(randomUUID())
    this.ticketsByChild.set(childId, job.ticketId)
    const activation = await this.options.ctx.subagents.startActivation({
      provider: 'spawn',
      childId,
      label: job.goal.slice(0, 60),
      cwd,
      agentPreset: this.options.agentPreset,
      prompt: [{ type: 'text', text: job.task }],
      parent,
      ...effort === '' ? {} : { agentOptions: { reasoningEffort: effort as never } },
      // The ticket's signal, never the turn's. The activation spec uses it only
      // until publication; below it keeps meaning cancellation for the live run.
      signal: job.signal,
      // The result is collected here and delivered by this orchestrator, not
      // injected into the Super session's inbox: the ticket owns the outcome.
      delivery: 'caller',
    }).catch((error: unknown) => {
      this.ticketsByChild.delete(childId)
      throw error
    })
    const dispose = sharedDispose(activation)
    disposeOnAbort(job.signal, activation, dispose)

    return {
      sessionId: String(activation.childId),
      result: activation.result.then(
        (settled): WorkerResult => ({
          stopReason: settled.stopReason,
          output: flattenContent(settled.output as readonly { type: string; text?: string }[]),
          ...(settled.structured === undefined ? {} : { structured: settled.structured }),
          ...(settled.diagnostic === undefined ? {} : { diagnostic: settled.diagnostic }),
        }),
      ).finally(() => { this.ticketsByChild.delete(childId) }),
      dispose,
    }
  }

  /**
   * Run one worker with no ticket behind it.
   *
   * A speculative run produces something that may be thrown away, so it must
   * not take a slot and must not land on the board: a ticket would make it look
   * like work somebody asked for, and a slot would let a guess starve a real
   * request. It is the same worker, the same preset and the same directory —
   * only the bookkeeping is missing.
   *
   * @param job - the task text and a label for the transcript.
   * @returns the settled output, or why there is none.
   */
  async spawnDetached(job: {
    label: string
    task: string
    signal?: AbortSignal
  }): Promise<{ ok: boolean; output: string; reason?: string }> {
    const parent = this.options.parent()
    if (!parent) return { ok: false, output: '', reason: 'the resident session is not open' }
    const cwd = this.options.cwd()
    mkdirSync(cwd, { recursive: true })
    const effort = (this.options.reasoningEffort?.() ?? '').trim()

    const signal = job.signal ?? new AbortController().signal
    const activation = await this.options.ctx.subagents.startActivation({
      provider: 'spawn',
      label: job.label.slice(0, 60),
      cwd,
      agentPreset: this.options.agentPreset,
      prompt: [{ type: 'text', text: job.task }],
      parent,
      ...effort === '' ? {} : { agentOptions: { reasoningEffort: effort as never } },
      // Required by the activation spec even when the caller has no cancellation
      // channel of its own.
      signal,
      delivery: 'caller',
    })
    const dispose = sharedDispose(activation)
    disposeOnAbort(signal, activation, dispose)

    try {
      const settled = await activation.result
      return {
        ok: settled.stopReason === 'completed',
        output: flattenContent(settled.output as readonly { type: string; text?: string }[]),
        ...(settled.diagnostic === undefined ? {} : { reason: settled.diagnostic }),
      }
    } finally {
      await dispose().catch(() => undefined)
    }
  }

  async send(sessionId: string, content: string, signal: AbortSignal): Promise<void> {
    const parent = this.options.parent()
    if (!parent) throw new Error('super110: the resident session is not open')
    await this.options.ctx.subagents.sendMessage(
      parent,
      sessionId as SessionId,
      [{ type: 'text', text: content }],
      { signal },
    )
  }

  interrupt(sessionId: string): void {
    const parent = this.options.parent()
    if (!parent) return
    this.options.ctx.subagents.interrupt(sessionId as SessionId, { kind: 'ancestor', agent: parent })
  }

  /**
   * Watch the resumed turn of a worker that had already handed in a result.
   *
   * Two waits, not one. The agent appears asynchronously after the message is
   * accepted, and `whenIdle()` on an agent that has not started yet resolves
   * immediately — the first version of this reported every wake as finished
   * before the worker had read the message. So: wait for the agent, wait for it
   * to be running, then wait for it to stop.
   *
   * @param sessionId - the worker's session.
   * @param signal - the ticket's cancellation; aborting ends the wait, nothing else.
   * @returns whether a turn was seen start and finish.
   */
  async waitIdle(sessionId: string, signal: AbortSignal): Promise<boolean> {
    const agents = this.options.ctx.agents
    const deadline = Date.now() + WAKE_APPEAR_MS
    let agent = agents.get(sessionId as SessionId)
    while (agent === undefined && Date.now() < deadline) {
      if (signal.aborted) return false
      await pause(WAKE_POLL_MS)
      agent = agents.get(sessionId as SessionId)
    }
    if (agent === undefined) return false
    while (agent.status !== 'running' && Date.now() < deadline) {
      if (signal.aborted) return false
      await pause(WAKE_POLL_MS)
    }
    if (signal.aborted) return false
    try {
      await agent.whenIdle()
      return true
    } catch {
      // The agent itself broke, which is not "the turn ended". Saying so would
      // settle the ticket on no evidence; the watchdog owns this one.
      return false
    }
  }
}

/** Make activation disposal idempotent; cancellation and teardown can race. */
function sharedDispose(activation: { dispose(): Promise<void> }): () => Promise<void> {
  let disposal: Promise<void> | undefined
  return () => {
    disposal ??= activation.dispose()
    return disposal
  }
}

/** Keep the caller's cancellation meaningful after activation publication. */
function disposeOnAbort(signal: AbortSignal, activation: { result: Promise<unknown> }, dispose: () => Promise<void>): void {
  const onAbort = (): void => {
    void dispose().catch(() => undefined)
  }
  const cleanup = (): void => {
    signal.removeEventListener('abort', onAbort)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  void activation.result.then(cleanup, cleanup)
  if (signal.aborted) onAbort()
}

/** How long a resumed worker may take to appear and to start moving. */
const WAKE_APPEAR_MS = 15_000
/** Poll interval while waiting for that. */
const WAKE_POLL_MS = 200

/** Sleep that a cancellation cuts short. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
