/**
 * The dashboard: what needs a person, in the main area.
 *
 * Same data as the standalone /super110 page, same server: this component is a
 * second view of one API, not a second implementation. It renders from an SSE
 * stream and falls back to a single fetch, so a browser without EventSource
 * still shows the board.
 *
 * The settings view is a sibling reached by the gear, not a route: the shell
 * owns the URL, and a nested route here would have to be undone on every
 * reload.
 *
 * @module @super110/panel/client/PanelPage
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import {
  BASE,
  fetchModels,
  fetchSettings,
  postTicketAction,
  previewOutbound,
  type ModelCatalog,
  type PreviewView,
  type SettingsSnapshot,
} from './api.ts'
import { choiceFrom } from './model-choice.ts'
import { CORE_NS, MODEL_NS } from './names.ts'
import { SettingsPage } from './SettingsPage.tsx'
import { STYLES } from './styles.ts'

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

/** How many ids a summary card lists before it stops. */
const IDS_SHOWN = 3

/**
 * The stage as a person reads it.
 *
 * Everything under `person/` is one thing to the reader — the bot is waiting
 * for a human — so the sub-stage is not shown; a stage this page does not know
 * is shown as it arrived rather than renamed into something wrong.
 */
function stageLabel(stage: string): string {
  if (stage.startsWith('person/')) return '等人'
  if (stage === 'working') return '进行中'
  if (stage === 'ended') return '已结束'
  if (stage === 'unknown') return '未知'
  return stage
}

/** Which colour the badge takes; unknown stages are drawn as finished, not as live. */
function kindOf(stage: string): 'waiting' | 'working' | 'ended' {
  if (stage.startsWith('person/')) return 'waiting'
  if (stage === 'ended' || stage === 'unknown') return 'ended'
  return 'working'
}

/** The gear: one control, one meaning — it toggles the settings view. */
function GearIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="2.3" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M8 1.7v1.7M8 12.6v1.7M1.7 8h1.7M12.6 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M12.4 3.6l-1.2 1.2M4.8 11.2l-1.2 1.2"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  )
}

function Row({ ticket, onAct }: { ticket: TicketRow; onAct: (id: string, action: 'cancel' | 'retry') => void }): ReactElement {
  const kind = kindOf(ticket.stage)
  const thread = ticket.threads[0]
  const place = thread === undefined ? '' : (thread.channelName ?? '') + ' ' + thread.channel + ':' + thread.channelId
  return (
    <div className="s110-row">
      <span className="s110-badge" data-kind={kind}>{stageLabel(ticket.stage)}</span>
      <span>
        <span className="s110-goal">{ticket.goal}</span>
        <div className="s110-sub">
          {ticket.latestReport === undefined ? '还没有回报' : ticket.latestReport.kind + ' · ' + ticket.latestReport.text}
        </div>
        <div className="s110-sub">{ticket.id} · {place} · {ticket.priority}</div>
      </span>
      <span className="s110-actions">
        <button type="button" onClick={() => onAct(ticket.id, 'cancel')}>停</button>
        <button type="button" onClick={() => onAct(ticket.id, 'retry')}>重跑</button>
      </span>
    </div>
  )
}

/** The strings of a list-valued config field, whatever shape it arrived in. */
function idList(raw: unknown): readonly string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
}

/** One config row's value, wherever the server filed it. */
function entryValue(snapshot: SettingsSnapshot | undefined, ns: string): Record<string, unknown> {
  for (const section of snapshot === undefined ? [] : snapshot.sections) {
    for (const entry of section.entries) {
      if (entry.ns !== ns) continue
      const value = entry.value
      // Secrets come back redacted and a fresh row may have no value at all;
      // both read as "nothing set", which is what the card then shows.
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
      return value as Record<string, unknown>
    }
  }
  return {}
}

/** Render a list summary: how many, then the first few. */
function Summary({ label, ids }: { readonly label: string; readonly ids: readonly string[] }): ReactElement {
  const shown = ids.slice(0, IDS_SHOWN)
  return (
    <>
      <dt>{label}</dt>
      <dd>
        {ids.length === 0 ? '无' : ids.length + ' · ' + shown.join(' ') + (ids.length > shown.length ? ' …' : '')}
      </dd>
    </>
  )
}

/**
 * Draw the dashboard.
 *
 * @param props - the child-slot render face, when the shell supplies one.
 * @returns the ticket board and its three summary cards.
 */
export function PanelPage(): ReactElement {
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY)
  const [error, setError] = useState<string | undefined>(undefined)
  const [view, setView] = useState<'dashboard' | 'settings'>('dashboard')
  const [settings, setSettings] = useState<SettingsSnapshot | undefined>(undefined)
  const [catalog, setCatalog] = useState<ModelCatalog | undefined>(undefined)
  const [section, setSection] = useState<string | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [draftKind, setDraftKind] = useState<'progress' | 'conclusion'>('progress')
  const [preview, setPreview] = useState<PreviewView | undefined>(undefined)
  const [previewError, setPreviewError] = useState<string | undefined>(undefined)

  const refreshTickets = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(BASE + '/api/tickets')
      if (!response.ok) throw new Error('HTTP ' + response.status)
      setSnapshot((await response.json()) as Snapshot)
      setError(undefined)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  const refreshSettings = useCallback(async (): Promise<void> => {
    try {
      setSettings(await fetchSettings())
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  const refreshModels = useCallback(async (): Promise<void> => {
    try {
      setCatalog(await fetchModels())
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  const onAct = useCallback((id: string, action: 'cancel' | 'retry'): void => {
    void postTicketAction(id, action, action === 'cancel' ? { reason: 'panel' } : {})
      .then(() => refreshTickets())
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
  }, [refreshTickets])

  useEffect(() => {
    void refreshTickets()
    void refreshSettings()
    // The stream is the fast path; the fetches above cover a shell without it.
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
  }, [refreshTickets, refreshSettings])

  // The catalog is only read by the settings view, so it is fetched on arrival
  // rather than on every dashboard load.
  useEffect(() => {
    if (view !== 'settings' || catalog !== undefined) return
    void refreshModels()
  }, [view, catalog, refreshModels])

  const openSettings = (id: string): void => {
    setSection(id)
    setView('settings')
  }

  const runPreview = (): void => {
    setPreviewError(undefined)
    void previewOutbound(draft, draftKind)
      .then((result) => setPreview(result))
      .catch((cause: unknown) => setPreviewError(cause instanceof Error ? cause.message : String(cause)))
  }

  const core = entryValue(settings, CORE_NS)
  const choice = choiceFrom(entryValue(settings, MODEL_NS))
  const modelText = (value: string): string => (value === '' ? '默认' : value)
  const tickets = [...snapshot.waiting, ...snapshot.working, ...snapshot.ended]

  return (
    <div className="s110">
      <style>{STYLES}</style>
      <div className="s110-top">
        <span className="s110-title">十一灵</span>
        <span className="s110-spacer" />
        <button
          className="s110-gear"
          type="button"
          aria-label="设置"
          aria-pressed={view === 'settings'}
          onClick={() => setView(view === 'settings' ? 'dashboard' : 'settings')}
        >
          <GearIcon />
        </button>
      </div>
      {error === undefined ? null : <div className="s110-error">{error}</div>}

      {view === 'settings' ? (
        <SettingsPage
          snapshot={settings}
          catalog={catalog}
          activeId={section}
          onSelect={setSection}
          onReload={() => {
            void refreshSettings()
            void refreshTickets()
          }}
          error={undefined}
        />
      ) : (
        <div className="s110-board">
          <section className="s110-card" data-wide>
            <header>票据</header>
            <div className="s110-figure">
              <span>{snapshot.waiting.length}<span className="s110-unit">等人</span></span>
              <span>{snapshot.working.length}<span className="s110-unit">在干</span></span>
              <span>{snapshot.ended.length}<span className="s110-unit">已结束</span></span>
            </div>
            {tickets.length === 0
              ? <div className="s110-empty">没有票据</div>
              : (
                <div className="s110-list">
                  {tickets.map((ticket) => <Row key={ticket.id} ticket={ticket} onAct={onAct} />)}
                </div>
              )}
          </section>

          <section className="s110-card">
            <header>
              <span>群策略</span>
              <span className="s110-spacer" />
              <button className="s110-link" type="button" onClick={() => openSettings(CORE_NS)}>改</button>
            </header>
            <dl className="s110-kv">
              <Summary label="群" ids={idList(core['allowGroups'])} />
              <Summary label="私聊" ids={idList(core['allowPrivate'])} />
              <Summary label="仅管理员" ids={idList(core['adminOnlyGroups'])} />
            </dl>
          </section>

          <button className="s110-card s110-cardlink" type="button" onClick={() => openSettings(MODEL_NS)}>
            <header>模型</header>
            <dl className="s110-kv">
              <dt>服务商</dt>
              <dd>{modelText(choice.provider)}</dd>
              <dt>模型</dt>
              <dd>{modelText(choice.model)}</dd>
              <dt>思考</dt>
              <dd>{modelText(choice.effort)}</dd>
            </dl>
          </button>

          <section className="s110-card">
            <header>出站预览</header>
            <textarea
              className="s110-input"
              rows={3}
              value={draft}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <div className="s110-actions">
              <select
                className="s110-input"
                value={draftKind}
                onChange={(event) => setDraftKind(event.currentTarget.value === 'conclusion' ? 'conclusion' : 'progress')}
              >
                <option value="progress">进度</option>
                <option value="conclusion">结论</option>
              </select>
              <button type="button" onClick={runPreview}>预览</button>
            </div>
            {previewError === undefined ? null : <div className="s110-error">{previewError}</div>}
            {preview === undefined
              ? null
              : (
                <div className="s110-result">
                  <span className="s110-badge" data-kind={preview.ok ? 'working' : 'waiting'}>{preview.kind}</span>
                  <pre className="s110-pre">{preview.message}</pre>
                </div>
              )}
          </section>
        </div>
      )}
    </div>
  )
}
