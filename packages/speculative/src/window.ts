/**
 * What a conversation said when nobody was talking to the bot.
 *
 * A speculation starts from traffic the gate threw away: ambient messages wake
 * nothing, and that is right — but "nothing woke" and "nothing happened" are
 * different facts. This keeps the last few of them per conversation so that a
 * run of them can be looked at as a whole.
 *
 * Bounded on both axes for the same reason every ring in this project is: a bot
 * that runs for months must not accumulate a growing map of everything it
 * overheard.
 *
 * @module @super110/speculative/window
 */

/** One overheard line, flattened for a prompt. */
export interface AmbientLine {
  /** Display name and id, as `昵称(uid)`. */
  readonly sender: string
  readonly text: string
  readonly at: number
}

/** What a window keeps, and when a window is worth a second look. */
export interface WindowPolicy {
  /** Lines needed before the conversation counts as "about something". */
  readonly minMessages: number
  /** How far back a line stays in the window. */
  readonly windowMs: number
}

/**
 * Words that make a conversation worth a worker's time.
 *
 * Deliberately coarse. This is the fast path — the cheap deterministic filter
 * that keeps "早安" and "哈哈哈" away from a model — and the judgement about
 * whether the problem is real belongs to the worker, which can read the whole
 * window. A filter that tried to be clever here would be a second, worse model.
 */
const SIGNAL = /报错|错误|异常|崩|挂了|白屏|失败|超时|不通|连不上|没有反应|为什么|怎么办|怎么弄|是不是|好像|有问题|bug|error|exception|fail|crash|timeout|why/iu

/** How many lines one conversation may hold, whatever the time window says. */
const MAX_LINES = 12

export class AmbientWindows {
  private readonly byThread = new Map<string, AmbientLine[]>()

  /**
   * File one line and return what the conversation looks like now.
   *
   * @param key - thread key.
   * @param line - the message, already flattened.
   * @param now - clock injection point.
   * @param policy - the window's size and age limits.
   * @returns the lines still inside the window, oldest first.
   */
  add(key: string, line: AmbientLine, now: number, policy: WindowPolicy): readonly AmbientLine[] {
    const fresh = (this.byThread.get(key) ?? []).filter((entry) => now - entry.at <= policy.windowMs)
    fresh.push(line)
    const kept = fresh.slice(-MAX_LINES)
    this.byThread.set(key, kept)
    return kept
  }

  /** What this conversation has said recently, without adding anything. */
  peek(key: string, now: number, policy: WindowPolicy): readonly AmbientLine[] {
    return (this.byThread.get(key) ?? []).filter((entry) => now - entry.at <= policy.windowMs)
  }

  /** Forget one conversation, after a run or when it goes quiet. */
  clear(key: string): void {
    this.byThread.delete(key)
  }

  /** Conversations currently holding anything. */
  get size(): number {
    return this.byThread.size
  }
}

/**
 * Whether these lines are worth one worker's attention.
 *
 * Two conditions, both deliberately weak: enough of them to be a conversation
 * rather than an aside, and at least one of them shaped like a problem. The
 * second is what keeps a chatty group from buying a worker every four messages.
 *
 * @param lines - the window.
 * @param policy - the message floor.
 * @returns why it is worth looking, or undefined.
 */
export function dueReason(lines: readonly AmbientLine[], policy: WindowPolicy): string | undefined {
  if (lines.length < policy.minMessages) return undefined
  const hit = lines.find((line) => SIGNAL.test(line.text))
  if (hit === undefined) return undefined
  return '有人在说「' + headline(hit.text) + '」'
}

/**
 * The first few characters of a line, for a log entry.
 *
 * @param text - one message.
 * @returns at most 24 characters, on one line.
 */
export function headline(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  return chars.length <= 24 ? flat : chars.slice(0, 24).join('') + '…'
}
