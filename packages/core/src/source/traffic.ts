/**
 * Messages per minute, over a sliding window.
 *
 * A counter that reset on the minute would keep claiming "12/min" for up to a
 * minute after the traffic stopped. The window slides, so the number falls as
 * the conversation does.
 *
 * Lives in the core rather than in each adapter because every source reports the
 * same two numbers, and two implementations of "per minute" would eventually
 * disagree about what a minute is.
 *
 * @module @super110/core/source/traffic
 */

/** How far back a rate is measured. */
const TRAFFIC_WINDOW_MS = 60_000

export class RecentTraffic {
  private readonly stamps: number[] = []

  /** Record one message, now or at a given time. */
  hit(now: number = Date.now()): void {
    this.stamps.push(now)
  }

  /** How many landed inside the window. */
  perMinute(now: number = Date.now()): number {
    const cutoff = now - TRAFFIC_WINDOW_MS
    while (this.stamps.length > 0 && this.stamps[0] !== undefined && this.stamps[0] < cutoff) this.stamps.shift()
    return this.stamps.length
  }
}
