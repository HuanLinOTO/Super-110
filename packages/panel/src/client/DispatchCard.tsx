/**
 * The card `super110_dispatch` draws instead of a raw tool row.
 *
 * Answering people is the visible half of this bot; the other half is handing
 * work out. The generic row shows that half as a name and a JSON blob, so the
 * one question worth asking of a dispatch — what was asked for, and did it
 * start — is the one thing it never answers.
 *
 * The shell dispatches this seat by wire name, so nothing here guesses: if this
 * card is on screen, the call was `super110_dispatch`.
 *
 * @module @super110/panel/client/DispatchCard
 */

import { useState } from 'react'
import type { ReactElement } from 'react'
import { argsOf, clockOf, ContentDialog, Fact, resultOf, worthOpening, type Opened, type ToolCall } from './card-parts.tsx'
import { CARD_STYLES } from './styles.ts'
import { errorMessage } from './error.ts'

/** What the tool was asked to do. */
interface DispatchArgs {
  /** The end state, not the steps. */
  readonly goal?: string
  /** Background the worker cannot see for itself. */
  readonly context?: string
  readonly priority?: string
}

/** What the tool answered. */
interface DispatchResult {
  readonly ok?: boolean
  readonly ticket_id?: string
  readonly stage?: string | null
  readonly started?: boolean
  readonly note?: string
  readonly reason?: string
  readonly message?: string
}

/**
 * One dispatch.
 *
 * @param props - the call the shell hands its `tool.call.toolview` occupant.
 * @returns the card.
 */
export function DispatchCard(props: ToolCall & { readonly block?: ToolCall }): ReactElement {
  // Same rule as the reply card: a card that cannot read its own data must still
  // take up its line. A vanished row is the one failure nobody can see.
  try {
    return render(props)
  } catch (error: unknown) {
    return (
      <article className="s110-card" data-kind="dispatch">
        <style>{CARD_STYLES}</style>
        <section className="s110-card-shell">
          <div className="s110-card-body">
            <div className="s110-card-empty">这次调用读不出来：{errorMessage(error)}</div>
          </div>
        </section>
      </article>
    )
  }
}

/** The card proper, kept separate so the guard above can wrap all of it. */
function render(props: ToolCall & { readonly block?: ToolCall }): ReactElement {
  const [opened, setOpened] = useState<Opened | null>(null)
  const block: ToolCall = props.block ?? props
  const phase = props.phase ?? block.phase
  const args = argsOf<DispatchArgs>(block)
  const result = phase === 'result' ? resultOf<DispatchResult>(block) : undefined
  const at = typeof block.time === 'number' ? block.time : Date.now()

  const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
  const aside = typeof args.context === 'string' ? args.context.trim() : ''
  const ticket = typeof result?.ticket_id === 'string' ? result.ticket_id : ''
  const failed = result !== undefined && result.ok !== true
  // A ticket that could not start is queued, not failed: the work exists and
  // someone speaking in that conversation will pick it up.
  const queued = result?.ok === true && result.started === false
  const started = result?.ok === true && result.started !== false

  return (
    <article className="s110-card" data-kind="dispatch">
      <style>{CARD_STYLES}</style>
      <section className="s110-card-shell">
        <header className="s110-card-head" data-static="">
          <span className="s110-card-icon" aria-hidden="true">
            <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 1.6v3.6" /><path d="M6 5.2 2.2 9.4" /><path d="M6 5.2 9.8 9.4" />
            </svg>
          </span>
          <span className="s110-card-title">派活</span>
          {ticket !== '' && <span className="s110-card-where" title={ticket}>{ticket}</span>}
          <time className="s110-card-time">{clockOf(at)}</time>
        </header>
        <div className="s110-card-body">
          {goal === ''
            ? <div className="s110-card-empty">没有说要做什么。</div>
            : (
                <div
                  className="s110-card-text"
                  data-openable={worthOpening(goal) ? '' : undefined}
                  onClick={worthOpening(goal) ? () => { setOpened({ title: '派活 · ' + clockOf(at), text: goal }) } : undefined}
                >
                  {goal}
                </div>
              )}
          {aside !== '' && <div className="s110-card-aside">{aside}</div>}
          <div className="s110-card-facts">
            {failed && <Fact tone="bad">{'没派出去 · ' + (result?.reason ?? '未知原因')}</Fact>}
            {started && <Fact tone="good">已开工</Fact>}
            {queued && <Fact tone="warn">排队中</Fact>}
            {phase !== 'result' && <Fact tone="warn">派出中</Fact>}
            {args.priority === 'urgent' && <Fact tone="warn">urgent</Fact>}
            {args.priority === 'low' && <Fact tone="dim">low</Fact>}
            {typeof result?.stage === 'string' && result.stage !== '' && <Fact>{'阶段 ' + result.stage}</Fact>}
            {failed && result?.message !== undefined && <Fact tone="bad">{result.message}</Fact>}
            {queued && result?.note !== undefined && <Fact tone="dim">{result.note}</Fact>}
          </div>
        </div>
      </section>
      <ContentDialog opened={opened} onClose={() => { setOpened(null) }} />
    </article>
  )
}
