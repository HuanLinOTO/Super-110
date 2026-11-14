/**
 * The message feed: what came in, and what went back out.
 *
 * The other two tabs answer questions about the model — what it was told, what
 * tools it called. Neither can answer the question this one exists for: **a
 * person sent something, and did anything leave**. That answer lives in the
 * ledger, written by the two chokepoints that see every message, so this view
 * can only ever show what actually happened rather than what was intended.
 *
 * The layout is the design: inbound sits left, outbound sits right, exactly the
 * way every messaging client has taught the reader to see a conversation. No
 * direction labels, no legend — a row's side is its direction, and a reply's
 * absence is visible as a gap.
 *
 * @module @super110/panel/client/MessagesView
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { fetchMessages, type MessageRecordView } from './api.ts'
import { MESSAGES_STYLES } from './styles.ts'

/** How often the feed re-reads the ledger, in milliseconds. */
const REFRESH_MS = 4000

/** How many records one read asks for. */
const PAGE = 80

/** What a source's write-side channel is called in a sentence. */
const CHANNEL: Readonly<Record<string, string>> = {
  group: '群',
  private: '私聊',
  issue: '议题',
  chat: '会话',
}

/** `HH:MM` in the reader's own clock, which is the clock the ledger was written in. */
function clockOf(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

/** The day separator's word for a moment: today, yesterday, or a date. */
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

/** One message's place, as a person names it. */
function placeOf(thread: MessageRecordView['thread']): string {
  const named = thread.channelName === undefined || thread.channelName === ''
    ? (CHANNEL[thread.channel] ?? thread.channel) + ' ' + thread.channelId
    : thread.channelName
  // The instance is part of the address, not decoration: two connections of one
  // platform can serve the same group id, and the panel is where that is told
  // apart. It is dropped only when the kind runs exactly one unnamed instance.
  const instance = thread.instance === '' || thread.instance === 'default' ? '' : ' / ' + thread.instance
  return thread.source + instance + ' · ' + named
}

/** The one badge a row may carry; everything else is carried by position. */
function tagOf(record: MessageRecordView): { readonly kind: string; readonly text: string } | undefined {
  if (record.direction === 'out') {
    if (record.verdict !== 'failed') return undefined
    return { kind: 'bad', text: record.note === undefined ? '没发出去' : '没发出去 · ' + record.note }
  }
  // A message a running ticket owned went to that worker instead of waking her:
  // worth saying, because the answer will come from somewhere else.
  if (record.verdict === 'fanned-out') return { kind: 'warn', text: '转给工人' }
  if (record.verdict.startsWith('dropped-')) {
    return { kind: 'dim', text: '未接 · ' + record.verdict.slice('dropped-'.length) }
  }
  return undefined
}

/** One bubble in the feed. */
function Bubble({ record }: { readonly record: MessageRecordView }): ReactElement {
  const inbound = record.direction === 'in'
  const tag = tagOf(record)
  const who = inbound
    ? (record.sender?.name === undefined || record.sender.name === ''
        ? record.sender?.id ?? '—'
        : record.sender.name) + ' · ' + placeOf(record.thread)
    : '→ ' + placeOf(record.thread)
  return (
    <div
      className="s110-feed-row"
      data-dir={record.direction}
      data-muted={record.verdict.startsWith('dropped-') ? '' : undefined}
      data-failed={record.verdict === 'failed' ? '' : undefined}
    >
      <div className="s110-feed-meta">
        <span className="s110-feed-who" title={who}>{who}</span>
        {tag !== undefined && <span className="s110-feed-tag" data-kind={tag.kind}>{tag.text}</span>}
        {record.attachments > 0 && <span className="s110-feed-tag">附件 {record.attachments}</span>}
        <span>{clockOf(record.at)}</span>
      </div>
      <div className="s110-feed-bubble">{record.text}</div>
    </div>
  )
}

/**
 * The feed tab.
 *
 * Read-only and self-refreshing: the ledger is a record, so nothing here writes.
 * A poll rather than the board's event stream, because this is a scrolling
 * history and re-sending eighty bubbles every two seconds is work the browser
 * does not need to do.
 *
 * @returns the tab body.
 */
export function MessagesView(): ReactElement {
  const [messages, setMessages] = useState<readonly MessageRecordView[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  /** Sentinel after the last bubble; scrolled to once, when the feed first fills. */
  const tail = useRef<HTMLDivElement | null>(null)
  const landed = useRef(false)

  useEffect(() => {
    let live = true
    const load = async (): Promise<void> => {
      try {
        const next = await fetchMessages(PAGE)
        if (!live) return
        setMessages(next)
        setError(undefined)
      } catch (cause: unknown) {
        if (live) setError(cause instanceof Error ? cause.message : String(cause))
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])

  // Oldest at the top, newest at the bottom: this looks like a conversation, so
  // it has to read like one. The server answers newest-first because that is
  // what a log wants; the feed is the one reader that turns it back round.
  const now = Date.now()
  let previousDay = ''
  const rows: ReactElement[] = []
  for (const [index, record] of [...messages].reverse().entries()) {
    const day = dayOf(record.at, now)
    if (day !== previousDay) {
      previousDay = day
      rows.push(<div key={'day-' + String(index)} className="s110-feed-day">{day}</div>)
    }
    rows.push(<Bubble key={'m-' + String(index)} record={record} />)
  }

  // Only on the first fill: re-running this on every poll would yank a reader
  // back to the bottom while they were reading something above it.
  useEffect(() => {
    if (landed.current || messages.length === 0) return
    landed.current = true
    tail.current?.scrollIntoView({ block: 'end' })
  }, [messages])

  return (
    <div className="s110-feed">
      <style>{MESSAGES_STYLES}</style>
      {error !== undefined && <div className="s110-feed-error">{error}</div>}
      {rows.length === 0 && error === undefined && <div className="s110-feed-empty">还没有消息。</div>}
      {rows}
      <div ref={tail} />
    </div>
  )
}
