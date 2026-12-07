/**
 * Speculative work: act before anyone asks, and stay quiet when it turns out to
 * be nothing.
 *
 * The gap this fills is the one the four traits leave open. "连续 / 高效 / 持久"
 * are all properties of how the bot answers; "主动" is a property of whether it
 * answers at all without being addressed — and until this package, the answer
 * was a flat no: the gate drops ambient traffic and nothing ever looked at it
 * again.
 *
 * The shape is the cheap-filter / expensive-worker split every event-driven
 * system converges on. A program decides which conversations are *about*
 * something (`dueReason`); one worker then reads the window and decides whether
 * there is a real problem, and is explicitly allowed — expected — to conclude
 * there is not. Only a "worth saying" verdict reaches Super, and even then it is
 * an aside rather than a reply: `hold` hands it over, and the deployment decides
 * whether that interrupts a conversation or waits for the next turn — the person
 * still decides whether it was worth answering.
 *
 * Nothing here lands on the ticket board. A guess that took a slot could starve
 * a request somebody actually made, and a guess on the board would read as work
 * that was asked for.
 *
 * @module @super110/speculative
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { claimSettingsSection, threadKey, type Orchestrator, type SettingsGroupClaim, type Trigger } from '@super110/core'
import { renderNotice, renderSpeculationTask, summarize, verdictOf } from './task.ts'
import { AmbientWindows, dueReason, type WindowPolicy } from './window.ts'
import { errorMessage } from '@super110/core'

export * from './task.ts'
export * from './window.ts'

export const name = 'super110-speculative'

/** Needs the resident session to spawn a worker under, and the observation seam. */
export const inject = ['super110']

export interface Config {
  /** Lines a conversation needs before it counts as "about something". */
  minMessages: number
  /** How far back a line stays in the window. */
  windowMs: number
  /** How long one conversation is left alone after a run, successful or not. */
  cooldownMs: number
  /** Runs allowed per hour across every conversation. */
  hourlyBudget: number
  /** Characters of conversation one worker may see. */
  maxWindowChars: number
}

export const Config: Schema<Config> = Schema.object({
  minMessages: Schema.natural()
    .min(2)
    .max(20)
    .description('开口门槛')
    .comment('一个会话攒够几条才值得看一眼')
    .default(4),
  windowMs: Schema.natural()
    .min(60_000)
    .description('窗口时长')
    .comment('只看最近这么久的消息（毫秒）')
    .default(900_000),
  cooldownMs: Schema.natural()
    .min(60_000)
    .description('冷却')
    .comment('同一个会话两次投机之间至少隔多久（毫秒）')
    .default(1_800_000),
  hourlyBudget: Schema.natural()
    .max(60)
    .description('每小时上限')
    .comment('所有会话加起来一小时最多投几次机；0 表示关掉')
    .default(4),
  maxWindowChars: Schema.natural()
    .min(200)
    .description('窗口字数')
    .comment('一次最多把多少字交给工人')
    .default(4_000),
})

const CONFIG_GROUPS: SettingsGroupClaim[] = [
  {
    row: 'super110-speculative',
    title: '投机',
    fields: ['minMessages', 'windowMs', 'cooldownMs', 'hourlyBudget', 'maxWindowChars'],
  },
]

/** Sliding allowance: runs inside the last hour, reset lazily. */
class Budget {
  private readonly stamps: number[] = []

  constructor(private readonly limit: number) {}

  /** Whether one more run fits, given the clock. */
  available(now: number): boolean {
    if (this.limit <= 0) return false
    this.prune(now)
    return this.stamps.length < this.limit
  }

  /** Record a run. */
  spend(now: number): void {
    this.stamps.push(now)
  }

  private prune(now: number): void {
    while (this.stamps.length > 0 && now - (this.stamps[0] ?? 0) > 3_600_000) this.stamps.shift()
  }
}

export function apply(ctx: Context, config: Config): void {
  claimSettingsSection(ctx, {
    id: 'speculative',
    title: '投机',
    order: 13,
    entries: ['super110-speculative'],
    groups: CONFIG_GROUPS,
  })

  const core = ctx.super110
  ctx.effect(() => typeof core.useBots === 'function'
    ? core.useBots((bot) => watch(bot, config))
    : watch(core, config))
}

type SpeculationBot = Pick<Orchestrator, 'observe' | 'spawnDetached' | 'hold'>

function watch(core: SpeculationBot, config: Config): () => void {
  const windows = new AmbientWindows()
  const lastRunAt = new Map<string, number>()
  const budget = new Budget(config.hourlyBudget)
  const policy: WindowPolicy = { minMessages: config.minMessages, windowMs: config.windowMs }
  /** Runs in flight, so one conversation cannot start two. */
  const running = new Set<string>()

  const stop = core.observe((trigger: Trigger, outcome) => {
    // Ambience is the whole input. Anything the gate woke for is somebody
    // else's conversation — Super's or a worker's — and guessing on top of it
    // would be a second voice answering the same message.
    if (outcome !== 'dropped-ambient') return
    if (trigger.origin !== 'person') return
    const text = trigger.text.trim()
    if (text === '') return

    const key = threadKey(trigger.thread)
    const now = Date.now()
    const lines = windows.add(key, { sender: trigger.sender.name + '(' + trigger.sender.id + ')', text, at: now }, now, policy)
    const reason = dueReason(lines, policy)
    if (reason === undefined) return

    if (running.has(key)) return
    if (now - (lastRunAt.get(key) ?? 0) < config.cooldownMs) return
    if (!budget.available(now)) {
      // Said once per window rather than per message: a bot that logs this on
      // every line of a busy group is a bot whose log nobody reads.
      lastRunAt.set(key, now)
      return
    }

    budget.spend(now)
    lastRunAt.set(key, now)
    running.add(key)
    windows.clear(key)

    void speculate({
      core,
      key,
      where: trigger.thread.channelName ?? trigger.thread.channel + ' ' + trigger.thread.channelId,
      thread: trigger.thread,
      lines,
      reason,
      maxChars: config.maxWindowChars,
    }).finally(() => {
      running.delete(key)
    })
  })

  // Said out loud because a silent observer is indistinguishable from one that
  // failed to mount: this package does nothing at all until a conversation goes
  // wrong in public, and "it did nothing" is the normal state.
  console.log(
    '[speculative] watching for conversations worth joining（每小时最多 ' +
      String(config.hourlyBudget) + ' 次，一个会话至少 ' + String(config.minMessages) + ' 条）',
  )
  return stop
}

interface SpeculationInput {
  readonly core: SpeculationBot
  readonly key: string
  readonly where: string
  /** The conversation the window came from, so a held aside knows where it belongs. */
  readonly thread: Trigger['thread']
  readonly lines: readonly import('./window.ts').AmbientLine[]
  readonly reason: string
  readonly maxChars: number
}

/**
 * Spend one worker on one conversation.
 *
 * Failures are logged and dropped: a speculation that could not run is not an
 * incident, it is the normal fate of a guess.
 *
 * @param input - the conversation and why it was picked.
 */
async function speculate(input: SpeculationInput): Promise<void> {
  const task = renderSpeculationTask({ where: input.where, lines: input.lines, maxChars: input.maxChars })
  let result: { ok: boolean; output: string; reason?: string }
  try {
    result = await input.core.spawnDetached({ label: '投机：' + input.where, task })
  } catch (error: unknown) {
    console.warn('[speculative] worker failed to start: ' + errorMessage(error))
    return
  }

  if (!result.ok) {
    console.warn('[speculative] worker stopped: ' + (result.reason ?? 'no output'))
    return
  }

  const verdict = verdictOf(result.output)
  if (!verdict.worth) {
    console.log('[speculative] nothing worth saying in ' + input.key + '（' + summarize(input.lines) + '）')
    return
  }

  input.core.hold(
    renderNotice({ where: input.where, trigger: input.reason, finding: verdict.text }),
    '投机：' + input.where,
    input.thread,
  )
}
