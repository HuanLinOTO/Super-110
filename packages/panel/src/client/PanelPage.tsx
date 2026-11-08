/**
 * The panel page: what a person has to handle, in the main area.
 *
 * Same data as the standalone `/super110` page, same server: this component
 * is a second view of one API, not a second implementation. It renders from an
 * SSE stream and falls back to a single fetch, so a browser without
 * `EventSource` still shows the board.
 *
 * @module @super110/panel/client/PanelPage
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'

/** Where the server half mounts by default; keep in step with its `Config.path`. */
const BASE = '/super110'

interface TicketRow {
  readonly id: string
  readonly goal: string
  readonly stage: string
  readonly priority: string
  readonly threads: readonly { readonly channel: string; readonly channelId: string; readonly channelName?: string }[]
  readonly latestReport?: { readonly kind: string; readonly text: string }
}

interface Snapshot {
  readonly waiting: readonly TicketRow[]
  readonly working: readonly TicketRow[]
  readonly ended: readonly TicketRow[]
}

const EMPTY: Snapshot = { waiting: [], working: [], ended: [] }

const CSS = [
  '.s110 { display: grid; gap: 18px; padding: 20px 24px; font: 13px/1.5 system-ui, sans-serif; color: inherit; }',
  '.s110-head { display: flex; gap: 16px; align-items: baseline; }',
  '.s110-count { font-variant-numeric: tabular-nums; opacity: .7; }',
  '.s110-block { display: grid; gap: 8px; }',
  '.s110-block > header { display: flex; gap: 8px; align-items: baseline; font-weight: 600; }',
  '.s110-row { display: grid; grid-template-columns: auto 1fr auto; gap: 10px; align-items: start; padding: 10px 12px; border: 1px solid color-mix(in srgb, currentColor 14%, transparent); border-radius: 10px; }',
  '.s110-goal { font-weight: 550; }',
  '.s110-sub { opacity: .68; font-size: 12px; word-break: break-word; }',
  '.s110-badge { align-self: start; padding: 2px 8px; border-radius: 999px; font-size: 11px; letter-spacing: .02em; border: 1px solid currentColor; opacity: .85; white-space: nowrap; }',
  '.s110-badge[data-kind="waiting"] { color: #c2410c; }',
  '.s110-badge[data-kind="working"] { color: #a16207; }',
  '.s110-badge[data-kind="ended"] { color: #6b7280; }',
  '.s110-actions { display: flex; gap: 6px; }',
  '.s110-actions button { font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: transparent; color: inherit; cursor: pointer; }',
  '.s110-actions button:hover { border-color: currentColor; }',
  '.s110-empty { opacity: .55; font-size: 12px; }',
  '.s110-error { color: #b91c1c; font-size: 12px; }',
].join('\n')

function kindOf(stage: string): 'waiting' | 'working' | 'ended' {
  if (stage.startsWith('person/')) return 'waiting'
  if (stage === 'ended') return 'ended'
  return 'working'
}

function Row({ ticket, onAction }: { ticket: TicketRow; onAction: (path: string, body?: unknown) => void }): ReactElement {
  const kind = kindOf(ticket.stage)
  const thread = ticket.threads[0]
  const place = thread === undefined ? '' : (thread.channelName ?? '') + ' ' + thread.channel + ':' + thread.channelId
  return (
    <div className="s110-row">
      <span className="s110-badge" data-kind={kind}>{ticket.stage}</span>
      <span>
        <span className="s110-goal">{ticket.goal}</span>
        <div className="s110-sub">
          {ticket.latestReport === undefined ? '还没有回报' : ticket.latestReport.kind + ' · ' + ticket.latestReport.text}
        </div>
        <div className="s110-sub">{ticket.id} · {place} · {ticket.priority}</div>
      </span>
      <span className="s110-actions">
        <button type="button" onClick={() => onAction('/api/tickets/' + encodeURIComponent(ticket.id) + '/cancel', { reason: 'panel' })}>停</button>
        <button type="button" onClick={() => onAction('/api/tickets/' + encodeURIComponent(ticket.id) + '/retry')}>重跑</button>
      </span>
    </div>
  )
}

function Block({ title, tickets, onAction }: { title: string; tickets: readonly TicketRow[]; onAction: (path: string, body?: unknown) => void }): ReactElement | null {
  if (tickets.length === 0) return null
  return (
    <section className="s110-block">
      <header>{title} <span className="s110-count">{tickets.length}</span></header>
      {tickets.map((ticket) => <Row key={ticket.id} ticket={ticket} onAction={onAction} />)}
    </section>
  )
}

export function PanelPage(): ReactElement {
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY)
  const [error, setError] = useState<string | undefined>(undefined)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(BASE + '/api/tickets')
      if (!response.ok) throw new Error('HTTP ' + response.status)
      setSnapshot((await response.json()) as Snapshot)
      setError(undefined)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  const onAction = useCallback((path: string, body?: unknown): void => {
    void fetch(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
      .then(() => refresh())
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
  }, [refresh])

  useEffect(() => {
    void refresh()
    // The stream is the fast path; the fetch above covers a shell without it.
    if (typeof EventSource === 'undefined') return undefined
    const stream = new EventSource(BASE + '/api/events')
    stream.onmessage = (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data)) as { tickets?: Snapshot }
        if (data.tickets !== undefined) setSnapshot(data.tickets)
      } catch {
        // A malformed frame is not worth dropping the last good one over.
      }
    }
    return () => stream.close()
  }, [refresh])

  const total = snapshot.waiting.length + snapshot.working.length

  return (
    <div className="s110">
      <style>{CSS}</style>
      <div className="s110-head">
        <strong>十一灵</strong>
        <span className="s110-count">等人 {snapshot.waiting.length} · 在干 {snapshot.working.length} · 已结束 {snapshot.ended.length}</span>
      </div>
      {error === undefined ? null : <div className="s110-error">{error}</div>}
      {total === 0 && snapshot.ended.length === 0 ? <div className="s110-empty">没有票据</div> : null}
      <Block title="等人处理" tickets={snapshot.waiting} onAction={onAction} />
      <Block title="进行中" tickets={snapshot.working} onAction={onAction} />
      <Block title="已结束" tickets={snapshot.ended} onAction={onAction} />
    </div>
  )
}
