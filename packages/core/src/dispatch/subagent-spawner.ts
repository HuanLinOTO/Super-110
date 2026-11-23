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

import { lstatSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '../agent/message-source.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { queueHostSubagentPrompt } from '@deepseek-ai/dsh-subagent/internal'
import type {} from '@deepseek-ai/dsh-subagent'
import type { WorkerHandle, WorkerJob, WorkerResult, WorkerSpawner } from './spawner.ts'

export interface SubagentSpawnerOptions {
  readonly ctx: Context
  /**
   * The live Super agent of one Bot; workers are its children, so it must exist
   * first. `undefined` asks for the deployment's resident Super, which is what
   * every caller meant before a Guest could host more than one Bot.
   */
  readonly parent: (botId: string | undefined) => Agent | undefined
  /**
   * Open that Bot's Super before anything is spawned under it.
   *
   * A Bot's Super is created on its first worker, and a worker cannot be a child
   * of a session that is not open. Omitted keeps the old behaviour, where the
   * caller had already opened the one session that existed.
   */
  readonly prepare?: (botId: string | undefined) => Promise<void>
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
  /**
   * Which Bot each worker session belongs to.
   *
   * `send`, `interrupt` and the resumed-turn wait are addressed by worker
   * session id alone, and a worker's children must stay under the Super of the
   * Bot that owns it: a follow-up routed to another Bot's Super would move the
   * conversation into a different mind.
   */
  private readonly botOf = new Map<string, string | undefined>()

  constructor(private readonly options: SubagentSpawnerOptions) {}

  async spawn(job: WorkerJob): Promise<WorkerHandle> {
    await this.options.prepare?.(job.external?.botId)
    const parent = this.options.parent(job.external?.botId)
    if (!parent) throw new Error('super110: the resident session is not open')

    // The worker's cwd has to exist before the activation is announced: the
    // session boundary validates it as an absolute directory, and nothing
    // upstream creates it. Leaving it to the caller meant the first person to
    // dispatch a ticket got "ENOENT ... super110\work" instead of an answer.
    const root = resolve(this.options.cwd())
    const cwd = job.external === undefined ? root : botWorkspace(root, job.external.botId)
    mkdirSync(cwd, { recursive: true })
    const effort = (this.options.reasoningEffort?.() ?? '').trim()

    const activation = await this.options.ctx.subagents.startActivation({
      provider: 'spawn',
      label: job.external === undefined ? job.goal.slice(0, 60) : 'NearBot Session',
      ...(job.external === undefined ? {} : { childId: job.external.sessionId as SessionId }),
      request: {
        cwd,
        agentPreset: job.external === undefined ? this.options.agentPreset : 'super110-nearbot-worker',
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

    this.botOf.set(String(activation.childId), job.external?.botId)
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
    const parent = this.options.parent(undefined)
    if (!parent) return { ok: false, output: '', reason: 'the resident session is not open' }
    const cwd = this.options.cwd()
    mkdirSync(cwd, { recursive: true })
    const effort = (this.options.reasoningEffort?.() ?? '').trim()

    const activation = await this.options.ctx.subagents.startActivation({
      provider: 'spawn',
      label: job.label.slice(0, 60),
      request: {
        cwd,
        agentPreset: this.options.agentPreset,
        prompt: [{ type: 'text', text: job.task }],
        parent,
        ...effort === '' ? {} : { agentOptions: { reasoningEffort: effort as never } },
      },
      // Required by the activation spec, not by this method: a run nobody asked
      // for still needs a cancellation channel, and the caller may have one.
      signal: job.signal ?? new AbortController().signal,
      delivery: 'caller',
    })

    try {
      const settled = await activation.result
      return {
        ok: settled.stopReason === 'completed',
        output: flattenContent(settled.output as readonly { type: string; text?: string }[]),
        ...(settled.diagnostic === undefined ? {} : { reason: settled.diagnostic }),
      }
    } finally {
      await activation.dispose().catch(() => undefined)
    }
  }

  async send(sessionId: string, content: string, signal: AbortSignal, requestKey?: string): Promise<void> {
    const botId = this.botOf.get(sessionId)
    await this.options.prepare?.(botId)
    const parent = this.options.parent(botId)
    if (!parent) throw new Error('super110: the resident session is not open')
    if (requestKey !== undefined) {
      await queueHostSubagentPrompt(this.options.ctx.subagents, parent, sessionId as SessionId,
        [{ type: 'text', text: content }], { kind: 'super110External', requestKey }, signal)
      return
    }
    await this.options.ctx.subagents.sendMessage(
      parent,
      sessionId as SessionId,
      [{ type: 'text', text: content }],
      { signal },
    )
  }

  interrupt(sessionId: string): void {
    const parent = this.options.parent(this.botOf.get(sessionId))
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
  async waitIdle(sessionId: string, signal: AbortSignal, requestKey?: string): Promise<boolean> {
    if (requestKey !== undefined) return this.waitExternal(sessionId, requestKey, signal)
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

  private async waitExternal(sessionId: string, requestKey: string, signal: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + WAKE_APPEAR_MS
    while (!signal.aborted && Date.now() < deadline) {
      const agent = this.options.ctx.agents.get(sessionId as SessionId)
      if (agent?.status === 'running') {
        try { await agent.whenIdle() } catch { return false }
      }
      if (await this.publicResult(sessionId, requestKey) !== undefined) return !signal.aborted
      await pause(WAKE_POLL_MS)
    }
    return false
  }

  async publicResult(sessionId: string, requestKey: string): Promise<WorkerResult | undefined> {
    const ctx = this.options.ctx
    const agent = ctx.agents.get(sessionId as SessionId)
    if (agent !== undefined) return completedExternalTurn(agent.session.snapshotEvents(), requestKey)
    const query = ctx.get('sessionQuery')
    if (query === undefined) return undefined
    try {
      using observation = await query.observeSession(sessionId as SessionId)
      return completedExternalTurn(observation.events, requestKey)
    } catch { return undefined }
  }
}

/** Select only the final public text of a completed, explicitly attributed turn. */
export function completedExternalTurn(events: readonly SessionEvent[], requestKey: string): WorkerResult | undefined {
  const start = events.findIndex(event => event.type === 'user/message' && event.data.source.kind === 'super110External'
    && event.data.source.requestKey === requestKey)
  if (start < 0) return undefined
  let output = ''
  for (let i = start + 1; i < events.length; i += 1) {
    const event = events[i]
    if (event?.type === 'assistant/message' && event.data.interrupted !== true) {
      const text = flattenContent(event.data.message.content)
      if (text !== '') output = text
    } else if (event?.type === 'turn/end') {
      return event.data.reason.kind === 'completed' ? { stopReason: 'completed', output } : { stopReason: 'error', output: '' }
    }
  }
  return undefined
}

/** Config root is trusted. A Bot never supplies a path, and existing Bot directories cannot be symlinks. */
function botWorkspace(root: string, botId: string): string {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(botId)) throw new Error('invalid Bot workspace identifier')
  mkdirSync(root, { mode: 0o700, recursive: true })
  let cwd = root
  for (const name of ['bots', botId]) {
    cwd = join(cwd, name)
    mkdirSync(cwd, { mode: 0o700, recursive: true })
    const entry = lstatSync(cwd)
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('unsafe Bot workspace directory')
  }
  return cwd
}

/** How long a resumed worker may take to appear and to start moving. */
const WAKE_APPEAR_MS = 15_000
/** Poll interval while waiting for that. */
const WAKE_POLL_MS = 200

/** Sleep that a cancellation cuts short. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
