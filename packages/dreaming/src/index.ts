/**
 * Offline memory consolidation for Super-110.
 *
 * A dream is not a background service: it is one agent, one window, one output
 * file, started when there is a reason and disposed when it is done. The reason
 * matters — a run with nothing to read rewrites memory for no gain, and every
 * rewrite is a chance to lose something.
 *
 * @module @super110/dreaming
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { claimSettingsSection, defaultRoute, errorMessage, type SettingsGroupClaim } from '@super110/core'
import type { MemoryStore } from '@super110/memory'
import { renderChangelog, type AppliedChange } from './apply.ts'
import { collectWindow, type RawEvent, type TicketFact } from './collect.ts'
import { CHANGE_HEADING } from './prompt.ts'
import {
  createTaskRegistry,
  topicsTask,
  type DreamFacts,
  type DreamTask,
  type DreamTaskContext,
} from './task.ts'

export * from './apply.ts'
export * from './collect.ts'
export * from './prompt.ts'
export * from './task.ts'

export const name = 'super110-dreaming'

/** Needs the resident conversation to attach a tool, and its state directory. */
export const inject = ['agents', 'super110']

export interface Config {
  /** Days since the last successful dream before one is due. */
  idleDays: number
  /** How far back a first run looks when there is no marker yet. */
  lookbackDays: number
  /** Hard cap on events in one window; the newest win. */
  maxEvents: number
  /** Output cap for the dreaming session, so one night has a known ceiling. */
  maxTokens: number
  /** Provider-qualified model for dreams. Empty uses the deployment default. */
  model: string
  /** Agent preset the dreaming session mounts. It needs a file reader and a writer. */
  agentPreset: string
  /** Whether the bot may dream on its own clock, without being asked. */
  auto: boolean
  /** Minutes between unattended checks. The day gate is what limits frequency. */
  checkMinutes: number
}

/** Where one dream's inputs and outputs live. */
export interface DreamPaths {
  readonly root: string
  readonly topics: string
  readonly tombstones: string
  /** This task's own folder: `<root>/dreams/<date>/<task>/`. */
  readonly dir: string
  readonly input: string
  readonly output: string
  /** One line per change attempted, next to the files it changed. */
  readonly changelog: string
  readonly marker: string
}

/** Resolve the memory layout for one date. */
/**
 * Resolve one task's layout for one date.
 *
 * The marker sits beside the date folders rather than inside one, and carries
 * the task id: "when did this last succeed" is asked on every nightly check, and
 * a path that moves with the calendar would turn that into a directory listing.
 *
 * @param stateDir - the deployment's state directory.
 * @param date - the local calendar day.
 * @param task - which task's files are being located.
 * @returns every path one task-run touches.
 */
export function dreamPaths(stateDir: string, date: string, task = 'topics'): DreamPaths {
  const root = join(stateDir, 'memory')
  const dir = join(root, 'dreams', date, task)
  return {
    root,
    topics: join(root, 'topics'),
    tombstones: join(root, 'tombstones.md'),
    dir,
    input: join(dir, 'input.md'),
    output: join(dir, 'candidates.md'),
    changelog: join(dir, 'applied.md'),
    marker: join(root, 'dreams', '.last-success.' + task),
  }
}

/** Local calendar date, so two dreams cannot land in the same folder by accident. */
export function localDate(at: number): string {
  const d = new Date(at)
  const pad = (v: number): string => String(v).padStart(2, '0')
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

/**
 * The title a dream's session carries in the sidebar.
 *
 * A dream opens a real session, and the title dsh would give it comes from the
 * prompt — every night reads "做梦 你是十一灵的离线巩固", so a list of them says
 * nothing about which night is which. The timestamp is the only thing that
 * makes them tellable apart.
 *
 * @param at - the instant the dream started.
 * @returns `[Dreaming] 2026-11-11 23:24`.
 */
export function dreamTitle(at: number): string {
  const d = new Date(at)
  const pad = (v: number): string => String(v).padStart(2, '0')
  return '[Dreaming] ' + localDate(at) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/**
 * Whether an unattended tick should start a dream right now.
 *
 * The signals alone cannot answer this. A failed ticket stays inside the
 * lookback window for `lookbackDays`, so 「6 张失败的票据」 is a reason that is
 * still true an hour later — a clock that trusted the signals would dream
 * twenty-four times over the same six tickets. One night, one dream.
 *
 * Each task gets its own answer: a task that slept last night must not be
 * reopened by a neighbour that did, and the night closes per task rather than
 * per process.
 *
 * @param state - what a dream would find, read this instant.
 * @param now - the instant being asked about.
 * @returns true when tonight has not dreamed yet and something is due.
 */
export function autoDreamDue(state: MemoryState, now: number): boolean {
  if (state.dueReasons.length === 0) return false
  if (state.tasks !== undefined && state.tasks.length > 0) {
    return state.tasks.some(
      (task) =>
        task.dueReasons.length > 0 &&
        (task.lastSuccessAt === undefined || localDate(task.lastSuccessAt) !== localDate(now)),
    )
  }
  if (state.lastSuccessAt === undefined) return true
  return localDate(state.lastSuccessAt) !== localDate(now)
}

/** The engine as the unattended clock sees it, so a test needs no disk. */
export interface DreamRunner {
  inspect(): MemoryState
  run(force?: boolean): Promise<DreamResult>
}

/**
 * How long after boot the first unattended check waits.
 *
 * Startup is already the busiest minute this process has: every adaptor dials,
 * the resident session opens, the profile settles. A dream that opens a second
 * session in that same minute competes with all of it for nothing — the answer
 * would be the same sixty seconds later.
 */
const AUTO_FIRST_DELAY_MS = 60_000

/**
 * Let the bot dream without being asked.
 *
 * Off unless `config.auto`, because a dream spends tokens on a judgement nobody
 * requested. On, it is still gated twice: a night that already produced a dream
 * is closed, and a window with no signal is not worth reading.
 *
 * @param engine - what to ask and what to run.
 * @param everyMinutes - how often to look; the day gate does the real limiting.
 * @param now - the clock, injected so a test can move it.
 * @param log - one line per decision, for the deployment log.
 * @returns a disposer that stops the clock.
 */
export function startAutoDream(
  engine: DreamRunner,
  everyMinutes: number,
  now: () => number = Date.now,
  log: (line: string) => void = (line) => { console.log(line) },
): () => void {
  let running = false
  const tick = (): void => {
    // A dream takes minutes; a tick that arrives mid-dream has nothing to add.
    if (running) return
    let state: MemoryState
    try {
      state = engine.inspect()
    } catch (error: unknown) {
      // Thrown out of a timer callback this would take the process down, and
      // the reason would be a stack trace instead of a line about memory.
      log('[dreaming] 检查失败：' + errorMessage(error))
      return
    }
    if (!autoDreamDue(state, now())) return
    running = true
    log('[dreaming] 该做梦了：' + state.dueReasons.join('、'))
    // Deliberately not awaited: the clock keeps its own beat while this runs.
    void engine
      .run()
      .then((result) => {
        if (!result.ran) {
          log('[dreaming] 该做但没做成：' + (result.reason ?? ''))
          return
        }
        const applied = result.applied?.length ?? 0
        log('[dreaming] 梦做完了：' + (applied > 0 ? '写入 ' + String(applied) + ' 条' : '没有可固化的'))
      })
      .catch((error: unknown) => {
        log('[dreaming] 做梦失败：' + errorMessage(error))
      })
      .finally(() => { running = false })
  }
  const first = setTimeout(tick, AUTO_FIRST_DELAY_MS)
  const every = setInterval(tick, everyMinutes * 60_000)
  // A clock is not a reason for the process to stay alive.
  first.unref?.()
  every.unref?.()
  return () => {
    clearTimeout(first)
    clearInterval(every)
  }
}

export interface DreamResult {
  readonly ran: boolean
  readonly reason?: string
  readonly candidates: string
  /** What the change set did, one line per change attempted. */
  readonly applied?: readonly AppliedChange[]
  /**
   * Whether the file carries candidate entries.
   *
   * Not "the file is non-empty": a dream that found nothing still writes
   * 「本轮无候选」, and calling that "wrote something" makes the page say
   * 写出候选 directly above a line that says there are none.
   */
  readonly wrote: boolean
  readonly outputPath?: string
  readonly events?: number
  readonly tickets?: number
  /** One entry per task the night offered, in registration order. */
  readonly tasks?: readonly DreamTaskRun[]
}

/** What one task did last night. */
export interface DreamTaskRun {
  readonly id: string
  readonly title: string
  readonly ran: boolean
  /** Why it did not run, when `ran` is false. */
  readonly reason?: string
  readonly candidates: string
  readonly wrote: boolean
  readonly outputPath?: string
  readonly applied?: readonly AppliedChange[]
}

/**
 * What a dream would find right now.
 *
 * Read by the panel's debug view. The reasons are computed here rather than
 * there because the thresholds are this package's config: a page inventing its
 * own answer to "should it dream" would be a second truth over the same knob.
 */
export interface MemoryState {
  /** Lines waiting in the inbox, across every day file. */
  readonly inboxLines: number
  /** Topic files on disk. */
  readonly topics: number
  /** Absent when no dream has ever written a candidate. */
  readonly lastSuccessAt?: number
  /** Why a dream is worth running; empty when nothing is due. */
  readonly dueReasons: readonly string[]
  /** Each registered task and its own answer; absent before tasks existed. */
  readonly tasks?: readonly DreamTaskState[]
}

/** One task, as the debug view asks about it. */
export interface DreamTaskState {
  readonly id: string
  readonly title: string
  readonly dueReasons: readonly string[]
  readonly lastSuccessAt?: number
}

/** Everything the engine needs from the host, injected so tests need no agent. */
export interface DreamHost {
  /**
   * These three are functions, not values.
   *
   * A plugin's `apply` runs while the core service is still being constructed,
   * so anything that reaches through it has to be read at use time rather than
   * captured at mount time.
   */
  readonly stateDirOf: () => string
  readonly sessionIdOf: () => string
  readonly ownersOf: () => readonly string[]
  /** The name the bot calls itself, read per run so a rename lands in the next prompt. */
  readonly botNameOf: () => string
  events(sessionId: string, since: number, until: number): Promise<readonly RawEvent[]>
  /**
   * Why the session log contributed nothing, when it could not be read at all.
   *
   * An empty window and an unreadable one used to be the same sentence. They are
   * not the same event: one means the bot had a quiet few days, the other means
   * the memory pipeline is broken and will never produce anything.
   */
  logProblem?(): string | undefined
  tickets(since: number): readonly TicketFact[]
  runAgent(input: { prompt: string; maxTokens: number; model: string; agentPreset?: string }): Promise<void>
  /**
   * The memory tree a dream writes into.
   *
   * Optional because the memory package is what publishes it: a profile that
   * mounted dreaming without memory gets proposals on disk and nothing applied,
   * which is exactly the old behaviour rather than a crash.
   */
  readonly memoryOf?: () => MemoryStore | undefined
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function countLines(path: string): number {
  const text = readText(path)
  return text === '' ? 0 : text.split('\n').filter((line) => line.trim() !== '').length
}
/**
 * One dream: measure, collect, render, hand off, read back — per task.
 *
 * The engine owns every side effect except the agent call itself, so the two
 * halves can be tested apart — and so a host without a session model can still
 * be given a working memory pipeline. What a night *does* lives behind
 * {@link DreamTask}; what a night *is* lives here: one window collected for
 * every task that runs, one session each, one marker each, and one task's
 * failure never standing in for another's.
 */
export class DreamEngine {
  constructor(
    private readonly host: DreamHost,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
    /** Read per run rather than captured: a package may register a task after mount. */
    private readonly tasks: () => readonly DreamTask[] = () => [],
  ) {}

  /** When this task last finished, or `undefined` when it never has. */
  lastSuccess(paths: DreamPaths): number | undefined {
    const raw = readText(paths.marker).trim()
    if (raw === '') return undefined
    const at = Number.parseInt(raw, 10)
    return Number.isFinite(at) ? at : undefined
  }

  /**
   * What a dream would find right now, without running one.
   *
   * Measured through the same {@link measure} a run uses, so a card that reads
   * "12 条收件箱" and a run that ignores those twelve cannot disagree. The
   * aggregate answers stay for older readers; `tasks` is the same question asked
   * once per task, which is the only form a second task can be shown in.
   *
   * @returns the signals plus what the tree currently holds.
   */
  inspect(): MemoryState {
    const now = this.now()
    const stateDir = this.host.stateDirOf()
    const measured = this.measure(now, stateDir)
    const tasks = this.tasks().map((task): DreamTaskState => {
      const last = this.lastSuccess(dreamPaths(stateDir, localDate(now), task.id))
      return {
        id: task.id,
        title: task.title,
        dueReasons: task.due(this.factsOf(now, last, measured)),
        ...(last === undefined ? {} : { lastSuccessAt: last }),
      }
    })
    const lastSuccessAt = tasks.reduce<number | undefined>(
      (best, task) => (task.lastSuccessAt === undefined ? best : Math.max(best ?? 0, task.lastSuccessAt)),
      undefined,
    )
    return {
      inboxLines: measured.inboxLines,
      topics: countTopics(measured.paths.topics),
      ...(lastSuccessAt === undefined ? {} : { lastSuccessAt }),
      dueReasons: [...new Set(tasks.flatMap((task) => task.dueReasons))],
      tasks,
    }
  }

  /**
   * Everything a night decides on before any session log is read.
   *
   * The failure count is measured over the lookback floor rather than over one
   * task's window: it is a reason to *look*, and every task is entitled to the
   * same one.
   *
   * @param now - the instant being asked about.
   * @param stateDir - where the memory tree lives.
   * @returns the shared layout and the cheap signals.
   */
  private measure(now: number, stateDir: string): {
    paths: DreamPaths
    inboxLines: number
    failed: number
    lookbackSince: number
  } {
    const paths = dreamPaths(stateDir, localDate(now))
    const lookbackSince = now - this.config.lookbackDays * 86_400_000
    const inboxLines = countInbox(join(paths.root, 'inbox'))
    const failed = this.host.tickets(lookbackSince).filter((t) => t.reports.some((r) => r.kind === 'failed')).length
    return { paths, inboxLines, failed, lookbackSince }
  }

  /**
   * The signals one task is asked about.
   *
   * A bot that has never dreamed is not 'infinity days since', it is overdue —
   * collapsing the two would make the first run depend on `lookbackDays`
   * happening to exceed `idleDays`, which is a coincidence rather than a rule.
   *
   * @param now - the instant being asked about.
   * @param last - when this task last succeeded, if it ever has.
   * @param measured - what {@link measure} read this instant.
   * @returns what the task decides from.
   */
  private factsOf(
    now: number,
    last: number | undefined,
    measured: { inboxLines: number; failed: number },
  ): DreamFacts {
    return {
      at: now,
      inboxLines: measured.inboxLines,
      failedTickets: measured.failed,
      daysSince: last === undefined ? Number.POSITIVE_INFINITY : (now - last) / 86_400_000,
    }
  }

  /**
   * Run one night.
   *
   * `force` means "do not make me wait for a signal", never "make something
   * up": a task whose window holds nothing for it is still skipped.
   *
   * @param force - skip the signal check (a person asked for it).
   * @returns what happened, including the candidate text for the caller to read.
   */
  async run(force = false): Promise<DreamResult> {
    const now = this.now()
    const stateDir = this.host.stateDirOf()
    const date = localDate(now)
    const measured = this.measure(now, stateDir)

    const planned = this.tasks()
      .map((task) => {
        const paths = dreamPaths(stateDir, date, task.id)
        const last = this.lastSuccess(paths)
        return {
          task,
          paths,
          since: last ?? measured.lookbackSince,
          reasons: force ? ['人手动的'] : task.due(this.factsOf(now, last, measured)),
        }
      })
      .filter((entry) => entry.reasons.length > 0)

    if (planned.length === 0) {
      return { ran: false, reason: '没有值得做梦的信号', candidates: '', wrote: false, tasks: [] }
    }

    // One window for the whole night: every task reads the same events, and a
    // second collection would only be a chance for them to disagree about what
    // happened. The start is the earliest of the tasks that are running.
    const since = Math.min(...planned.map((entry) => entry.since))
    const window = await collectWindow({
      since,
      until: now,
      sessions: {
        sessionsSince: async () => [this.host.sessionIdOf()],
        eventsOf: async (id) => this.host.events(id, since, now),
      },
      tickets: { endedBetween: () => this.host.tickets(since) },
      owners: this.host.ownersOf(),
      maxEvents: this.config.maxEvents,
    })

    // A window with nothing in it is not a weak dream, it is no dream. Asking
    // the model to consolidate zero events gets a rule made up on the spot, and
    // an invented rule is one the next session would follow — the one failure
    // this whole split exists to prevent.
    if (window.events.length === 0 && window.tickets.length === 0) {
      return {
        ran: false,
        reason: this.host.logProblem?.() ?? '这段时间没有可读的东西',
        candidates: '',
        wrote: false,
        tasks: [],
      }
    }

    mkdirSync(measured.paths.topics, { recursive: true })
    const results: DreamTaskRun[] = []
    for (const entry of planned) {
      results.push(
        await this.runTask(entry.task, entry.paths, {
          stateDir,
          date,
          since,
          until: now,
          window,
          owners: this.host.ownersOf(),
          botName: this.host.botNameOf(),
          dir: entry.paths.dir,
        }),
      )
    }

    const ran = results.some((result) => result.ran)
    const applied = results.flatMap((result) => result.applied ?? [])
    const outputPath = results.find((result) => result.outputPath !== undefined)?.outputPath
    return {
      ran,
      ...(ran
        ? {}
        : { reason: results.map((result) => result.reason ?? '').filter((text) => text !== '').join('；') }),
      candidates: results
        .map((result) => result.candidates)
        .filter((text) => text.trim() !== '')
        .join('\n\n'),
      wrote: results.some((result) => result.wrote),
      ...(outputPath === undefined ? {} : { outputPath }),
      ...(applied.length === 0 ? {} : { applied }),
      events: window.events.length,
      tickets: window.tickets.length,
      tasks: results,
    }
  }

  /**
   * One task's turn: input, session, apply, marker.
   *
   * Everything that can fail here is that task's failure. A provider refusing
   * one session must not cost the other task its night, and a change set that
   * cannot be carried out leaves a changelog rather than a file nobody reads.
   *
   * @param task - what to run.
   * @param paths - where this task's files live.
   * @param ctx - the night, as every task sees it.
   * @returns what this task did.
   */
  private async runTask(task: DreamTask, paths: DreamPaths, ctx: DreamTaskContext): Promise<DreamTaskRun> {
    const input = task.input(ctx)
    if (input === undefined) {
      return { id: task.id, title: task.title, ran: false, reason: '这一轮没有它关心的事', candidates: '', wrote: false }
    }

    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.input, input, 'utf8')

    const budget = task.budget ?? {}
    try {
      await this.host.runAgent({
        prompt: task.prompt({ ...ctx, inputPath: paths.input, outputPath: paths.output }),
        maxTokens: budget.maxTokens ?? this.config.maxTokens,
        model: budget.model ?? this.config.model,
        ...(budget.agentPreset === undefined ? {} : { agentPreset: budget.agentPreset }),
      })
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error)
      return { id: task.id, title: task.title, ran: false, reason: '会话失败：' + reason, candidates: '', wrote: false }
    }

    const candidates = readText(paths.output)
    let applied: readonly AppliedChange[] = []
    try {
      applied = task.apply(candidates, ctx)
    } catch (error: unknown) {
      applied = [{ action: 'add', topic: task.id, ok: false, detail: error instanceof Error ? error.message : String(error) }]
    }
    if (applied.length > 0) writeFileSync(paths.changelog, renderChangelog(ctx.date, applied), 'utf8')

    // The marker moves only for a night that produced something, same rule as
    // before: a task that wrote "nothing this time" must not close itself out.
    if (candidates.trim() !== '') {
      mkdirSync(join(paths.marker, '..'), { recursive: true })
      writeFileSync(paths.marker, String(ctx.until), 'utf8')
    }
    return {
      id: task.id,
      title: task.title,
      ran: true,
      candidates,
      wrote: hasCandidates(candidates),
      outputPath: paths.output,
      ...(applied.length === 0 ? {} : { applied }),
    }
  }
}

/**
 * Read a host service right now.
 *
 * Never captured at mount: the loader provides services over several turns, and
 * a value read in `apply` freezes whatever happened to be there. The caller
 * asks again on every use, so a provider that arrives late is simply found late.
 *
 * @param ctx - the plugin context.
 * @param name - service name.
 * @returns the service, or undefined when this deployment never provides one.
 */
function hostService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (service: string, strict?: boolean) => unknown }).get
  // strict=false: absence is a deployment shape, not an error.
  return typeof getter === 'function' ? (getter.call(ctx, name, false) as T | undefined) : undefined
}

/**
 * Whether a change set holds changes rather than a "nothing this time" note.
 *
 * Matched on the heading the prompt asks for — read from the prompt itself, not
 * retyped here, because the two copies drift silently: the prompt was rewritten
 * to `## 变更` while this stayed on `## 候选`, and every dream that wrote two
 * topics still reported that it had written nothing.
 *
 * @param text - the change set.
 * @returns true when at least one change-block heading is present.
 */
export function hasCandidates(text: string): boolean {
  return new RegExp('^' + CHANGE_HEADING + '\\s', 'mu').test(text)
}

/** The host's session log, as this package reads it. */
interface SessionQuery {
  filterEvents(
    sessionId: string,
    filters: readonly { kind: 'time'; from?: number; to?: number }[],
  ): Promise<readonly { seq: number; time: number; type: string; text: string }[]>
}

/** The session API this package needs; structural so a test needs no agent. */
export interface DreamSessions {
  create(options: Record<string, unknown>): Promise<{
    agent: {
      session: unknown
      followup(input: { content: { type: 'text'; text: string }[]; source: { kind: 'user' } }): void
      whenIdle(): Promise<void>
    }
    dispose(): Promise<void>
  }>
}

/** What one dreaming session is opened with. */
export interface DreamSessionOptions {
  readonly sessions: DreamSessions
  /**
   * Resolved per use rather than captured.
   *
   * `apply` runs while the loader is still settling, and a provider that arrives
   * a moment later is invisible to a value read at mount time — the dream then
   * silences itself forever and reports "nothing to read".
   */
  readonly permissionPresets?: (() => { set(session: unknown, preset: string): void } | undefined) | undefined
  /** Where the memory tree lives; the session's cwd. */
  readonly stateDir: string
  /** Which assembly gives this session its tools. */
  readonly agentPreset: string
  /** The deployment's permission answer; blank leaves it to the host default. */
  readonly permissionPreset: string
  /** Names the session; absent when the host has no title service. Resolved per use. */
  readonly sessionTitle?: (() => { rename(session: unknown, title: string): void } | undefined) | undefined
  /** Provider and model for a session with no route of its own. */
  readonly route: object
}

/**
 * Open a session, hand it the prompt, wait for it, and close it again.
 *
 * Pulled out of `apply` so what a dream is *given* can be asserted without
 * standing up a plugin graph. The preset and the permission are exactly the two
 * things whose absence does not throw — a session without a preset simply comes
 * up with no file tools, asks where the read tool is, and answers the question
 * wrong.
 *
 * @param options - host seams and the assembly this session runs under.
 * @param call - the prompt, its token budget, and a model override.
 */
export async function runDreamSession(
  options: DreamSessionOptions,
  call: { readonly prompt: string; readonly maxTokens: number; readonly model: string },
): Promise<void> {
  const cut = call.model.indexOf('/')
  const chosen = cut < 0 ? options.route : { provider: call.model.slice(0, cut), model: call.model.slice(cut + 1) }
  const startedAt = Date.now()
  const handle = await options.sessions.create({
    sessionId: 'super110-dream-' + randomUUID(),
    agentOptions: { maxTokens: call.maxTokens, ...chosen },
    // A preset is what gives this session its tools. Without one it inherits the
    // deployment's default assembly — in a real profile a chat toolset with no
    // file reader at all.
    meta: { cwd: options.stateDir, agentPreset: options.agentPreset },
  })
  try {
    // A title is a label, not a precondition: a host without the service, or one
    // that refuses, must not cost the night's candidates.
    const titles = options.sessionTitle?.()
    if (titles !== undefined) {
      try {
        titles.rename(handle.agent.session, dreamTitle(startedAt))
      } catch {
        // The session keeps whatever name it was given; the dream still runs.
      }
    }
    // Same permission as the resident session, read from one place: a dream that
    // cannot write its own candidates file is a dream with nothing to show, and
    // a dream allowed more than the bot is a hole.
    const allowed = options.permissionPreset.trim()
    const permissions = options.permissionPresets?.()
    if (allowed !== '' && permissions !== undefined) {
      permissions.set(handle.agent.session, allowed)
    }
    // `whenIdle` is on the agent, not on the handle: the handle only owns
    // disposal. Calling it on the handle throws inside the tool, which is how
    // the first real dream died.
    handle.agent.followup({ content: [{ type: 'text', text: call.prompt }], source: { kind: 'user' } })
    await handle.agent.whenIdle()
  } finally {
    await handle.dispose()
  }
}

/** Lines waiting in the inbox, across every day file. */
function countInbox(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const name of readdirSync(dir)) total += countLines(join(dir, name))
  return total
}

/** Topic files on disk: what "how much does it remember" counts. */
function countTopics(dir: string): number {
  if (!existsSync(dir)) return 0
  return readdirSync(dir).filter((name) => name.endsWith('.md')).length
}

/**
 * Mount the engine and its one model-facing tool.
 * @param ctx - plugin context.
 * @param config - resolved configuration.
 */
/**
 * How the rail lists this package's fields.
 *
 * Two blocks: when a dream runs, and what one is allowed to spend. The model
 * answers the second question too — it is the same "what does a night cost"
 * decision, and a block holding one field under a heading that repeats the
 * field's own name is a heading that explains nothing.
 */
export const CONFIG_GROUPS: SettingsGroupClaim[] = [
  { row: 'super110-dreaming', title: '节奏', fields: ['auto', 'checkMinutes', 'idleDays', 'lookbackDays'] },
  { row: 'super110-dreaming', title: '预算', fields: ['maxEvents', 'maxTokens', 'model', 'agentPreset'] },
]

export function apply(ctx: Context, config: Config): void {
  // The rail entry is claimed unconditionally and before anything that can
  // fail: a package whose tools cannot mount still has settings a person can
  // edit, and a section claimed after an early return never appears.
  claimSettingsSection(ctx, {
    id: 'dreaming',
    title: '做梦',
    order: 14,
    entries: ['super110-dreaming'],
    groups: CONFIG_GROUPS,
  })

  try {
    mount(ctx, config)
  } catch (error) {
    // Dreaming is the side that may be unavailable (no seam, no session model);
    // the deployment keeps working and the log says why.
    console.warn('[dreaming] mount failed: ' + errorMessage(error))
  }
}

/** How the core publishes what dreaming needs. Kept structural so the plugin
 *  declares no dependency on core's internal types. */
type Super110Like = {
  modelRoute?(): { provider: string; model: string } | undefined
  readonly stateDir: string
  readonly owners: readonly string[]
  /** The Bot's own name; see core's `Config.botName`. */
  readonly botName: string
  /** The deployment's permission answer; absent on an older core. */
  readonly permissionPreset?: string
  readonly session: { readonly sessionId: string }
  useSuperAgent(hook: (agentCtx: Context) => void): () => void
  listTicketReports(id: string): readonly { kind: string; text: string; at: number }[]
  listTickets(): readonly {
    id: string
    goal: string
    status: string
    updatedAt: number
    ended?: { at: number; reason: string }
  }[]
}

/** Start the engine and put its one tool on the resident conversation. */
function mount(ctx: Context, config: Config): void {
  // Read through the services themselves rather than capturing a method: a
  // detached `useSuperAgent` loses `this` and throws inside the core, which
  // reads as "cannot read properties of undefined" in a package that looks
  // perfectly fine.
  const super110 = (ctx as unknown as {
    super110?: Super110Like & { useBots?(hook: (bot: Super110Like) => () => void): () => void }
  }).super110
  if (super110 === undefined) {
    console.warn('[dreaming] no super110 service; dreaming stays offline')
    return
  }
  if (super110.useBots === undefined) ctx.effect(() => mountBot(ctx, config, super110))
  else ctx.effect(() => super110.useBots!((bot) => mountBot(ctx, config, bot)))
}

function mountBot(ctx: Context, config: Config, super110: Super110Like): () => void {
  const agents = (ctx as unknown as { agents: DreamSessions }).agents

  // What a night does, published as one registry. A feature package declares
  // `inject = ['super110', 'dreamTasks']` and is activated only after this
  // exists, so registration order is the framework's problem rather than a
  // comment someone has to obey.
  const tasks = createTaskRegistry()
  ctx.effect(() => ctx.provide('dreamTasks', tasks))

  // Asked of the service every time rather than captured: the memory package
  // publishes its tree during its own `apply`, which may run after this one.
  const memoryTree = (): MemoryStore | undefined => (super110 as { memory?: MemoryStore }).memory
  const memoryRoot = join(super110.stateDir, 'memory')
  tasks.add(
    topicsTask({
      store: memoryTree,
      topicsDir: join(memoryRoot, 'topics'),
      tombstonesPath: join(memoryRoot, 'tombstones.md'),
      idleDays: config.idleDays,
    }),
  )
  // Read through `get` rather than declaring `sessionQuery` as a dependency: a
  // deployment without it can still mount this package, run a dream over
  // tickets alone, and say why the session log contributed nothing. Declaring
  // it would instead keep the whole plugin off the rails entry.
  const engine = new DreamEngine(
    {
      stateDirOf: () => super110.stateDir,
      memoryOf: memoryTree,
      sessionIdOf: () => super110.session.sessionId,
      ownersOf: () => super110.owners,
      botNameOf: () => super110.botName,
      logProblem: () => hostService<SessionQuery>(ctx, 'sessionQuery') === undefined
        ? '读不到会话日志：这个部署没有 sessionQuery 服务'
        : undefined,
      events: async (sessionId, since, until) => {
        const query = hostService<SessionQuery>(ctx, 'sessionQuery')
        if (query === undefined) return []
        const documents = await query.filterEvents(sessionId, [{ kind: 'time', from: since, to: until }])
        return documents.map((doc) => ({ seq: doc.seq, at: doc.time, type: doc.type, text: doc.text }))
      },
      tickets: (since) =>
        super110
          .listTickets()
          .filter((ticket) => ticket.status === 'ended' && ticket.updatedAt >= since)
          .map((ticket) => ({
            id: ticket.id,
            goal: ticket.goal,
            status: ticket.status,
            ...(ticket.ended === undefined ? {} : { endedReason: ticket.ended.reason }),
            reports: super110.listTicketReports(ticket.id),
          })),
      runAgent: (call) => runDreamSession(
        {
          sessions: agents,
          permissionPresets: () => hostService(ctx, 'permissionPresets'),
          sessionTitle: () => hostService(ctx, 'sessionTitle'),
          stateDir: super110.stateDir,
          // A task may run under its own assembly — an impression night needs
          // its reader, a rule night does not — and the package's preset stays
          // the default for the ones that say nothing.
          agentPreset: call.agentPreset ?? config.agentPreset,
          permissionPreset: super110.permissionPreset ?? '',
          // Read per dream, and per dream only: a fresh session has no log to
          // remember a model in, so without a route the driver throws "has no
          // provider/model" and the run returns an empty candidates file that
          // reads exactly like "nothing worth remembering".
          route: super110.modelRoute?.() ?? defaultRoute(ctx) ?? {},
        },
        call,
      ),
    },
    config,
    Date.now,
    () => tasks.list(),
  )

  // The panel's whole handle on this package: what a dream would find, and how
  // to start one. Published on the service the same way memory publishes its
  // store — a page reads it without knowing this package's file layout, and a
  // deployment without this plugin simply has no such property.
  Object.defineProperty(super110, 'dreaming', {
    value: {
      inspect: () => engine.inspect(),
      run: (force = false) => engine.run(force),
    },
    configurable: true,
    enumerable: false,
  })

  // The unattended clock, mounted here rather than in a package of its own:
  // "when does a dream happen" is this package's config, and a second owner of
  // that question would be a second answer to it.
  const stopAuto = config.auto ? startAutoDream(engine, config.checkMinutes) : undefined

  const stopAgent = super110.useSuperAgent((agentCtx: Context) => {
    agentCtx.tools.register(
      defineTool({
        name: 'super110_dream',
        description:
          '做一次梦：把这段时间的会话和票据过一遍，提炼成下次能照着做的规则，并直接改进记忆（新增 / 改写 / 退休三个动作，退休只摘索引不删文件）。整轮的变更记在 memory/dreams/<日期>/applied.md 里。主人说「该想想了」「整理一下记忆」时用它。返回里 wrote 是这次到底有没有写出变更：false 且 events 大于 0 说明梦跑了但没有可固化的东西，不是失败。',
        parameters: {
          force: { type: 'boolean', description: '可选。true 表示跳过信号检查直接做一次。' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args) {
          const result = await engine.run(args.force === true)
          return {
            ran: result.ran,
            reason: result.reason ?? '',
            // A run that read 198 events and wrote nothing and a night with
            // nothing to remember used to arrive as the same empty string, and
            // the only way to tell them apart was to go and stat the file.
            wrote: result.wrote,
            candidates: result.candidates,
            outputPath: result.outputPath ?? '',
            events: result.events ?? 0,
            tickets: result.tickets ?? 0,
          }
        },
      }),
    )
  })
  return () => {
    stopAuto?.()
    stopAgent()
    Reflect.deleteProperty(super110, 'dreaming')
  }
}

// A description is the field's *name* in the settings rail and the comment is
// the line under it. A name that is itself a sentence sets the label as wide as
// the sentence and leaves the line below it empty, which is the one thing the
// two-field split exists to avoid — see @super110/core's Config.
export const Config: Schema<Config> = Schema.object({
  idleDays: Schema.natural().min(1).description('间隔').comment('距上次成功做梦多少天算该做了').default(3),
  lookbackDays: Schema.natural().min(1).description('首次回溯').comment('还没做过梦时往前看几天').default(3),
  maxEvents: Schema.natural().min(1).description('读取上限').comment('一次做梦最多读几条事件，超出取最近的').default(400),
  maxTokens: Schema.natural().min(1).description('输出上限').comment('做梦会话一次能写多少 token').default(12_000),
  model: Schema.string().description('模型').comment('写成 provider/model，留空用部署默认').default(''),
  agentPreset: Schema.string()
    .description('预设')
    .comment('做梦会话挂哪套工具，默认那套只有读写文件')
    .default('super110-dreamer'),
  auto: Schema.boolean()
    .description('自动')
    .comment('没人叫它的时候自己做梦，一天最多一次')
    .default(true),
  checkMinutes: Schema.natural()
    .description('检查间隔')
    .comment('每隔多少分钟看一眼该不该做梦；已经有梦的一夜不再做')
    .default(60),
})
