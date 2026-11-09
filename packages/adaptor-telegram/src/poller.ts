/**
 * The polling half: one long-poll loop, and the offset that makes a restart
 * replay nothing.
 *
 * Telegram has no server push without a public HTTPS endpoint, so a bot asks for
 * its messages and the platform holds the request open until somebody speaks.
 * That is long polling — webhook latency without the address — and it is why
 * this adapter can run behind any NAT.
 *
 * @module @super110/adaptor-telegram/poller
 */

import { TelegramError, type TelegramApi } from './api.ts'
import type { TelegramUpdate } from './wire.ts'

export interface TelegramPollerOptions {
  readonly api: TelegramApi
  /** Seconds the platform may hold one call open. */
  readonly pollTimeoutSec: number
  /** How long to wait before asking again after a failure. */
  readonly reconnectDelayMs: number
  /** How long one ordinary request may take; the backlog probe is one of those. */
  readonly requestTimeoutMs: number
  /** Handed one update at a time, in the order the platform reported them. */
  readonly onUpdate: (update: TelegramUpdate) => Promise<void>
  readonly onError: (error: unknown) => void
}

/** How long a single `getUpdates` request may take, on top of what the platform holds. */
const POLL_GRACE_MS = 5000

export class TelegramPoller {
  /**
   * The id the next answer must start after.
   *
   * Telegram deletes an update once an offset covers it, so this is the only
   * thing standing between a crash and a second answer to the same message — and
   * it is exactly why it is advanced after the update has been handed over.
   */
  private offset = 0
  private readonly aborted = new AbortController()
  private loop: Promise<void> | undefined

  constructor(private readonly options: TelegramPollerOptions) {}

  /**
   * Start polling, once the backlog has been stepped over.
   *
   * Resolves when the source is actually listening. A bot coming back after an
   * hour should not answer an hour of questions nobody is waiting for any more:
   * those people have moved on, and a burst of late replies reads as a
   * malfunction. What was said while nothing was listening is given up.
   */
  async start(): Promise<void> {
    if (this.loop !== undefined) return
    await this.skipBacklog()
    if (this.aborted.signal.aborted) return
    this.loop = this.run()
  }

  /** Ask the loop to end and wait for it. Idempotent. */
  async stop(): Promise<void> {
    this.aborted.abort()
    await this.loop?.catch(() => undefined)
    this.loop = undefined
  }

  /** The offset the next request will carry, for diagnostics. */
  get nextOffset(): number {
    return this.offset
  }

  private async run(): Promise<void> {
    while (!this.aborted.signal.aborted) {
      try {
        const updates = await this.options.api.call<readonly TelegramUpdate[]>(
          'getUpdates',
          { offset: this.offset, timeout: this.options.pollTimeoutSec, limit: 100, allowed_updates: ['message'] },
          this.options.pollTimeoutSec * 1000 + POLL_GRACE_MS,
        )
        for (const update of updates) {
          if (this.aborted.signal.aborted) return
          await this.options.onUpdate(update)
          // Advanced only now: a crash in between had rather see the message
          // twice than never.
          this.offset = update.update_id + 1
        }
      } catch (error) {
        if (this.aborted.signal.aborted) return
        this.options.onError(error)
        const asked = error instanceof TelegramError ? error.retryAfterMs : undefined
        await this.wait(asked ?? this.options.reconnectDelayMs)
      }
    }
  }

  /**
   * Move the offset past everything already queued.
   *
   * A failure here is not fatal: the loop then starts from zero and answers what
   * it finds, which is what a bot that has never run before does anyway.
   */
  private async skipBacklog(): Promise<void> {
    try {
      const [latest] = await this.options.api.call<readonly TelegramUpdate[]>(
        'getUpdates',
        { offset: -1, limit: 1, timeout: 0 },
        this.options.requestTimeoutMs,
      )
      if (latest !== undefined) this.offset = latest.update_id + 1
    } catch (error) {
      this.options.onError(error)
    }
  }

  /** Sleep, but wake immediately when the loop is told to stop. */
  private wait(ms: number): Promise<void> {
    if (this.aborted.signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const signal = this.aborted.signal
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}
