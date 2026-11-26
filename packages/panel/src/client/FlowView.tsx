/**
 * The activity tab: what arrived, what was delegated, what left.
 *
 * The other two tabs answer questions about the model — what it was told, what
 * tools it called. Neither can answer "somebody sent this, did anything go
 * back", because neither of them has ever seen a platform. This one reads the
 * ledger and the board and puts them on one timeline.
 *
 * The shape is the shell's own chat-flow, borrowed deliberately: a card per
 * event, a header row that says what happened and when, the detail below it. A
 * reader who has used the Conversation tab should not have to learn a second
 * layout to read this one.
 *
 * @module @super110/panel/client/FlowView
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { BotChooser } from './BotChooser.tsx'
import { fetchFlow, type FlowDispatchView, type FlowEntryView } from './api.ts'
import { errorMessage } from './error.ts'
import { FLOW_STYLES } from './styles.ts'

/** How often the flow re-reads, in milliseconds. */
const REFRESH_MS = 4000

/**
 * How many rows one read asks for.
 *
 * Larger than it looks like it needs to be: a busy QQ group writes a few hundred
 * messages an hour, so eighty rows is ten minutes of one group and none of the
 * rest. This is the window a reader scrolls to find "what did she do about
 * that", which is measured in hours, not minutes.
 */
const PAGE = 200

/** What a source's write-side channel is called in a sentence. */
const CHANNEL: Readonly<Record<string, string>> = {
  group: '群',
  private: '私聊',
  issue: '议题',
  chat: '会话',
}

/** `HH:MM` on the reader's own clock, which is the clock the ledger was written in. */
function clockOf(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

/** The day separator's word for a moment. */
function dayOf(at: number, now: number): string {
  const start = (value: number): number => {
    const date = new Date(value)
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  }
  const days = Math.round((start(now) - start(at)) / 86_400_000)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  const date = new Date(at)
  return String(date.getMonth() + 1) + ' 月 ' + String(date.getDate()) + ' 日'
}

/** Where one conversation is, as a person names it. */
function placeOf(thread: { source: string; instance: string; channel: string; channelId: string; channelName?: string }): string {
  const named = thread.channelName === undefined || thread.channelName === ''
    ? (CHANNEL[thread.channel] ?? thread.channel) + ' ' + thread.channelId
    : thread.channelName
  // The instance is part of the address: two connections of one platform can
  // serve the same group id, and this page is where that is told apart. It is
  // dropped only when the deployment named no instance of its own.
  const instance = thread.instance === '' || thread.instance === 'default' ? '' : ' / ' + thread.instance
  return thread.source + instance + ' · ' + named
}

/** The distance one event is drawn with; three arrows, three directions. */
function Icon({ kind }: { readonly kind: FlowEntryView['kind'] }): ReactElement {
  if (kind === 'in') {
    return (
      <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 1.5v8" /><path d="M2.6 6.4 6 9.8l3.4-3.4" /><path d="M1.5 11h9" />
      </svg>
    )
  }
  if (kind === 'out') {
    return (
      <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 10.5v-8" /><path d="M2.6 5.6 6 2.2l3.4 3.4" /><path d="M1.5 1h9" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 2v3.2a1.8 1.8 0 0 0 1.8 1.8H10" /><path d="M7.6 4.2 10 7l-2.4 2.8" /><path d="M5.4 2v5" opacity="0" />
    </svg>
  )
}

/** One small fact, drawn as a pill in the card's footer. */
function Fact({ children, tone }: { readonly children: string; readonly tone?: string }): ReactElement {
  return <span className="s110-flow-fact" data-tone={tone}>{children}</span>
}

/** The gate's verdict, as a pill that carries its own colour. */
function verdictFact(verdict: string): ReactElement {
  if (verdict === 'woken') return <Fact key="v">叫醒了她</Fact>
  if (verdict === 'fanned-out') return <Fact key="v" tone="warn">转给工人</Fact>
  if (verdict === 'command') return <Fact key="v">执行命令</Fact>
  if (verdict === 'sent') return <Fact key="v" tone="good">已送达</Fact>
  if (verdict === 'failed') return <Fact key="v" tone="bad">没发出去</Fact>
  if (verdict.startsWith('dropped-')) {
    return <Fact key="v" tone="dim">{'未接 · ' + verdict.slice('dropped-'.length)}</Fact>
  }
  return <Fact key="v">{verdict}</Fact>
}

/**
 * The one word a dispatch card carries about how the ticket went.
 *
 * The stored stage wins when it says something — a finished ticket has no live
 * worker behind it, so the stage it reports can be a placeholder — and the
 * worker's own last report fills in when it does not. Two pills saying the same
 * thing was the first version, and "unknown · failed" is a worse answer than
 * either half alone.
 */
function dispatchStatus(item: FlowDispatchView): ReactElement {
  const stage = item.stage
  if (stage === 'ready' || stage === 'failed' || stage === 'dropped' || stage === 'working' || stage === 'waiting') {
    return stageFact(stage)
  }
  if (item.latestReport !== undefined) return stageFact(item.latestReport.kind)
  return <Fact tone="dim">{item.status === 'ended' ? '已结束' : '进行中'}</Fact>
}

/** The stage a ticket is in, in the board's own words. */
function stageFact(stage: string): ReactElement {
  const tone = stage === 'failed' ? 'bad' : stage === 'ready' ? 'good' : stage === 'working' ? 'warn' : 'dim'
  return <Fact key="s" tone={tone}>{stage}</Fact>
}

/** What a person clicks to read something in full. */
interface Opened {
  readonly title: string
  readonly text: string
}

/** One event on the timeline. */
function Card({ entry, onOpen }: { readonly entry: FlowEntryView; readonly onOpen: (opened: Opened) => void }): ReactElement {
  const title = entry.kind === 'in' ? '收到消息' : entry.kind === 'out' ? '发送' : '派发'
  const where = entry.kind === 'dispatch'
    ? (entry.threads[0] === undefined
        ? entry.ticketId
        : entry.threads[0].channelName ?? (CHANNEL[entry.threads[0].channel] ?? entry.threads[0].channel) + ' ' + entry.threads[0].channelId)
    : entry.kind === 'in'
      ? placeOf(entry.thread)
      : '→ ' + placeOf(entry.thread)
  const who = entry.kind === 'in'
    ? (entry.sender === undefined || entry.sender.name === '' ? undefined : entry.sender.name)
    : undefined

  const body = entry.kind === 'dispatch' ? entry.goal : entry.text
  const status = entry.kind === 'dispatch' ? dispatchStatus(entry) : undefined
  // A body worth opening is one the card cannot show: long prose, or anything
  // with its own line breaks. Below that, a dialog would be a second window
  // showing the same three words.
  const openable = body.length > 140 || body.includes('\n')

  return (
    <article className="s110-flow-item" data-kind={entry.kind}>
      <section className="s110-flow-card" data-dim={entry.kind !== 'dispatch' && entry.verdict.startsWith('dropped-') ? '' : undefined}>
        <header className="s110-flow-head">
          <span className="s110-flow-icon"><Icon kind={entry.kind} /></span>
          <span className="s110-flow-title">{title}</span>
          {who !== undefined && <span className="s110-flow-who">{who}</span>}
          <span className="s110-flow-where" title={where}>{where}</span>
          <time className="s110-flow-time">{clockOf(entry.at)}</time>
        </header>
        <div
          className="s110-flow-body"
          data-openable={openable ? '' : undefined}
          onClick={openable ? () => { onOpen({ title: title + ' · ' + clockOf(entry.at), text: body }) } : undefined}
        >
          <p className="s110-flow-text">{body}</p>
          {entry.kind === 'in' && entry.context !== undefined && entry.context.length > 0 && (
            <div className="s110-flow-context">
              {entry.context.map((line, index) => (
                <div className="s110-flow-contextline" key={String(index)}>
                  <span className="s110-flow-contextwho">{line.who}</span>
                  <span className="s110-flow-contexttext" title={line.text}>{line.text}</span>
                  <time className="s110-flow-contextat">{clockOf(line.at)}</time>
                </div>
              ))}
            </div>
          )}
          <div className="s110-flow-facts">
            {entry.kind === 'dispatch' ? (
              <>
                <Fact>{entry.ticketId}</Fact>
                {status}
              </>
            ) : (
              <>
                <Fact>{entry.thread.source + '/' + entry.thread.instance}</Fact>
                <Fact>{(CHANNEL[entry.thread.channel] ?? entry.thread.channel) + ' ' + entry.thread.channelId}</Fact>
                {entry.kind === 'in' && entry.addressed !== undefined && (
                  <Fact>{entry.addressed ? '点了她的名' : '没点名'}</Fact>
                )}
                {entry.kind === 'in' && entry.origin !== undefined && entry.origin !== 'person' && (
                  <Fact tone="dim">{entry.origin}</Fact>
                )}
                {verdictFact(entry.verdict)}
                {entry.kind === 'out' && entry.note !== undefined && <Fact tone="bad">{entry.note}</Fact>}
                {entry.attachments > 0 && <Fact>{'附件 ' + String(entry.attachments)}</Fact>}
              </>
            )}
          </div>
        </div>
      </section>
    </article>
  )
}

/**
 * The activity tab.
 *
 * Read-only and self-refreshing: every row is a record of something that already
 * happened. A poll rather than the board's event stream, because this is a
 * scrolling history and re-sending eighty cards every two seconds is work the
 * browser does not need to do.
 *
 * @returns the tab body.
 */
export function FlowView(): ReactElement {
  return <BotChooser render={(botId) => <BotFlowView key={botId} botId={botId} />} />
}

function BotFlowView({ botId }: { botId: string }): ReactElement {
  const [entries, setEntries] = useState<readonly FlowEntryView[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  const [opened, setOpened] = useState<Opened | null>(null)
  /** Sentinel after the last card; scrolled to once, when the flow first fills. */
  const tail = useRef<HTMLDivElement | null>(null)
  const landed = useRef(false)

  useEffect(() => {
    let live = true
    const load = async (): Promise<void> => {
      try {
        const next = await fetchFlow(PAGE, botId)
        if (!live) return
        setEntries(next)
        setError(undefined)
      } catch (cause: unknown) {
        if (live) setError(errorMessage(cause))
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [botId])

  // Only on the first fill: re-running this on every poll would yank a reader
  // back to the bottom while they were reading something above it.
  useEffect(() => {
    if (landed.current || entries.length === 0) return
    landed.current = true
    tail.current?.scrollIntoView({ block: 'end' })
  }, [entries])

  useEffect(() => {
    if (opened === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpened(null)
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [opened])

  // Oldest at the top, newest at the bottom: the server answers newest-first
  // because that is what a log wants, and the feed is the one reader that turns
  // it back round.
  const now = Date.now()
  let previousDay = ''
  const rows: ReactElement[] = []
  for (const [index, entry] of [...entries].reverse().entries()) {
    const day = dayOf(entry.at, now)
    if (day !== previousDay) {
      previousDay = day
      rows.push(<div key={'day-' + String(index)} className="s110-flow-day">{day}</div>)
    }
    rows.push(<Card key={'e-' + String(index)} entry={entry} onOpen={setOpened} />)
  }

  return (
    <div className="s110-flow">
      <style>{FLOW_STYLES}</style>
      {error !== undefined && <div className="s110-flow-error">{error}</div>}
      {rows.length === 0 && error === undefined && <div className="s110-flow-empty">还没有消息。</div>}
      {rows}
      <div ref={tail} />
      {opened !== null && (
        <div className="s110-flow-scrim" onClick={() => { setOpened(null) }}>
          <div className="s110-flow-dialog" onClick={(event) => { event.stopPropagation() }}>
            <header className="s110-flow-dialoghead">
              <span>{opened.title}</span>
              <button type="button" className="s110-flow-dialogclose" onClick={() => { setOpened(null) }} aria-label="关闭">✕</button>
            </header>
            <pre className="s110-flow-dialogtext">{opened.text}</pre>
          </div>
        </div>
      )}
    </div>
  )
}
