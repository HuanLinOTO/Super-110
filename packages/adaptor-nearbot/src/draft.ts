/** The shortest spacing between two reply previews of one command. */
export const DRAFT_INTERVAL_MS = 150

/**
 * Paces the reply previews of one command.
 *
 * Every preview carries the whole text so far, so only the newest one is worth
 * sending: intermediate ones are dropped, at most one request is in flight,
 * and the last text pushed always goes out once the interval has passed.
 */
export class DraftPacer {
  private latest: string | undefined
  private sentAt = Number.NEGATIVE_INFINITY
  private timer: ReturnType<typeof setTimeout> | undefined
  private sending = false
  private closed = false

  /**
   * @param send - delivers one preview; must settle without rejecting.
   * @param interval - the shortest spacing between two sends.
   */
  constructor(private readonly send: (body: string) => Promise<void>, private readonly interval = DRAFT_INTERVAL_MS) {}

  /** Offer the newest text. */
  push(body: string): void {
    if (this.closed) return
    this.latest = body
    this.pump()
  }

  /** Drop anything not yet sent and accept nothing more. */
  close(): void {
    this.closed = true
    this.latest = undefined
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  private pump(): void {
    if (this.closed || this.sending || this.timer !== undefined || this.latest === undefined) return
    const wait = this.sentAt + this.interval - Date.now()
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.pump()
      }, wait)
      return
    }
    const body = this.latest
    this.latest = undefined
    this.sending = true
    this.sentAt = Date.now()
    const settle = () => {
      this.sending = false
      this.pump()
    }
    void this.send(body).then(settle, settle)
  }
}
