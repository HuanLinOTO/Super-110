/**
 * The resident agents of this Guest, one per product Bot.
 *
 * A Bot *is* a Super: its own session, persona, memory and workspace. NearBot's
 * tickets are workers of that Super, so which session a worker activation is a
 * child of is decided by the Bot the ticket belongs to — not by "the" resident
 * session, which is why this exists instead of a single field.
 *
 * Traffic that names no Bot (the panel, a legacy IM profile) belongs to the
 * deployment's own resident Super: exactly the one session this package shipped
 * before Bots existed.
 *
 * @module @super110/core/agent/supervisors
 */

import type { SuperSession } from './super-session.ts'

export interface SupervisorsOptions {
  /** The deployment's resident Super, used for work that names no Bot. */
  readonly resident: SuperSession
  /**
   * Builds one Bot's Super.
   *
   * Called on the Bot's first worker rather than for every configured Bot: a
   * Guest with ten Bots and one active conversation should pay for one session.
   */
  readonly build: (botId: string) => SuperSession
}

export class Supervisors {
  private readonly bots = new Map<string, SuperSession>()

  constructor(private readonly options: SupervisorsOptions) {}

  /** The Super that answers for traffic with no Bot behind it. */
  get own(): SuperSession {
    return this.options.resident
  }

  /** One Bot's Super, created on first use. */
  bot(botId: string): SuperSession {
    const existing = this.bots.get(botId)
    if (existing !== undefined) return existing
    const created = this.options.build(botId)
    this.bots.set(botId, created)
    return created
  }

  /** The Super the work of one Bot belongs to; `undefined` means the resident one. */
  of(botId: string | undefined): SuperSession {
    return botId === undefined ? this.own : this.bot(botId)
  }

  /**
   * Drop one Bot's Super so the next worker opens it again.
   *
   * The persona is a prompt section of that session, so an approved persona
   * change has to reach a new session: a live one would keep saying the old.
   * The session id is state on disk, so the reopened Super resumes under the
   * same identity with the new sections installed.
   */
  async forget(botId: string): Promise<void> {
    const existing = this.bots.get(botId)
    if (existing === undefined) return
    this.bots.delete(botId)
    await existing.dispose().catch(() => undefined)
  }

  /** Release every Bot's Super. The resident one belongs to the caller. */
  async disposeAll(): Promise<void> {
    const all = [...this.bots.values()]
    this.bots.clear()
    await Promise.all(all.map(session => session.dispose().catch(() => undefined)))
  }

  /** Bot ids currently holding a Super instance. Diagnostics and tests only. */
  get ids(): readonly string[] {
    return [...this.bots.keys()]
  }
}
