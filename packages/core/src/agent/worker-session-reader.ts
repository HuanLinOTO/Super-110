/**
 * Reads a worker's own session log through the optional `sessionQuery` service.
 *
 * @module @super110/core/agent/worker-session-reader
 */

import type { Context } from '@deepseek-ai/cordis'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import { errorMessage } from '../error.ts'

/** The slice of the optional `sessionQuery` service the reader reads worker sessions through. */
interface SessionQueryView {
  observeSession?(id: string): Promise<{ readonly cursor: number } & Partial<Disposable>>
  listEvents?(id: string): Promise<readonly { seq: number }[]>
  readEvent?(request: { sessionId: string; seq: number; before?: number }): Promise<{ events: readonly unknown[] }>
}

/** What a worker's session shows from outside: how far it got and what it did last. */
export class WorkerSessionReader {
  constructor(
    private readonly ctx: Context,
    private readonly log: (level: 'warn', message: string) => void,
  ) {}

  private get query(): SessionQueryView | undefined {
    return this.ctx.get?.('sessionQuery') as SessionQueryView | undefined
  }

  /**
   * How far a worker's own session has got.
   *
   * Read through `sessionQuery` when the deployment mounted it, because a
   * subagent has no channel back to this process — its log is the only evidence
   * that it is doing anything at all.
   *
   * @param sessionId - the worker's session.
   * @returns the last event's sequence, or undefined when nobody can say.
   */
  async progress(sessionId: string): Promise<number | undefined> {
    const query = this.query
    if (typeof query?.observeSession !== 'function') return undefined
    try {
      const observation = await query.observeSession(sessionId)
      const cursor = observation.cursor
      observation[Symbol.dispose]?.()
      return cursor
    } catch (error: unknown) {
      // A worker session that cannot be read is not a fault in this loop: it may
      // have been cleaned up, or the query backend is still warming.
      this.log(
        'warn',
        'could not read worker session ' + sessionId + ': ' + errorMessage(error),
      )
      return undefined
    }
  }

  /**
   * The last few things a worker's own session did.
   *
   * `sessionQuery` is optional — a deployment without it keeps working, it just
   * cannot answer this question, and saying nothing is better than inventing
   * "it is idle".
   */
  async lastEvents(sessionId: string | undefined, limit: number): Promise<readonly string[]> {
    if (sessionId === undefined) return []
    const query = this.query
    if (typeof query?.listEvents !== 'function' || typeof query.readEvent !== 'function') return []
    try {
      const events = await query.listEvents(sessionId)
      const last = events.at(-1)
      if (last === undefined) return []
      const window = await query.readEvent({ sessionId, seq: last.seq, before: Math.max(0, limit - 1) })
      const rows: string[] = []
      for (const event of window.events) {
        const type = (event as { type?: string }).type ?? 'event'
        // extractSessionEventText knows the first-party semantic events and
        // returns '' for anything else, so an unknown event would silently
        // drop out of the evidence. The data snapshot is the fallback: less
        // pretty, never empty when there is something to see. It also throws on
        // an event it half-recognizes (a tool/call without the parts it expects),
        // and one such event must not cost us the whole window.
        const semantic = semanticTextOf(event).replace(/\s+/g, ' ').trim()
        const text =
          semantic !== ''
            ? semantic
            : JSON.stringify((event as { data?: unknown }).data ?? '')
                .replace(/\s+/g, ' ')
                .replace(/["{}]/g, '')
                .trim()
        if (text === '') continue
        rows.push(type + ': ' + text.slice(0, 160))
      }
      return rows
    } catch (error: unknown) {
      this.log(
        'warn',
        'could not read worker session ' + sessionId + ': ' + errorMessage(error),
      )
      return []
    }
  }
}

/**
 * The extractor's answer for one event, or '' when it gives none.
 *
 * @param event - one session event, of any vintage.
 * @returns semantic text; empty when this build does not know this event.
 */
function semanticTextOf(event: unknown): string {
  try {
    return extractSessionEventText(event as never)
  } catch {
    return ''
  }
}
