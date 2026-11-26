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
import { errorMessage } from './error.ts'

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
  /** The message itself, as a person typed it — not the model's wire format. */
  readonly text?: string
  /** The message it quotes, already resolved by the source. */
  readonly quoted?: { readonly who?: string; readonly text?: string }
  /** What was said in this conversation before it, oldest first. */
  readonly context?: readonly { readonly at?: number; readonly who?: string; readonly text?: string }[]
}

/** What a source's channel is called in a sentence. */
const CHANNEL: Readonly<Record<string, string>> = {
  group: '群',
  private: '私聊',
  issue: '议题',
  chat: '会话',
}

/**
 * Split the envelope the model reads back into words and lead-up.
 *
 * Messages injected before this card existed carry their body, address and
 * lead-up compressed into one self-describing line — good for a model, unreadable
 * in a chat window. The structured fields on `source` are the fix going forward;
 * this reads the same three things out of the old shape so a transcript from
 * yesterday is not a wall of tags forever.
 *
 * @param wire - the message text as recorded.
 * @returns the words alone, and the lead-up lines behind them.
 */
function parseEnvelope(wire: string): Envelope {
  const tagged = /<msg\b([^>]*)>([\s\S]*?)<\/msg>/.exec(wire)
  const body = tagged === null ? wire : (tagged[2] ?? "")
  const attrs: Record<string, string> = {}
  for (const [, key, value] of (tagged?.[1] ?? "").matchAll(/([\w-]+)="([^"]*)"/g)) {
    if (key !== undefined && value !== undefined) attrs[key] = value
  }
  const block = /<context>([\s\S]*?)<\/context>/.exec(wire)
  const context: Line[] = []
  if (block !== null) {
    // The lead-up rows are joined with " | " for the model, not with newlines.
    for (const row of (block[1] ?? "").split(/\s*\|\s*|\n/)) {
      if (row.trim() === "") continue
      const line = /^(.*?)\((\d+)\):\s*([\s\S]*)$/.exec(row)
      context.push(line === null
        ? { text: row.trim() }
        : { ...(line[1] === undefined ? {} : { who: line[1] }), text: (line[3] ?? "").trim() })
    }
  }
  return { body: body.trim(), context, attrs }
}

/** The three things an old message's envelope still knows. */
interface Envelope {
  readonly body: string
  readonly context: Line[]
  readonly attrs: Readonly<Record<string, string>>
}

/** One lead-up line, whichever shape it arrived in. */
interface Line {
  readonly at?: number
  readonly who?: string
  readonly text?: string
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
  } catch (error: unknown) {
    return (
      <article className="s110-card" data-kind="notice">
        <style>{CARD_STYLES}</style>
        <section className="s110-card-shell">
          <div className="s110-card-body">
            <div className="s110-card-empty">这条唤醒读不出来：{errorMessage(error)}</div>
          </div>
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
  // The structured words when this deployment injected the message; the wire
  // format the model reads only when something else woke the agent, because a
  // card that shows nothing would be a regression from the notice it replaced.
  const at = typeof data?.time === 'number' ? data.time : Date.now()
  const wire = parseEnvelope(textOf(data))
  const primary = mine && typeof source.text === 'string' ? source.text : wire.body
  const quoted = mine ? source.quoted : undefined
  const contextLines: readonly Line[] = mine && Array.isArray(source.context)
    ? source.context
    : wire.context

  const title = mine ? (source.notice === true ? '下属回来了' : '收到消息') : (source.summary ?? '通知')
  // Structured address first; the summary line is what an older message carries,
  // and a card that showed nothing at all for those would be a regression from
  // the notice it replaced.
  // New messages carry the address as fields; older ones only left it in the
  // envelope's attributes, so the same three facts are read out of there.
  const sender = source.senderName ?? /^(.*)\(\d+\)$/.exec(wire.attrs.sender ?? '')?.[1]
  const fromWire: Source = { platform: wire.attrs.source ?? '' }
  const place: Source = source.platform === undefined && wire.attrs.source !== undefined
    ? {
        ...fromWire,
        ...(wire.attrs.instance === undefined ? {} : { instance: wire.attrs.instance }),
        ...(wire.attrs.channel === undefined ? {} : { channel: wire.attrs.channel }),
        ...(wire.attrs.channel_id === undefined ? {} : { channelId: wire.attrs.channel_id }),
        ...(wire.attrs.channel_name === undefined ? {} : { channelName: wire.attrs.channel_name }),
      }
    : source
  const structured = mine && source.notice !== true
    ? [sender, placeOf(place)].filter((part) => part !== undefined && part !== '').join(' · ')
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
            {quoted !== undefined && quoted.text !== undefined && (
              <div className="s110-card-quoted">
                <span className="s110-card-quotedwho">{quoted.who ?? '有人'}</span>
                <span className="s110-card-quotedtext">{quoted.text}</span>
              </div>
            )}
            {contextLines.length > 0
              ? (
                  // The lead-up and the message being answered are one column:
                  // splitting them put a block of history under a body with
                  // nothing tying the two ends together.
                  <div className="s110-card-context">
                    {contextLines.map((line, index) => (
                      <div className="s110-card-contextline" key={String(index)}>
                        <span className="s110-card-contextwho">{line.who ?? '—'}</span>
                        <span className="s110-card-contexttext" title={line.text}>{line.text}</span>
                        <time className="s110-card-contextat">{clockOf(line.at ?? at)}</time>
                      </div>
                    ))}
                    {primary !== '' && (
                      <div
                        className="s110-card-contextline"
                        data-self=""
                        data-openable={worthOpening(primary) ? '' : undefined}
                        title={primary}
                        onClick={worthOpening(primary) ? () => { setOpened({ title: title + ' · ' + clockOf(at), text: primary }) } : undefined}
                      >
                        <span className="s110-card-contextwho">{sender ?? '—'}</span>
                        <span className="s110-card-contexttext" title={primary}>{primary}</span>
                        <time className="s110-card-contextat">{clockOf(at)}</time>
                      </div>
                    )}
                  </div>
                )
              : (
                  <div
                    className="s110-card-text"
                    data-openable={worthOpening(primary) ? '' : undefined}
                    onClick={worthOpening(primary) ? () => { setOpened({ title: title + ' · ' + clockOf(at), text: primary }) } : undefined}
                  >
                    {primary === '' ? <span className="s110-card-empty">没有正文。</span> : primary}
                  </div>
                )}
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
