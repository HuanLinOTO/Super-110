/**
 * What a speculative worker is told, and how its answer is read.
 *
 * The whole point of this package is that most runs produce nothing. So the
 * task states the exit condition first — "if there is no real problem, say so
 * and stop" — because a worker that does not know it is allowed to conclude
 * nothing will pick the most interesting sentence in the window and build a
 * report around it.
 *
 * @module @super110/speculative/task
 */

import { headline, type AmbientLine } from './window.ts'

/** How a run ended, as the caller reads it. */
export interface Verdict {
  /** Whether there is something a person should hear. */
  readonly worth: boolean
  /** What to tell Super, when there is. */
  readonly text: string
}

/** The word a worker uses to say "nothing here". */
const NOTHING = '不值得说'
/** The word a worker uses to say "there is something". */
const SOMETHING = '值得说'

export interface TaskInput {
  /** Where the conversation is, as `platform channel:channelId`. */
  readonly where: string
  readonly lines: readonly AmbientLine[]
  /** Hard ceiling on characters of conversation, so one long paste cannot own it. */
  readonly maxChars: number
}

/**
 * Build the task a speculative worker receives.
 *
 * @param input - the conversation and its budget.
 * @returns the task text.
 */
export function renderSpeculationTask(input: TaskInput): string {
  const transcript: string[] = []
  let used = 0
  for (const line of input.lines) {
    const row = line.sender + '：' + line.text.replace(/\s+/g, ' ').trim()
    if (used + row.length > input.maxChars) break
    transcript.push(row)
    used += row.length
  }

  return [
    '【这是没人叫你的场合】',
    '下面是群里最近几句话。没有人 @ 你，也没有人在等你回话。',
    '',
    '【先判断要不要管】',
    '如果这些记录里**没有一个真实的、可核实的问题**（只是闲聊、抱怨天气、发图、互相打趣），',
    '就只回一行：' + NOTHING,
    '不要为了显得有用去挑一句话把它说成问题。这种情况是绝大多数。',
    '',
    '【如果要管】',
    '查清楚到能给出一个可执行的说法的程度——能复现就复现，能查到出处就查到出处，',
    '能在工作区里试就试一下。查不出来也要如实说查不出来。',
    '',
    '【怎么回报】',
    '第一行只写：' + SOMETHING,
    '然后最多 5 行：问题是什么、你查到了什么、下一步该做什么。',
    '不要写过程，不要打招呼，不要 Markdown 标题，不要复述这段任务。',
    '',
    '【这是哪里】',
    input.where,
    '',
    '【最近几句】',
    ...transcript,
  ].join('\n')
}

/**
 * Read a worker's answer.
 *
 * The first line is the entire contract: a run that concluded nothing is
 * discarded without a second look, because "I could not find anything but here
 * are some thoughts" is exactly the noise this package exists not to produce.
 *
 * @param output - the worker's settled output.
 * @returns whether it is worth telling a person, and what to tell them.
 */
export function verdictOf(output: string): Verdict {
  const lines = output.replace(/\r\n/g, '\n').split('\n').map((line) => line.trim())
  const first = lines.find((line) => line !== '') ?? ''
  if (!first.includes(SOMETHING)) return { worth: false, text: '' }
  const rest = lines.filter((line, index) => line !== '' && index > lines.indexOf(first)).join('\n')
  return { worth: rest !== '', text: rest }
}

/**
 * The notice Super receives.
 *
 * Phrased as a colleague's aside rather than a ticket: nobody asked for this,
 * so it must be cheap to ignore and easy to act on.
 *
 * @param input - where it happened and what was found.
 * @returns the notice text.
 */
export function renderNotice(input: { where: string; trigger: string; finding: string }): string {
  return [
    '<notice>你没在的时候，' + input.where + ' 那边' + input.trigger + '，我提前看了一眼：',
    input.finding,
    '',
    '要回就在那个会话里回；不值得说就当没看见，没人等你。</notice>',
  ].join('\n')
}

/** A one-line account of a window, for the transcript row and the log. */
export function summarize(lines: readonly AmbientLine[]): string {
  const last = lines.at(-1)
  return last === undefined ? '' : lines.length + ' 条，最后一句「' + headline(last.text) + '」'
}
