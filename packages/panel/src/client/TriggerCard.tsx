/**
 * The card a waking message draws, replacing the shell's generic notice.
 *
 * The shell can say one thing about a trigger: "execution requested". That is
 * true of every wake and useful for none of them — a person scrolling the
 * transcript cannot tell a group message from a finished worker without opening
 * the body and reading the model's own instructions.
 *
 * Super-110 records the whole address on the message it injects (platform,
 * conversation, sender, whether it was addressed), so this card can say who
 * spoke and where. Any other producer keeps the shell's behaviour: title from
 * its own summary, body on demand. Nothing is lost by being replaced here.
 *
 * @module @super110/panel/client/TriggerCard
 */

import { useState } from 'react'
import type { ReactElement } from 'react'
import { Chevron, clockOf, ContentDialog, Fact, worthOpening, type Opened } from './card-parts.tsx'
import { CARD_STYLES } from './styles.ts'

/** What a trigger node carries; every field is optional because any producer may wake the agent. */
interface TriggerData {
  readonly time?: number
  readonly content?: readonly { readonly type?: string; readonly text?: string }[]
  readonly source?: unknown
}

/** The address Super-110 puts on its own messages. */
interface Source {
  readonly kind?: string
  readonly summary?: string
  readonly platform?: string
  readonly instance?: string
  readonly channel?: string
  readonly channelId?: string
  readonly channelName?: string
  readonly senderName?: string
  readonly addressed?: boolean
  readonly notice?: boolean
  readonly attachments?: number
}

/** What a source's channel is called in a sentence. */
const CHANNEL: Readonly<Record<string, string>> = {
  group: '群',
  private: '私聊',
  issue: '议题',
  chat: '会话',
}

/** Every text block of one message, in order. */
function textOf(data: TriggerData | undefined): string {
  const blocks = data?.content ?? []
  return blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text ?? '')
    .join('\n')
}

/** The conversation as a person names it. */
function placeOf(source: Source): string {
  const named = source.channelName === undefined || source.channelName === ''
    ? (CHANNEL[source.channel ?? ''] ?? source.channel ?? '') + ' ' + (source.channelId ?? '')
    : source.channelName
  const platform = source.platform ?? ''
  const instance = source.instance === undefined || source.instance === '' || source.instance === 'default'
    ? ''
    : ' / ' + source.instance
  return platform === '' ? named : platform + instance + ' · ' + named
}

/**
 * One waking message.
 *
 * @param props - the node the shell hands its `turn-trigger` occupant.
 * @returns the card.
 */
export function TriggerCard(props: { readonly node?: { readonly data?: TriggerData } }): ReactElement {
  // Same rule as the reply card: an unfamiliar producer's node must not take the
  // row out of the transcript, whatever shape its data arrives in.
  try {
    return renderTrigger(props)
  } catch {
    return (
      <article className="s110-card" data-kind="notice">
        <style>{CARD_STYLES}</style>
        <section className="s110-card-shell">
          <div className="s110-card-body"><div className="s110-card-empty">这条唤醒读不出来。</div></div>
        </section>
      </article>
    )
  }
}

/** The card proper, kept separate so the guard above can wrap all of it. */
function renderTrigger(props: { readonly node?: { readonly data?: TriggerData } }): ReactElement {
  const [open, setOpen] = useState(false)
  const [opened, setOpened] = useState<Opened | null>(null)
  const data = props.node?.data
  const raw = data?.source
  const source: Source = typeof raw === 'object' && raw !== null ? raw as Source : {}
  const mine = source.kind === 'super110'
  const body = textOf(data)
  const at = typeof data?.time === 'number' ? data.time : Date.now()

  const title = mine ? (source.notice === true ? '下属回来了' : '收到消息') : (source.summary ?? '通知')
  // Structured address first; the summary line is what an older message carries,
  // and a card that showed nothing at all for those would be a regression from
  // the notice it replaced.
  const structured = mine && source.notice !== true
    ? [source.senderName, placeOf(source)].filter((part) => part !== undefined && part !== '').join(' · ')
    : ''
  const where = structured !== '' ? structured : (source.summary ?? '')

  return (
    <article className="s110-card" data-kind={mine ? 'trigger' : 'notice'}>
      <style>{CARD_STYLES}</style>
      <section className="s110-card-shell">
        <button
          type="button"
          className="s110-card-head"
          aria-expanded={open}
          onClick={() => { setOpen(!open) }}
        >
          <span className="s110-card-icon" aria-hidden="true">
            <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10.4 1.6 1.6 5l3.5 1.4L6.5 10z" />
            </svg>
          </span>
          <span className="s110-card-title">{title}</span>
          {where !== '' && <span className="s110-card-where" title={where}>{where}</span>}
          <time className="s110-card-time">{clockOf(at)}</time>
          <Chevron open={open} />
        </button>
        {open && (
          <div className="s110-card-body">
            <div
              className="s110-card-text"
              data-openable={worthOpening(body) ? '' : undefined}
              onClick={worthOpening(body) ? () => { setOpened({ title: title + ' · ' + clockOf(at), text: body }) } : undefined}
            >
              {body === '' ? <span className="s110-card-empty">没有正文。</span> : body}
            </div>
            <div className="s110-card-facts">
              {mine && source.platform !== undefined && <Fact>{source.platform + '/' + (source.instance ?? 'default')}</Fact>}
              {mine && source.channel !== undefined && (
                <Fact>{(CHANNEL[source.channel] ?? source.channel) + ' ' + (source.channelId ?? '')}</Fact>
              )}
              {mine && source.notice !== true && source.addressed !== undefined && (
                <Fact tone={source.addressed ? 'good' : 'dim'}>{source.addressed ? '点了她的名' : '没点名'}</Fact>
              )}
              {mine && source.attachments !== undefined && source.attachments > 0 && (
                <Fact>{'附件 ' + String(source.attachments)}</Fact>
              )}
              {!mine && source.summary !== undefined && <Fact tone="dim">通知</Fact>}
            </div>
          </div>
        )}
      </section>
      <ContentDialog opened={opened} onClose={() => { setOpened(null) }} />
    </article>
  )
}
