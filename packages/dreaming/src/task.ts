/**
 * The things a night can do, and the seam a package registers one through.
 *
 * A dream used to be one fixed pipeline: measure, collect, one prompt, one
 * session, one change set. That made every new thing the bot should learn at
 * night a rewrite of the pipeline — the second job would have been a second
 * copy of the loop with its own marker and its own prompt spliced in.
 *
 * A task is therefore the unit of nightly work: it says when it is worth
 * running (cheaply, before any session log is read), what it wants to read,
 * what it tells the model, and how it lands what the model wrote. The engine
 * owns everything else — the window is collected once for the whole night, each
 * task gets its own session and its own marker, and one task's failure is not
 * another task's failure.
 *
 * @module @super110/dreaming/task
 */

import type { MemoryStore } from '@super110/memory'
import { applyChanges, parseChanges, type AppliedChange } from './apply.ts'
import { renderWindow, type DreamWindow } from './collect.ts'
import { renderDreamPrompt } from './prompt.ts'

/**
 * What every task is told before it decides anything.
 *
 * These are the signals that cost nothing to measure: a session log read is the
 * expensive half of a dream, and a task that can rule itself out from the
 * inbox count alone saves the whole thing.
 */
export interface DreamFacts {
  /** The instant being asked about. */
  readonly at: number
  /** Lines waiting in the inbox, across every day file. */
  readonly inboxLines: number
  /** Tickets that ended in failure inside the lookback window. */
  readonly failedTickets: number
  /** Days since this task last finished; `Infinity` when it never has. */
  readonly daysSince: number
}

/** Everything a task may look at once the window exists. */
export interface DreamTaskContext {
  readonly stateDir: string
  /** Local calendar date, `YYYY-MM-DD`. */
  readonly date: string
  readonly since: number
  readonly until: number
  /** Collected once per night and handed to every task that runs. */
  readonly window: DreamWindow
  readonly owners: readonly string[]
  /** What the bot calls itself; a task's prompt speaks as the same character. */
  readonly botName: string
  /** This task's own folder: `<memory>/dreams/<date>/<id>/`. */
  readonly dir: string
}

/** What a task's prompt may point at: its own two files. */
export interface DreamTaskPromptContext extends DreamTaskContext {
  readonly inputPath: string
  readonly outputPath: string
}

/**
 * A task's own spending, when it differs from the package's.
 *
 * Separate from {@link DreamTask} itself so a task that is happy with the
 * night's budget says nothing at all.
 */
export interface DreamTaskBudget {
  readonly maxTokens?: number
  /** `provider/model`; empty inherits the deployment's route. */
  readonly model?: string
  /** Agent preset that assembles the session; empty inherits the package's. */
  readonly agentPreset?: string
}

/**
 * One thing a night can do.
 *
 * `input` returning `undefined` is not an error: it is a task that looked at
 * the window and found nothing of its own, and the night moves on. `apply`
 * returns one result per change it attempted, so a partially refused change set
 * says which part was refused instead of failing as a whole.
 */
export interface DreamTask {
  /** Stable id: names the folder, the marker and the log line. */
  readonly id: string
  /** What a log line calls it. */
  readonly title: string
  /**
   * Why this task is worth running tonight, or nothing at all.
   *
   * Called before any session log is read, so it must not reach through the
   * host. Returning an empty array is the common answer.
   */
  due(facts: DreamFacts): readonly string[]
  /**
   * Render the input file, or `undefined` when the window holds nothing for
   * this task.
   */
  input(ctx: DreamTaskContext): string | undefined
  /** The instruction handed to this task's session. */
  prompt(ctx: DreamTaskPromptContext): string
  /** Land what the session wrote, and report what happened to each change. */
  apply(text: string, ctx: DreamTaskContext): readonly AppliedChange[]
  readonly budget?: DreamTaskBudget
}

/** The seam a feature package registers its nightly work through. */
export interface DreamTaskRegistry {
  /** Add one task; the disposer takes it out again (plugin reload). */
  add(task: DreamTask): () => void
  /** Tasks in registration order: the order a night runs them in. */
  list(): readonly DreamTask[]
}

/**
 * Build a registry.
 *
 * Two tasks with one id is a bug rather than a policy question — they would
 * share a folder and a marker, and the later one would silently read the
 * earlier one's output — so it throws at registration, where the culprit is
 * one stack frame away.
 *
 * @returns an empty registry.
 */
export function createTaskRegistry(): DreamTaskRegistry {
  const tasks: DreamTask[] = []
  return {
    add(task) {
      if (tasks.some((entry) => entry.id === task.id)) {
        throw new Error('做梦任务 ' + task.id + ' 已经注册过了')
      }
      tasks.push(task)
      return () => {
        const index = tasks.indexOf(task)
        if (index >= 0) tasks.splice(index, 1)
      }
    },
    list() {
      return [...tasks]
    },
  }
}

/** Why a dream is due, or nothing at all. */
export interface DreamSignals {
  readonly inboxLines: number
  readonly failedTickets: number
  readonly daysSince: number
}

/**
 * Decide whether a dream is worth running.
 *
 * All three signals are reasons to look, not orders to write: the run still
 * has to pass its own gate before anything reaches long-term memory.
 *
 * @param signals - what the caller measured.
 * @param minInbox - inbox lines that make a run worthwhile.
 * @param idleDays - days that make a run worthwhile on their own.
 * @returns the reasons, or an empty array when nothing is due.
 */
export function dueReasons(signals: DreamSignals, minInbox: number, idleDays: number): string[] {
  const reasons: string[] = []
  if (signals.inboxLines >= minInbox) reasons.push(signals.inboxLines + ' 条收件箱')
  if (signals.failedTickets > 0) reasons.push(signals.failedTickets + ' 张失败的票据')
  if (signals.daysSince >= idleDays) {
    // A bot that never dreamed is not "infinity days since"; that is arithmetic
    // leaking into a sentence a person reads.
    reasons.push(
      Number.isFinite(signals.daysSince)
        ? '距上次做梦 ' + Math.floor(signals.daysSince) + ' 天'
        : '还没做过梦',
    )
  }
  return reasons
}

/** What the built-in task needs from the package that mounts it. */
export interface TopicsTaskOptions {
  /** The memory tree; absent in a profile that mounted dreaming without memory. */
  readonly store: () => MemoryStore | undefined
  /** Where the live topic files sit, so a dream can see what it already knows. */
  readonly topicsDir: string
  readonly tombstonesPath: string
  /** Days since the last topics dream before the quiet clock alone is enough. */
  readonly idleDays: number
}

/**
 * The built-in task: turn the window into trigger-conditioned rules.
 *
 * This is the pipeline that existed before tasks did, moved behind the seam
 * unchanged — same prompt, same change set, same apply. It stays inside this
 * package because it is what a dream *is*; everything else a night might do
 * arrives from the package that owns that knowledge.
 *
 * @param options - the memory tree and its layout.
 * @returns the task the engine runs first.
 */
export function topicsTask(options: TopicsTaskOptions): DreamTask {
  return {
    id: 'topics',
    title: '规则巩固',
    due(facts) {
      return dueReasons(
        { inboxLines: facts.inboxLines, failedTickets: facts.failedTickets, daysSince: facts.daysSince },
        1,
        options.idleDays,
      )
    },
    input(ctx) {
      // A window with nothing in it is not a weak dream, it is no dream. Asking
      // the model to consolidate zero events gets a rule made up on the spot.
      if (ctx.window.events.length === 0 && ctx.window.tickets.length === 0) return undefined
      return renderWindow(ctx.window)
    },
    prompt(ctx) {
      return renderDreamPrompt({
        inputPath: ctx.inputPath,
        outputPath: ctx.outputPath,
        topicsDir: options.topicsDir,
        tombstonesPath: options.tombstonesPath,
        date: ctx.date,
        owners: ctx.owners,
        botName: ctx.botName,
      })
    },
    apply(text, ctx) {
      const store = options.store()
      // A dream with no memory tree to write into leaves its proposals on disk
      // and says so: that is the old behaviour, and it is better than pretending
      // the night produced something durable.
      if (store === undefined) return []
      const changes = parseChanges(text)
      if (changes.length === 0) return []
      return applyChanges(changes, { store, lastSeen: ctx.date })
    },
  }
}
