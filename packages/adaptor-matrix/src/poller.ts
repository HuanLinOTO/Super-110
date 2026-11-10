/**
 * The receiving half: one long-poll `/sync` loop, and the `next_batch` token
 * that makes a restart replay nothing.
 *
 * Matrix has no push without a public endpoint either, so a bot asks for its
 * events and the homeserver holds the request open until somebody speaks. That is
 * long polling — push latency without the address — and it is why this adapter
 * runs behind any NAT.
 *
 * @module @super110/adaptor-matrix/poller
 */

import { MatrixError, type MatrixApi } from './api.ts'
import type { MatrixSyncResponse } from './wire.ts'

/** What a sync answer means to the caller. */
export type SyncPhase =
  /** The first answer: room state only. Its timeline is history, not a request. */
  | 'initial'
  /** A later answer: everything in it happened while we were listening. */
  | 'live'

export interface MatrixPollerOptions {
  readonly api: MatrixApi
  /** How long the homeserver may hold one `/sync` open. */
  readonly pollTimeoutMs: number
  /** How long to wait before asking again after a failure. */
  readonly reconnectDelayMs: number
  /** Handed every answer in order, before the stream position moves past it. */
  readonly onSync: (response: MatrixSyncResponse, phase: SyncPhase) => Promise<void>
  readonly onError: (error: unknown) => void
}

export class MatrixPoller {
  /**
   * The stream position the next request must carry.
   *
   * Advanced only after an answer has been handed over, so a crash in between
   * asks for that window again — and the core drops the repeat by `eventId`
   * rather than answering twice.
   */
  private since = ''
  private readonly aborted = new AbortController()
  private loop: Promise<void> | undefined

  constructor(private readonly options: MatrixPollerOptions) {}

  /**
   * Start polling, once the backlog has been stepped over.
   *
   * Resolves when the source is actually listening. A bot coming back after an
   * hour should not answer an hour of questions nobody is waiting for any more:
   * those people have moved on, and a burst of late replies reads as a
   * malfunction. What was said while nothing was listening is given up — but the
   * rooms and their names are still learned, because that is state, not traffic.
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

  /** The stream position the next request will carry, for diagnostics. */
  get nextBatch(): string {
    return this.since
  }

  private async run(): Promise<void> {
    while (!this.aborted.signal.aborted) {
      try {
        const response = await this.options.api.sync(this.since, this.options.pollTimeoutMs)
        if (this.aborted.signal.aborted) return
        await this.options.onSync(response, 'live')
        this.since = response.next_batch ?? this.since
      } catch (error) {
        if (this.aborted.signal.aborted) return
        this.options.onError(error)
        const asked = error instanceof MatrixError ? error.retryAfterMs : undefined
        await this.wait(asked ?? this.options.reconnectDelayMs)
      }
    }
  }

  /**
   * Take one immediate snapshot and stop there.
   *
   * Its `next_batch` becomes the starting position, so the loop only ever sees
   * what happens from now on.
   *
   * A failure here is not fatal: the loop then starts from nothing and answers
   * what the snapshot held, which is what a bot that has never run before does
   * anyway.
   */
  private async skipBacklog(): Promise<void> {
    try {
      const response = await this.options.api.sync('', 0)
      await this.options.onSync(response, 'initial')
      this.since = response.next_batch ?? ''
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
