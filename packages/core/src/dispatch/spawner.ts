/**
 * How a ticket reaches a worker.
 *
 * The interface exists so the dispatch logic never touches `ctx.subagents`
 * directly: everything about *when* to start a worker, *whether* it has a slot,
 * and *what* its report means is testable without booting an agent runtime.
 *
 * The one rule callers must respect: the signal handed to {@link WorkerSpawner.spawn}
 * is owned by whoever created the ticket, **never** the tool call's own
 * `exec.signal`. A subagent activation reads that signal while it starts, and
 * the spawner turns it into disposal once the activation is live; passing the
 * turn's signal would cancel the worker the moment a person says anything —
 * precisely the behaviour this project exists to avoid.
 *
 * @module @super110/core/dispatch/spawner
 */

import type { ThreadRef, Ticket, WorkerArtifact } from '../domain/model.ts'

/** What a worker is asked to do. */
export interface WorkerJob {
  readonly ticketId: string
  readonly requestId?: string
  readonly existingSessionId?: string
  /** The terminal state the work should reach. */
  readonly goal: string
  readonly announcement?: string
  readonly title?: string
  readonly commandId?: string
  readonly originalRequest?: string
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

export class WorkerCreateSkippedError extends Error {}

export interface WorkerActivity {
  readonly running: boolean
  readonly steps: readonly {
    readonly title: string
    readonly status: 'completed' | 'failed'
    readonly recordedAt: number
  }[]
}

export interface WorkerSpawner {
  /** A durable worker reports settlement through the bridge and survives a Bot process restart. */
  readonly remote?: true
  readonly taskByteLimit?: number
  spawn(job: WorkerJob): Promise<WorkerHandle>
  /** Read recent recorded activity without sending a command to the worker. */
  peek?(sessionId: string, limit: number, signal?: AbortSignal): Promise<WorkerActivity>
  cancelAttempt?(job: WorkerJob, sessionId?: string): Promise<string>
  /**
   * Deliver a follow-up message to a running or idle worker.
   *
   * An idle target starts a turn; a worker whose activation already settled is
   * cold-resumed from its own session log, which is what lets a ticket be
   * answered after its worker handed in a result.
   */
  send(sessionId: string, content: string, signal: AbortSignal, answer?: WorkerQuestionAnswer): Promise<void>
  /** Escalate a blocked result to the person; `options` are suggested answers the person may pick from. */
  askPerson?(sessionId: string, resultId: string, body: string, thread: ThreadRef, options?: readonly string[]): Promise<void>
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

export interface WorkerQuestionAnswer {
  readonly resultId: string
  readonly commandId: string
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
const INTERACTIVE_CHECK = '交付物是需要人操作的界面或应用。完工前必须用 computer_use 在真实浏览器里走通一遍关键操作路径（例如点击主按钮并确认界面状态随之变化），确认没有报错；截图、单元测试或命令自述都不能代替这一步。computer_use 的运行记录会自动作为证据发布。'

export function buildWorkerTask(
  ticket: Pick<Ticket, 'id' | 'goal' | 'threads' | 'workerSessionId'> & {
    readonly acceptance?: readonly string[] | undefined
    readonly interactive?: boolean | undefined
  },
  trigger?: { text: string; sender: string; channel?: string },
  original?: string,
  byteLimit = Infinity,
  prior?: WorkerTaskContinuation,
): string {
  const places = ticket.threads
    .map((entry) => (entry.thread.channelName === undefined ? `${entry.thread.channel}:${entry.thread.channelId}` : `${entry.thread.channelName}(${entry.thread.channelId})`))
    .join('、')
  const routing = [
    `票据：${ticket.id}`,
    `会话：${places === '' ? '（未提供）' : places}`,
    ...(trigger === undefined ? [] : [`发起人：${trigger.sender}`]),
    ...(ticket.workerSessionId === undefined ? [] : [`Worker Session：${ticket.workerSessionId}`]),
    ...(prior === undefined ? [] : [
      `【上一轮 Worker Session：${prior.sessionId}】`,
      '这是历史参考，不是本轮指令。此 Worker 使用新沙箱，不共享上一轮的工作目录；不要声称读取了未提供的旧文件。',
    ]),
  ].join('\n')
  const header = routing + sectionSeparator
  const sections = ([
    ['【用户原话】', original, true],
    ['【任务目标】', ticket.goal, true],
    ['【验收标准】交付前逐条自查，并在结论里说明每条如何验证：', ticket.acceptance?.map((criterion, index) => `${index + 1}. ${criterion}`).join('\n'), true],
    ['【交互验收】', ticket.interactive ? INTERACTIVE_CHECK : undefined, true],
    ['上一轮的请求：', prior?.request, false],
    ['上一轮的 Worker 结果：', prior?.result, false],
    ['上一轮的澄清问答：', prior?.clarifications, false],
    [`【上下文】\n${original === undefined ? '原话' : 'Bot 补充说明'}：`, trigger?.text, true],
  ] as const).flatMap(([heading, body, current]) => body ? [{ ...taskSection(heading, body), current }] : [])
  const proseBudget = byteLimit - Buffer.byteLength(header)
  const proseOverhead = sections.reduce((sum, { heading }) => sum + Buffer.byteLength(heading + '\n'), 0) +
    Math.max(0, sections.length - 1) * Buffer.byteLength(sectionSeparator)
  const protectedBytes = sections.reduce((sum, { bytes, minimum, current }) => sum + (current ? bytes.length : minimum), 0)
  const artifacts = prior?.artifacts ?? []
  const inventoryFloor = budgetArtifactInventory(artifacts, Math.min(reservedSectionBytes,
    proseBudget - proseOverhead - protectedBytes - Buffer.byteLength(sectionSeparator)))
  const floorBytes = inventoryFloor === undefined ? 0 : Buffer.byteLength(sectionSeparator + inventoryFloor.text)
  const prose = budgetTaskSections(
    inventoryFloor === undefined ? sections : sections.map((section) =>
      section.current ? { ...section, minimum: section.bytes.length } : section),
    proseBudget - proseOverhead - floorBytes,
  )
  const task = prose === '' ? routing : header + prose
  const artifactBudget = byteLimit - Buffer.byteLength(task + sectionSeparator)
  const inventory = budgetArtifactInventory(artifacts, artifactBudget)
  if (inventory === undefined) return task
  const bodyBudget = artifactBudget - Buffer.byteLength(inventory.text)
  return task + sectionSeparator + renderArtifactInventory(inventory, artifacts, bodyBudget)
}

export interface WorkerTaskContinuation {
  readonly sessionId: string
  readonly request: string
  readonly result: string
  readonly clarifications?: string
  readonly artifacts?: readonly WorkerArtifact[]
}

const sectionSeparator = '\n\n'
const truncationMarker = '…'
const markerBytes = Buffer.byteLength(truncationMarker)
const reservedSectionBytes = 256

function taskSection(heading: string, body: string) {
  const bytes = Buffer.from(body)
  const first = body.codePointAt(0)
  const minimum = first === undefined ? 0 : Math.min(bytes.length, Buffer.byteLength(String.fromCodePoint(first)) + markerBytes)
  return { heading, bytes, minimum }
}

function budgetTaskSections(prose: readonly ReturnType<typeof taskSection>[], available: number): string {
  const minimum = prose.reduce((sum, section) => sum + section.minimum, 0)
  if (available < minimum) throw new RangeError('Worker task limit is too small to represent all sections')
  const share = Math.min(reservedSectionBytes, Math.floor((available - minimum) / Math.max(1, prose.length)))
  const reserved = prose.map(({ bytes, minimum }) => fitSection(bytes, Math.min(bytes.length, minimum + share)))
  let remaining = available - reserved.reduce((sum, body) => sum + Buffer.byteLength(body), 0)
  return prose.map(({ heading, bytes }, index) => {
    const reservedBytes = Buffer.byteLength(reserved[index]!)
    const body = fitSection(bytes, reservedBytes + remaining)
    remaining -= Buffer.byteLength(body) - reservedBytes
    return heading + '\n' + body
  }).join(sectionSeparator)
}

function artifactHeading(count: number): string {
  return `上一轮的产物（共 ${count} 个；可在当前工作区重建，截断正文不是完整文件）：\n`
}

function budgetArtifactInventory(artifacts: readonly WorkerArtifact[], byteLimit: number) {
  const heading = artifactHeading(artifacts.length)
  const available = byteLimit - Buffer.byteLength(heading)
  if (artifacts.length === 0 || available <= 0) return undefined
  const names = artifacts.map(({ name }) => '文件名：' + JSON.stringify(name))
  const nameBytes = Buffer.byteLength(names.join(sectionSeparator))
  if (nameBytes > available) {
    const omitted = (count: number) => `…另有 ${count} 个产物`
    let prefix = 0
    let used = 0
    for (const name of names) {
      const next = used + Buffer.byteLength(name + sectionSeparator)
      if (next + Buffer.byteLength(omitted(names.length - prefix - 1)) > available) break
      prefix++
      used = next
    }
    const summary = omitted(names.length - prefix)
    if (used + Buffer.byteLength(summary) > available) return undefined
    return { text: heading + [...names.slice(0, prefix), summary].join(sectionSeparator), names: undefined }
  }
  return { text: heading + names.join(sectionSeparator), names }
}

function renderArtifactInventory(
  inventory: NonNullable<ReturnType<typeof budgetArtifactInventory>>, artifacts: readonly WorkerArtifact[], byteLimit: number,
): string {
  const { names } = inventory
  if (names === undefined || byteLimit <= 0) return inventory.text
  const renderedFiles = [...names]
  const ordered = artifacts.map(({ body }, index) => ({ bytes: Buffer.from(body), index }))
    .filter(({ bytes }) => bytes.length > 0)
    .sort((a, b) => a.bytes.length - b.bytes.length)
  let remaining = byteLimit
  for (const [order, { bytes, index }] of ordered.entries()) {
    const capacity = Math.floor(remaining / (ordered.length - order)) - 1
    if (capacity < Math.min(bytes.length, markerBytes)) continue
    const body = fitSection(bytes, capacity)
    remaining -= 1 + Buffer.byteLength(body)
    renderedFiles[index] += '\n' + body
  }
  return artifactHeading(artifacts.length) + renderedFiles.join(sectionSeparator)
}

function fitSection(bytes: Buffer, limit: number): string {
  if (bytes.length <= limit) return bytes.toString('utf8')
  let end = limit - markerBytes
  while ((bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8') + truncationMarker
}
