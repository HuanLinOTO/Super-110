/**
 * The JSON this half reads and writes.
 *
 * Written down here rather than imported from the server half: the client
 * bundle is browser code, so importing `routes.ts` would drag node builtins
 * into it. The contract is the JSON, so the JSON is the type surface — one
 * file to edit when a field moves.
 *
 * @module @super110/panel/client/api
 */

import type { PanelBot } from '../contract.ts'
import { errorMessage } from './error.ts'

/** Mount point of the server half; keep in step with its `Config.path`. */
export const BASE = '/super110'

export function botUrl(path: string, botId: string): string {
  return BASE + path + (path.includes('?') ? '&' : '?') + 'botId=' + encodeURIComponent(botId)
}

export async function fetchBots(signal: AbortSignal): Promise<readonly PanelBot[]> {
  return (await readJson<{ bots: PanelBot[] }>(await fetch(BASE + '/api/bots', { signal }), '读取 Bot')).bots
}

/** One config row as `GET /api/settings` reports it. */
export interface ConfigEntry {
  /** Profile patch row id, for example `super110-core`. */
  readonly ns: string
  /** Schemastery schema as `toJSON()` shaped it (flat `refs` graph when the server stringified it). */
  readonly schema: unknown
  /** Current values, secrets already redacted by the server. */
  readonly value: unknown
  /** Revision last seen, sent back on write so a concurrent edit is refused instead of overwritten. */
  readonly revision: string
}

/** A titled block of one row's fields, claimed with the section. */
export interface SettingsGroup {
  /** Row id whose fields this block draws. */
  readonly row: string
  readonly title: string
  /** Top-level field names; a field left out lands in a trailing block. */
  readonly fields: readonly string[]
}

/** One group of config rows, in sidebar order. */
export interface SettingsSection {
  readonly id: string
  readonly title: string
  readonly order: number
  /** Rail block this entry belongs to; absent is the deployment's own block. */
  readonly group?: string
  readonly entries: readonly ConfigEntry[]
  /** Field blocks inside a row. Empty or absent draws one flat column. */
  readonly groups?: readonly SettingsGroup[]
}

/** The whole settings document. */
export interface SettingsSnapshot {
  /** Absolute path of the profile patch file, shown so a person can find it in an editor. */
  readonly documentPath: string
  readonly sections: readonly SettingsSection[]
}

/** One reasoning level a model publishes. */
export interface ModelEffort {
  readonly id: string
  readonly name: string
}

/** One model on a provider route. */
export interface ModelInfo {
  readonly id: string
  readonly name: string
  /** Absent means the model takes no reasoning level at all. */
  readonly efforts?: readonly ModelEffort[]
  readonly defaultEffort?: string
}

/** One provider route in the host catalog. */
export interface ProviderInfo {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelInfo[]
}

/** The host model catalog. */
export interface ModelCatalog {
  readonly providers: readonly ProviderInfo[]
  /** Routes that failed to enumerate; they are reported, not thrown, so one dead route keeps the rest usable. */
  readonly failures: readonly unknown[]
}

/** One registered source kind and its configured instance names. */
export interface SourceKind {
  readonly kind: string
  readonly instances: readonly string[]
}

/** One live source's health, as its card draws it. */
export interface SourceHealth {
  readonly kind: string
  readonly instance: string
  /** Absent when the source keeps no self-description. */
  readonly status?: {
    readonly link: 'up' | 'connecting' | 'down'
    readonly detail?: string
    readonly inboundPerMinute: number
    readonly outboundPerMinute: number
    readonly self?: {
      readonly id: string
      readonly name: string
      readonly avatar?: string
    }
    readonly endpoint?: string
  }
}

/** One choice a config field offers, when its value domain lives in the host rather than in the schema. */
export interface ChoiceOption {
  readonly value: string
  readonly label: string
}

/** Choice lists keyed by the schema `role` that asks for one. */
export type ChoiceTable = Readonly<Record<string, readonly ChoiceOption[]>>

/** Result of forgetting the conversation. */
export interface ResetView {
  /** Id of the session that replaced it. */
  readonly sessionId: string
  /** Tickets that went with it. */
  readonly tickets: number
}

/** What the debug view reads. */
export interface DebugView {
  /** Absent when the server could not name its conversation. */
  readonly sessionId?: string
  readonly stateDir?: string
  /** Milliseconds the bot process has been up. */
  readonly uptimeMs: number
  /** Absent when no dreaming plugin is mounted in this deployment. */
  readonly memory?: {
    readonly inboxLines: number
    readonly topics: number
    readonly lastSuccessAt?: number
    readonly dueReasons: readonly string[]
  }
}

/** One dream's outcome, flattened by the server. */
export interface DreamView {
  readonly ran: boolean
  readonly reason: string
  /** False when a run read events and wrote nothing; not the same as failing. */
  readonly wrote: boolean
  readonly candidates: string
  readonly outputPath: string
  readonly events: number
  readonly tickets: number
}

/** Outcome of a settings write, flattened so every branch is easy to show. */
export interface SaveResult {
  readonly ok: boolean
  /** True when the revision no longer matches; the page reloads instead of retrying. */
  readonly conflict: boolean
  readonly message: string
  readonly revision?: string
}

/** Read a JSON response or fail with the status. */
async function readJson<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) throw new Error(what + ': HTTP ' + response.status)
  return (await response.json()) as T
}

/**
 * Read every config row.
 *
 * @returns the settings document.
 */
export async function fetchSettings(botId = 'default'): Promise<SettingsSnapshot> {
  return readJson<SettingsSnapshot>(await fetch(botUrl('/api/settings', botId)), '读取设置')
}

/**
 * Forget the conversation and start a new one.
 *
 * @returns the id of the session that replaced it.
 */
export async function resetSession(botId = 'default'): Promise<ResetView> {
  return readJson<ResetView>(await fetch(botUrl('/api/session/reset', botId), { method: 'POST' }), '删除对话')
}

/**
 * Read the bot's internals for the debug view.
 *
 * @returns the resident conversation, the state directory and the memory run.
 */
export async function fetchDebug(botId = 'default'): Promise<DebugView> {
  return readJson<DebugView>(await fetch(botUrl('/api/debug', botId)), '读取调试信息')
}

/** One person's dossier, as the card draws it. */
export interface ImpressionRow {
  readonly person: string
  readonly name: string
  /** `platform` | `thread`. */
  readonly scope: string
  readonly updated: string
  readonly traits: readonly string[]
  readonly evidence: readonly { readonly id: string; readonly role?: string }[]
}

/** Every live dossier, plus where the files live. */
export interface ImpressionBoard {
  readonly people: readonly ImpressionRow[]
  readonly root?: string
}

/**
 * Read who the bot thinks it is talking to.
 *
 * @returns the dossiers, newest first.
 */
export async function fetchImpressions(botId: string): Promise<ImpressionBoard> {
  return readJson<ImpressionBoard>(await fetch(botUrl('/api/impressions', botId)), '读取人物档案')
}

/**
 * Run one dream and wait for it.
 *
 * No timeout: a dream is a whole model session, and a page that gave up halfway
 * would report a failure that is still running. The read that follows is what
 * keeps the result once the request is done.
 *
 * @returns what the dream wrote.
 */
export async function runDream(botId = 'default'): Promise<DreamView> {
  return readJson<DreamView>(await fetch(botUrl('/api/dream', botId), { method: 'POST' }), '做梦')
}

/**
 * Read the host model catalog.
 *
 * @returns providers and the routes that failed.
 */
export async function fetchModels(botId = 'default'): Promise<ModelCatalog> {
  return readJson<ModelCatalog>(await fetch(botUrl('/api/models', botId)), '读取模型')
}

/**
 * Read what each live source says about itself.
 *
 * @returns one row per running source.
 */
/** What the panel knows about adapters: what is running, and what exists. */
export interface SourceReport {
  /** Live instances, each measuring itself. */
  readonly sources: readonly SourceHealth[]
  /** Every registered kind, including the ones with nothing running. */
  readonly kinds: readonly SourceKind[]
}

/** Read what each live source says about itself, and which kinds exist at all. */
export async function fetchSources(botId = 'default'): Promise<SourceReport> {
  const body = await readJson<SourceReport>(await fetch(botUrl('/api/sources', botId)), '读取适配器状态')
  return { sources: body.sources ?? [], kinds: body.kinds ?? [] }
}

/**
 * Tear one adapter down and bring it back up.
 *
 * @param kind - source kind, e.g. `onebot`.
 * @param instance - configured instance name.
 */
export async function reconnectSource(kind: string, instance: string, botId = 'default'): Promise<void> {
  const response = await fetch(botUrl('/api/sources/' + encodeURIComponent(kind) + '/' + encodeURIComponent(instance) + '/reconnect', botId), { method: 'POST' })
  await readJson<{ ok: boolean }>(response, '重连适配器')
}

/**
 * Read the value domains the host owns: agent presets and permission presets.
 *
 * @returns one list per schema role that has one.
 */
export async function fetchChoices(botId = 'default'): Promise<ChoiceTable> {
  return readJson<ChoiceTable>(await fetch(botUrl('/api/choices', botId)), '读取可选项')
}

/**
 * Merge a patch into one config row.
 *
 * A conflict is a normal answer here, not an exception: the page shows it and
 * reloads, because the other writer's value is the newer truth.
 *
 * @param ns - profile patch row id.
 * @param patch - fields the person actually changed.
 * @param revision - the revision the form was built from.
 * @returns what the server said, flattened.
 */
export async function saveSettings(
  ns: string,
  patch: Record<string, unknown>,
  revision: string,
  botId = 'default',
): Promise<SaveResult> {
  let response: Response
  try {
    response = await fetch(botUrl('/api/settings/' + encodeURIComponent(ns), botId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch, revision }),
    })
  } catch (cause: unknown) {
    return { ok: false, conflict: false, message: errorMessage(cause) }
  }
  if (response.ok) {
    const body = (await response.json()) as { revision?: unknown }
    // The host answers with the row's post-write fingerprint, which is a hex
  // string: keeping the old one would fail the very next save with a conflict.
  const next = typeof body.revision === 'string' ? body.revision : revision
    return { ok: true, conflict: false, message: '', revision: next }
  }
  const body = (await response.json().catch(() => ({}))) as { message?: unknown; error?: unknown }
  const message = typeof body.message === 'string' && body.message !== ''
    ? body.message
    : 'HTTP ' + response.status
  return { ok: false, conflict: response.status === 409, message }
}

/** A conversation's full address, as the timeline draws it. */
export interface FlowThread {
  readonly source: string
  readonly instance: string
  readonly channel: string
  readonly channelId: string
  readonly channelName?: string
}

/** One line of the message ledger, as the timeline draws it. */
export interface MessageRecordView {
  /** Epoch milliseconds. */
  readonly at: number
  readonly direction: 'in' | 'out'
  readonly thread: {
    readonly source: string
    readonly instance: string
    readonly channel: string
    readonly channelId: string
    readonly channelName?: string
  }
  /** Who sent an inbound message; absent on the way out. */
  readonly sender?: { readonly id: string; readonly name: string }
  readonly text: string
  readonly attachments: number
  /** Inbound: the gate's decision. Outbound: `sent` or `failed`. */
  readonly verdict: string
  readonly messageId?: string
  /** Why a delivery failed. */
  readonly note?: string
  /** Inbound only: whether the message named the bot. */
  readonly addressed?: boolean
  /** Inbound only: `person` or `bot`, as the platform reported it. */
  readonly origin?: string
}

/** One message from the conversation a trigger landed in, before the trigger. */
export interface FlowContextView {
  readonly at: number
  readonly who: string
  readonly text: string
}

/** One inbound message on the timeline. */
export interface FlowInboundView {
  readonly kind: 'in'
  readonly at: number
  readonly thread: FlowThread
  readonly sender?: { readonly id: string; readonly name: string }
  readonly text: string
  readonly attachments: number
  readonly verdict: string
  readonly messageId?: string
  readonly addressed?: boolean
  readonly origin?: string
  /** The conversation that led up to this message, oldest first. */
  readonly context?: readonly FlowContextView[]
}

/** One outbound message on the timeline. */
export interface FlowOutboundView {
  readonly kind: 'out'
  readonly at: number
  readonly thread: FlowThread
  readonly text: string
  readonly attachments: number
  readonly verdict: string
  readonly messageId?: string
  readonly note?: string
}

/** One ticket handed to a worker. */
export interface FlowDispatchView {
  readonly kind: 'dispatch'
  readonly at: number
  readonly ticketId: string
  readonly goal: string
  readonly stage: string
  readonly status: 'open' | 'ended'
  readonly threads: readonly {
    readonly key: string
    readonly channel: string
    readonly channelId: string
    readonly channelName?: string
  }[]
  readonly latestReport?: {
    readonly kind: string
    readonly text: string
    readonly at: number
  }
}

/** One row of the timeline: something arrived, was delegated, or left. */
export type FlowEntryView = FlowInboundView | FlowOutboundView | FlowDispatchView

/**
 * Read the timeline, newest first.
 *
 * @param limit - how many rows to ask for.
 * @returns what arrived, what was delegated, and what left.
 */
export async function fetchFlow(limit = 80, botId = 'default'): Promise<readonly FlowEntryView[]> {
  const body = await readJson<{ flow?: FlowEntryView[] }>(
    await fetch(botUrl('/api/flow?limit=' + String(limit), botId)),
    '读取消息轨迹',
  )
  return body.flow ?? []
}

/**
 * Send one ticket action.
 *
 * @param id - ticket id.
 * @param action - `cancel` or `retry`.
 * @param body - request body; cancel needs a reason.
 * @returns nothing; the caller refreshes the board.
 */
export async function postTicketAction(
  id: string,
  action: 'cancel' | 'retry',
  body: unknown = {},
  botId = 'default',
): Promise<void> {
  const response = await fetch(botUrl('/api/tickets/' + encodeURIComponent(id) + '/' + action, botId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error('HTTP ' + response.status)
}
