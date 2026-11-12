/**
 * The production {@link WorkerSpawner}: one DSH subagent activation per ticket.
 *
 * Two facts about `ctx.subagents` shape this file and nothing here is incidental:
 *
 * - `request.signal` is the **canonical cancellation channel**. Passing the tool
 *   call's `exec.signal` would cancel the worker the moment a person speaks, so
 *   the only signal that ever reaches this method is the ticket's own controller.
 * - `provider: 'spawn'` is the only backend that accepts an independent
 *   `agentPreset`, which is how a worker gets work tools while the Super session
 *   is denied them. `fork` would inherit the parent's assembly and hand the
 *   worker exactly the wrong toolset.
 *
 * @module @super110/core/dispatch/subagent-spawner
 */

import { mkdirSync } from 'node:fs'
import type { Agent } from '@deepseek-ai/dsh-agent'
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
  constructor(private readonly options: SubagentSpawnerOptions) {}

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

    const activation = await this.options.ctx.subagents.startActivation({
      provider: 'spawn',
      label: job.goal.slice(0, 60),
      request: {
        cwd,
        agentPreset: this.options.agentPreset,
        prompt: [{ type: 'text', text: job.task }],
        parent,
        ...effort === '' ? {} : { agentOptions: { reasoningEffort: effort as never } },
      },
      // The ticket's signal, never the turn's. It is the activation's canonical
      // cancellation channel, so it belongs on the spec, not inside `request`.
      signal: job.signal,
      // The result is collected here and delivered by this orchestrator, not
      // injected into the Super session's inbox: the ticket owns the outcome.
      delivery: 'caller',
    })

    return {
      sessionId: String(activation.childId),
      result: activation.result.then(
        (settled): WorkerResult => ({
          stopReason: settled.stopReason,
          output: flattenContent(settled.output as readonly { type: string; text?: string }[]),
          ...(settled.structured === undefined ? {} : { structured: settled.structured }),
          ...(settled.diagnostic === undefined ? {} : { diagnostic: settled.diagnostic }),
        }),
      ),
      dispose: () => activation.dispose(),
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
}
