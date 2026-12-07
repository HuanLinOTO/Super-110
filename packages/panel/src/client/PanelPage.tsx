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
  botUrl,
  fetchChoices,
  fetchDebug,
  fetchImpressions,
  fetchModels,
  fetchSettings,
  fetchSources,
  reconnectSource,
  postTicketAction,
  resetSession,
  runDream,
  type ChoiceTable,
  type DebugView,
  type DreamView,
  type ImpressionBoard,
  type ModelCatalog,
  type SettingsSnapshot,
  type SourceHealth,
  type SourceKind,
} from './api.ts'
import { errorMessage } from './error.ts'
import { choiceFrom, effortsOf, modelLabel, modelOf, providerLabel } from './model-choice.ts'
import { CORE_NS, MODEL_NS } from './names.ts'
import { SettingsPage } from './SettingsPage.tsx'
import { STYLES } from './styles.ts'
import { BotChooser } from './BotChooser.tsx'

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

/** What the pill on a ticket says, and which colour it takes. */
interface Status {
  /** Drives the badge colour through `data-kind`. */
  readonly key: 'waiting' | 'working' | 'ready' | 'failed' | 'dropped' | 'ended'
  readonly zh: string
  readonly en: string
}

/**
 * The finished states, which are the ones a person actually reads for.
 *
 * A ticket's stage says how it ended ("ended"), not how it went — the answer to
 * "did this work" is in its last report. So the pill switches vocabulary at the
 * end of the lane instead of calling every finished ticket "已结束", which
 * would be true and useless.
 */
const ENDED_STATUS: Record<string, Status> = {
  ready: { key: 'ready', zh: '就绪', en: 'Ready' },
  failed: { key: 'failed', zh: '失败', en: 'Failed' },
  dropped: { key: 'dropped', zh: '放弃', en: 'Dropped' },
}

/** Which colour the badge takes; unknown stages are drawn as finished, not as live. */
function laneOf(stage: string): 'waiting' | 'working' | 'ended' {
  if (stage.startsWith('person/')) return 'waiting'
  if (stage === 'ended' || stage === 'unknown') return 'ended'
  return 'working'
}

/**
 * The pill for one ticket.
 *
 * @param ticket - the ticket as the board received it.
 * @returns the label and the colour key.
 */
function statusOf(ticket: TicketRow): Status {
  const lane = laneOf(ticket.stage)
  if (lane === 'ended') {
    const kind = ticket.latestReport?.kind
    return (kind === undefined ? undefined : ENDED_STATUS[kind]) ?? { key: 'ended', zh: '已结束', en: 'Ended' }
  }
  return lane === 'waiting'
    ? { key: 'waiting', zh: '等人', en: 'Waiting' }
    : { key: 'working', zh: '进行中', en: 'Working' }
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

/** Deleting the conversation: the one control here that destroys something. */
function TrashIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.8 4.3h10.4M6.3 4.3V3.1h3.4v1.2M4.2 4.3l.6 8.4a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.6-8.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** The way back out of a second-level view. */
function BackIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9.7 3.6 5.3 8l4.4 4.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** The way back out of a second-level view's sibling: a bug, for the internals. */
function BugIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5.7 5.6a2.3 2.3 0 0 1 4.6 0v3.3a2.3 2.3 0 0 1-4.6 0V5.6Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M5.7 6.6H3.4M12.6 6.6h-2.3M5.7 9.3H3.6M12.4 9.3h-2.1M6.6 3.9 5.5 2.4M9.4 3.9 10.5 2.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/**
 * A duration the way a person says it.
 *
 * @param ms - milliseconds.
 * @returns "不到 1 分钟", "42 分钟", "7 小时", "3 天 4 小时".
 */
function spanText(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '不到 1 分钟'
  if (minutes < 60) return minutes + ' 分钟'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + ' 小时'
  return Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 小时'
}

/**
 * One ticket.
 *
 * Two shapes, one component: on the board it is the *only* ticket shown and the
 * whole card opens the list ({@link onOpen}); inside the list it is one row of
 * many and carries the two actions ({@link onAct}). The actions never appear on
 * the board's card — it is already a button, and a button inside a button is
 * not a card a person can aim at.
 */
function TicketCard({ ticket, onAct, onOpen, count }: {
  readonly ticket: TicketRow
  readonly onAct?: (id: string, action: 'cancel' | 'retry') => void
  readonly onOpen?: () => void
  readonly count?: number
}): ReactElement {
  const status = statusOf(ticket)
  const thread = ticket.threads[0]
  const place = thread === undefined
    ? ''
    : [thread.channelName, thread.channel + ':' + thread.channelId].filter((part) => part !== undefined && part !== '').join(' ')
  const report = ticket.latestReport
  const live = laneOf(ticket.stage) !== 'ended'
  const content = (
    <>
      <div className="s110-tickethead">
        <span className="s110-badge" data-kind={status.key}>{status.zh} ({status.en})</span>
        <span className="s110-meta">{ticket.id}{place === '' ? '' : ' · ' + place}</span>
        <span className="s110-spacer" />
        {onOpen === undefined
          /* Hidden until the card is under the pointer: a list's job is to be
             read, and two buttons per ticket drown the one line that matters.
             Keyboard focus brings them back (focus-within). */
          ? (
            <span className="s110-actions s110-ticketact">
              {live && onAct !== undefined
                ? <button type="button" onClick={() => onAct(ticket.id, 'cancel')}>停</button>
                : null}
              {onAct === undefined ? null : <button type="button" onClick={() => onAct(ticket.id, 'retry')}>重跑</button>}
            </span>
          )
          : <span className="s110-open">{count} ›</span>}
      </div>
      <div className="s110-goal" title={ticket.goal}>{ticket.goal}</div>
      {report === undefined
        ? null
        : <div className="s110-report" title={report.text}>{report.kind} · {report.text}</div>}
    </>
  )
  if (onOpen !== undefined) {
    return (
      <button className="s110-ticket s110-ticketopen" type="button" onClick={onOpen}>
        {content}
      </button>
    )
  }
  return <article className="s110-ticket">{content}</article>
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

/**
 * One labelled address list on the policy card.
 *
 * One address per row, in full: a conversation's address is
 * `source:instance:channel:channelId` and is the only way to tell two chats
 * apart, so a summary that truncated it would be a row nobody can check.
 *
 * @param props - the label, and the addresses as the config spells them.
 * @returns the group.
 */
function PolicyGroup({ label, ids }: { readonly label: string; readonly ids: readonly string[] }): ReactElement {
  return (
    <div>
      <h4>{label}</h4>
      {ids.length === 0
        ? <p>无</p>
        : (
          <ul>
            {ids.map((id) => <li key={id}>{id}</li>)}
          </ul>
        )}
    </div>
  )
}

/**
 * Draw the dashboard.
 *
 * @param props - the child-slot render face, when the shell supplies one.
 * @returns the ticket board and its three summary cards.
 */
export function PanelPage(): ReactElement {
  return <BotChooser render={(botId) => <BotPanelPage key={botId} botId={botId} />} />
}

function BotPanelPage({ botId }: { botId: string }): ReactElement {
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY)
  const [error, setError] = useState<string | undefined>(undefined)
  const [view, setView] = useState<'dashboard' | 'tickets' | 'settings' | 'debug'>('dashboard')
  const [debug, setDebug] = useState<DebugView | undefined>(undefined)
  const [dossiers, setDossiers] = useState<ImpressionBoard | undefined>(undefined)
  const [dream, setDream] = useState<DreamView | undefined>(undefined)
  const [dreamError, setDreamError] = useState<string | undefined>(undefined)
  const [dreaming, setDreaming] = useState(false)
  const [settings, setSettings] = useState<SettingsSnapshot | undefined>(undefined)
  const [catalog, setCatalog] = useState<ModelCatalog | undefined>(undefined)
  const [choices, setChoices] = useState<ChoiceTable | undefined>(undefined)
  const [sources, setSources] = useState<readonly SourceHealth[]>([])
  const [kinds, setKinds] = useState<readonly SourceKind[]>([])
  const [section, setSection] = useState<string | undefined>(undefined)
  // Two steps, not a dialog: the first click arms, the second one deletes.
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const refreshTickets = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(botUrl('/api/tickets', botId))
      if (!response.ok) throw new Error('HTTP ' + response.status)
      setSnapshot((await response.json()) as Snapshot)
      setError(undefined)
    } catch (cause: unknown) {
      setError(errorMessage(cause))
    }
  }, [botId])

  const dropConversation = useCallback(async (): Promise<void> => {
    try {
      await resetSession(botId)
      setConfirmingDelete(false)
      await refreshTickets()
    } catch (cause: unknown) {
      setError(errorMessage(cause))
    }
  }, [botId, refreshTickets])

  const refreshSettings = useCallback(async (): Promise<void> => {
    try {
      setSettings(await fetchSettings(botId))
    } catch (cause: unknown) {
      setError(errorMessage(cause))
    }
  }, [botId])

  const refreshModels = useCallback(async (): Promise<void> => {
    try {
      setCatalog(await fetchModels(botId))
    } catch (cause: unknown) {
      setError(errorMessage(cause))
    }
  }, [botId])

  const refreshChoices = useCallback(async (): Promise<void> => {
    try {
      setChoices(await fetchChoices(botId))
    } catch (cause: unknown) {
      setError(errorMessage(cause))
    }
  }, [botId])

  const refreshSources = useCallback(async (): Promise<void> => {
    try {
      const report = await fetchSources(botId)
      setSources(report.sources)
      setKinds(report.kinds)
    } catch (cause: unknown) {
      setError(errorMessage(cause))
    }
  }, [botId])

  // Read on arrival, like health and for the same reason: these numbers answer
  // "right now", and a cached one is a comfortable lie.
  const refreshDebug = useCallback(async (): Promise<void> => {
    try {
      setDebug(await fetchDebug(botId))
      setError(undefined)
    } catch (cause: unknown) {
      setError(errorMessage(cause))
    }
  }, [botId])

  // Sibling of the debug read, not part of it: the dossiers are a directory of
  // files rather than a number, and a deployment without the package answers
  // with an empty board instead of failing the whole view.
  const refreshImpressions = useCallback(async (): Promise<void> => {
    try {
      setDossiers(await fetchImpressions(botId))
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [botId])

  // A dream is a whole model session, so the button stays disabled until it
  // answers; the debug read that follows is what turns the fresh memory state
  // into what the cards show.
  const startDream = useCallback((): void => {
    setDreamError(undefined)
    setDreaming(true)
    void runDream(botId)
      .then((result) => {
        setDream(result)
        return refreshDebug()
      })
      .catch((cause: unknown) => setDreamError(errorMessage(cause)))
      .finally(() => setDreaming(false))
  }, [botId, refreshDebug])

  // Restarting an adapter is a request, not a guess: the page asks the host and
  // then re-reads the health it just disturbed, so the dot moves on its own
  // instead of waiting for the next tick.
  const reconnect = useCallback((kind: string, instance: string): void => {
    void (async () => {
      try {
        await reconnectSource(kind, instance, botId)
        await refreshSources()
        setError(undefined)
      } catch (cause: unknown) {
        setError(errorMessage(cause))
      }
    })()
  }, [botId, refreshSources])

  const onAct = useCallback((id: string, action: 'cancel' | 'retry'): void => {
    void postTicketAction(id, action, action === 'cancel' ? { reason: 'panel' } : {}, botId)
      .then(() => refreshTickets())
      .catch((cause: unknown) => setError(errorMessage(cause)))
  }, [botId, refreshTickets])

  useEffect(() => {
    void refreshTickets()
    void refreshSettings()
    // The stream is the fast path; the fetches above cover a shell without it.
    if (typeof EventSource === 'undefined') return undefined
    const stream = new EventSource(botUrl('/api/events', botId))
    stream.onmessage = (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data)) as { tickets?: Snapshot }
        if (data.tickets !== undefined) setSnapshot(data.tickets)
      } catch {
        // A malformed frame is not worth dropping the last good one over.
      }
    }
    return () => stream.close()
  }, [botId, refreshTickets, refreshSettings])

  useEffect(() => {
    if (view === 'settings') void refreshSettings()
  }, [view, refreshSettings])

  // Both are only read by the settings view, so they are fetched on arrival
  // rather than on every dashboard load.
  useEffect(() => {
    if (view !== 'settings') return
    if (catalog === undefined) void refreshModels()
    if (choices === undefined) void refreshChoices()
    // Health is not cached: it is the answer to "right now", and a stale one is
    // worse than none.
    void refreshSources()
  }, [view, catalog, choices, refreshModels, refreshChoices, refreshSources])

  useEffect(() => {
    if (view !== 'debug') return
    void refreshDebug()
    void refreshImpressions()
  }, [view, refreshDebug, refreshImpressions])

  const openSettings = (id: string): void => {
    setSection(id)
    setView('settings')
  }

  const core = entryValue(settings, CORE_NS)
  // The two lists mean opposite things under a denylist, so the card has to say
  // which way it is reading them.
  const denylist = core['listenMode'] === 'denylist'
  const choice = choiceFrom(entryValue(settings, MODEL_NS))
  // Ids are what the config stores; names are what the catalog published for
  // them. Showing the id when a name exists is how "newapi" survived on screen
  // long after the row said New API.
  const route = catalog?.providers.find((candidate) => candidate.id === choice.provider)
  const model = modelOf(catalog, choice.provider, choice.model)
  const effort = effortsOf(catalog, choice.provider, choice.model).find((candidate) => candidate.id === choice.effort)
  const modelText = (value: string, name?: string): string =>
    name === undefined || name === '' ? (value === '' ? '默认' : value) : name
  const tickets = [...snapshot.waiting, ...snapshot.working, ...snapshot.ended]
  // The board shows one ticket: the first one that wants a person, then the one
  // being worked on, then the most recently finished. The list is already in
  // that order, so "first" is the whole rule.
  const featured = tickets[0]
  const memory = debug?.memory

  return (
    <div className="s110">
      <style>{STYLES}</style>
      <div className="s110-top">
        <span className="s110-topleft">
          {view === 'dashboard'
            ? null
            : (
              <button className="s110-back" type="button" aria-label="返回" onClick={() => setView('dashboard')}>
                <BackIcon />
              </button>
            )}
          <span className="s110-title">{view === 'tickets' ? '票据' : view === 'debug' ? '调试' : '十一灵'}</span>
        </span>
        <span className="s110-spacer" />
        <div className="s110-stats">
          <span className="s110-stat"><b>{snapshot.waiting.length}</b><i>等人</i></span>
          <span className="s110-stat" data-live=""><b>{snapshot.working.length}</b><i>正在</i></span>
          <span className="s110-stat"><b>{snapshot.ended.length}</b><i>已结束</i></span>
        </div>
        {confirmingDelete
          ? (
            <span className="s110-confirm">
              <button className="s110-danger" type="button" onClick={() => void dropConversation()}>
                删除对话
              </button>
              <button className="s110-plain" type="button" onClick={() => setConfirmingDelete(false)}>
                取消
              </button>
            </span>
          )
          : (
            <button
              className="s110-gear"
              type="button"
              aria-label="删除对话"
              onClick={() => setConfirmingDelete(true)}
            >
              <TrashIcon />
            </button>
          )}
        <button
          className="s110-gear"
          type="button"
          aria-label="调试"
          aria-pressed={view === 'debug'}
          onClick={() => setView(view === 'debug' ? 'dashboard' : 'debug')}
        >
          <BugIcon />
        </button>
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
          botId={botId}
          snapshot={settings}
          catalog={catalog}
          choices={choices}
          sources={sources}
          kinds={kinds}
          onReconnect={reconnect}
          activeId={section}
          onSelect={setSection}
          onReload={() => {
            void refreshSettings()
            void refreshTickets()
          }}
          error={undefined}
        />
      ) : view === 'tickets' ? (
        /* The full list: one column, no rail. Reports are the reason a person
           came here, and a card in a 300px context column is not a report. */
        <div className="s110-main" data-single="">
          {tickets.length === 0
            ? <div className="s110-empty">没有票据</div>
            : tickets.map((ticket) => <TicketCard key={ticket.id} ticket={ticket} onAct={onAct} />)}
        </div>
      ) : view === 'debug' ? (
        /* The internals, in the order they are read: what this process is, what
           it remembers, and the one action worth pressing from here. */
        <div className="s110-main" data-single="">
          <div className="s110-col" data-debug="">
            <section className="s110-card">
              <header><span>运行时</span></header>
              <dl className="s110-kv" data-left="">
                <dt>会话</dt>
                <dd title={debug?.sessionId}>{debug?.sessionId ?? '—'}</dd>
                <dt>状态目录</dt>
                <dd title={debug?.stateDir}>{debug?.stateDir ?? '—'}</dd>
                <dt>运行</dt>
                <dd>{debug === undefined ? '—' : spanText(debug.uptimeMs)}</dd>
              </dl>
            </section>

            <section className="s110-card">
              <header><span>记忆</span></header>
              <dl className="s110-kv" data-left="">
                <dt>收件箱</dt>
                <dd>{memory === undefined ? '—' : memory.inboxLines + ' 条'}</dd>
                <dt>规则</dt>
                <dd>{memory === undefined ? '—' : memory.topics + ' 条'}</dd>
                <dt>上次做梦</dt>
                <dd>
                  {memory?.lastSuccessAt === undefined
                    ? '从没'
                    : spanText(Date.now() - memory.lastSuccessAt) + '前'}
                </dd>
              </dl>
            </section>

            <section className="s110-card">
              <header>
                <span>做梦</span>
                <span className="s110-spacer" />
                {memory === undefined
                  ? null
                  : (
                    <button className="s110-link" type="button" disabled={dreaming} onClick={startDream}>
                      {dreaming ? '做梦…' : '做梦'}
                    </button>
                  )}
              </header>
              {memory === undefined
                ? <div className="s110-meta">这个部署没有做梦插件</div>
                : (
                  <div className="s110-meta">
                    {memory.dueReasons.length === 0 ? '没有值得做梦的信号' : memory.dueReasons.join(' · ')}
                  </div>
                )}
              {dreamError === undefined ? null : <div className="s110-error">{dreamError}</div>}
              {dream === undefined
                ? null
                : dream.ran === false
                  ? <div className="s110-meta">{dream.reason}</div>
                  : (
                    <>
                      <div className="s110-meta">
                        {dream.events} 条事件 · {dream.tickets} 张票据 · {dream.wrote ? '写出候选' : '没有可固化的东西'}
                      </div>
                      {dream.wrote ? <pre className="s110-pre">{dream.candidates}</pre> : null}
                      <div className="s110-path" title={dream.outputPath}>{dream.outputPath}</div>
                    </>
                  )}
            </section>

            <section className="s110-card" data-wide="">
              <header><span>人物</span></header>
              {dossiers === undefined
                ? <div className="s110-empty">读不到</div>
                : dossiers.people.length === 0
                  ? <div className="s110-meta">还没有人物档案</div>
                  : dossiers.people.map((row) => (
                    /* One person, one row, one impression. The row states who and
                       what the bot thinks of them at a glance; the paragraph is
                       the card's only content and opens on the row it belongs to. */
                    <details className="s110-dossier" key={row.person}>
                      <summary>
                        <span className="s110-dossier-name">{row.name === '' ? row.person : row.name}</span>
                        <span className="s110-dossier-lead">{row.impression}</span>
                        <span className="s110-dossier-meta">{row.updated}</span>
                      </summary>
                      <p className="s110-impression">{row.impression}</p>
                      <div className="s110-meta">
                        {row.person}
                        {row.evidence.length === 0 ? ' · 没有证据' : ' · 证据 ' + row.evidence.map((item) => item.id).join(' ')}
                      </div>
                    </details>
                  ))}
              {dossiers?.root === undefined
                ? null
                : <div className="s110-path" title={dossiers.root}>{dossiers.root}</div>}
            </section>
          </div>
        </div>
      ) : (
        <div className="s110-main">
          <div className="s110-col">
            {featured === undefined
              ? <div className="s110-empty">没有票据</div>
              : <TicketCard ticket={featured} onOpen={() => setView('tickets')} count={tickets.length} />}

            <div className="s110-pair">
              <button className="s110-card s110-cardlink" type="button" onClick={() => openSettings(MODEL_NS)}>
                <header>模型配置</header>
                <dl className="s110-kv">
                  <dt>服务商</dt>
                  <dd>{modelText(choice.provider, route === undefined ? undefined : providerLabel(route))}</dd>
                  <dt>模型</dt>
                  <dd>{modelText(choice.model, model === undefined ? undefined : modelLabel(model))}</dd>
                  <dt>思考</dt>
                  <dd>{modelText(choice.effort, effort?.name)}</dd>
                </dl>
              </button>
            </div>
          </div>

          <section className="s110-card">
            <header>
              <span>{denylist ? '谁能用 · 黑名单' : '谁能用 · 白名单'}</span>
              <span className="s110-spacer" />
              <button className="s110-link" type="button" onClick={() => openSettings(CORE_NS)}>修改</button>
            </header>
            <div className="s110-policy">
              <PolicyGroup label="会话" ids={idList(core['listen'])} />
              <PolicyGroup label="仅管理员" ids={idList(core['adminOnlyGroups'])} />
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
