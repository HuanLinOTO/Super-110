/**
 * The HTTP surface under the configured prefix.
 *
 * One handler owns every route, because that is what a `prefix` registration
 * gives: a single function and full control of the response. Writes validate
 * before they touch the service and answer with the state they produced, so the
 * page never has to guess whether a click landed.
 *
 * @module @super110/panel/routes
 */

import { Buffer } from 'node:buffer'
import { uptime } from 'node:process'
import type {
  AgentPresetService,
  ConfigEditorService,
  DreamRunView,
  GroupPolicyView,
  LlmService,
  MemoryStateView,
  PanelBotRegistry,
  PanelRequest,
  PanelResponse,
  PanelService,
  PermissionPresetService,
} from './contract.ts'
import {
  buildSections,
  createSectionRegistry,
  describeChoices,
  describeModels,
  readRow,
  readRows,
  revisionOf,
  stripMasked,
  type SectionRegistry,
} from './settings.ts'
import { mergeFlow } from './flow.ts'
import { impressionsOf, sectionsOf, type TicketSections } from './views.ts'
import { accept, parseCancel, parseSettingsWrite, reject, type Validated } from './validate.ts'
import { errorMessage } from '@super110/core'

/** A request body larger than this is refused rather than buffered. */
const MAX_BODY_BYTES = 64 * 1024

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
const HTML_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }

/**
 * What this route still owns: telling a person where the panel is.
 *
 * There used to be a second, hand-written UI here — no framework, inline CSS,
 * its own DOM code. It drifted the moment the real one changed: the board grew
 * a single-ticket layout and a second-level list that never reached it, so
 * `GET /super110` showed an older product than the sidebar did, with no delete
 * control and no counts. Two renditions of one panel is one too many, and the
 * hand-written one is the copy nobody was looking at.
 */
const LANDING = [
  '<!doctype html>',
  '<html lang="zh"><head><meta charset="utf-8"><title>Super-110</title>',
  '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText;',
  'font:14px/1.7 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif}p{margin:0;opacity:.65}</style></head>',
  '<body><p>十一灵在侧栏的「十一灵」里。</p></body></html>',
].join('')
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
}

/** What the panel needs to answer. */
export interface PanelOptions {
  readonly service: PanelService
  /** Route prefix the page is served under, e.g. `/super110`. */
  readonly base: string
  /** Finished tickets still shown. */
  readonly endedLimit: number
  /** How often an open event stream re-reads the board. */
  readonly sseIntervalMs: number
  /**
   * The host config editor.
   *
   * Optional because a headless deployment has no profile document to edit: the
   * settings routes then answer "nothing configured" rather than taking the
   * whole panel down.
   */
  readonly configEditor?: ConfigEditorService | undefined
  /** The host model catalog; optional for the same reason. */
  readonly llm?: LlmService | undefined
  /** The host agent-preset roster; optional for the same reason. */
  readonly agentPresets?: AgentPresetService | undefined
  /** The host permission-preset catalog; optional for the same reason. */
  readonly permissionPresets?: PermissionPresetService | undefined
  /** Where plugins announce their config sections. */
  readonly registry?: SectionRegistry | undefined
}

/** The mounted panel. */
export interface Panel {
  readonly handler: (req: PanelRequest, res: PanelResponse) => Promise<void>
  /** Push the current state to every open stream, without waiting for the tick. */
  notify(): void
  /** Drop every stream and stop the timer. */
  close(): void
  /** Open event streams, for diagnostics and tests. */
  connections(): number
}

/** What one event stream pushes. */
export interface EventFrame {
  readonly tickets: TicketSections
  readonly groups: GroupPolicyView
}

/** What the debug view draws: the resident conversation, its state, and the memory. */
export interface DebugView {
  /** Id of the conversation the bot is in; absent on a bare test double. */
  readonly sessionId?: string
  /** Absolute path of the state tree; absent on a bare test double. */
  readonly stateDir?: string
  /** Milliseconds this process has been up. */
  readonly uptimeMs: number
  /** Absent when no dreaming plugin is mounted. */
  readonly memory?: MemoryStateView
}

/** One dream's outcome, flattened so every branch is visible on the page. */
export interface DreamView {
  readonly ran: boolean
  readonly reason: string
  /** False when a run read events and wrote nothing — not the same as failing. */
  readonly wrote: boolean
  readonly candidates: string
  readonly outputPath: string
  readonly events: number
  readonly tickets: number
}

/**
 * Assemble the debug view.
 *
 * @param service - the orchestration service.
 * @returns what the page's three cards draw.
 */
export function debugView(service: PanelService): DebugView {
  const memory = service.dreaming?.inspect()
  return {
    ...(service.session === undefined ? {} : { sessionId: service.session.sessionId }),
    ...(service.stateDir === undefined ? {} : { stateDir: service.stateDir }),
    uptimeMs: Math.round(uptime() * 1000),
    ...(memory === undefined ? {} : { memory }),
  }
}

/**
 * Flatten one dream for the page.
 *
 * @param result - what the engine returned.
 * @returns the same facts, with the empty branches made explicit.
 */
export function dreamView(result: DreamRunView): DreamView {
  return {
    ran: result.ran,
    reason: result.reason ?? '',
    wrote: result.wrote,
    candidates: result.candidates,
    outputPath: result.outputPath ?? '',
    events: result.events ?? 0,
    tickets: result.tickets ?? 0,
  }
}

/**
 * Make a configured prefix absolute and slash-free, as the host route wants it.
 *
 * @param raw - the configured path.
 * @returns `/something`, never a trailing slash.
 */
export function normalizeBase(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return '/super110'
  const prefixed = trimmed.startsWith('/') ? trimmed : '/' + trimmed
  const stripped = prefixed.replace(/\/+$/, '')
  return stripped === '' ? '/' : stripped
}

/**
 * Strip the prefix from a request pathname.
 *
 * @param pathname - the request path.
 * @param base - the normalized prefix.
 * @returns the part after the prefix, or `undefined` when the path is outside it.
 */
export function restOf(pathname: string, base: string): string | undefined {
  if (pathname === base) return ''
  const boundary = base.endsWith('/') ? base : base + '/'
  if (!pathname.startsWith(boundary)) return undefined
  return pathname.slice(boundary.length - 1)
}

/**
 * Read a request body as text, with a hard ceiling.
 *
 * @param req - the request.
 * @returns the body text, or why it was refused.
 */
async function readText(req: PanelRequest): Promise<Validated<string>> {
  const iterate = req[Symbol.asyncIterator]
  if (iterate === undefined) return accept('')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<unknown>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, error: 'body is too large' }
    chunks.push(buffer)
  }
  return accept(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Read a request body as JSON.
 *
 * @param req - the request.
 * @returns the decoded value, or why it was refused.
 */
async function readJson(req: PanelRequest): Promise<Validated<unknown>> {
  const text = await readText(req)
  if (!text.ok) return text
  if (text.value.trim() === '') return reject('body is required')
  try {
    return accept(JSON.parse(text.value))
  } catch {
    return reject('body must be valid JSON')
  }
}

/**
 * Decode the ticket id captured from the path.
 *
 * @param raw - the captured segment.
 * @returns the id, or why it was refused.
 */
function decodeSegment(raw: string | undefined, label: string): Validated<string> {
  if (raw === undefined || raw === '') return reject(label + ' is required')
  try {
    return accept(decodeURIComponent(raw))
  } catch {
    return reject(label + ' is not valid percent-encoding')
  }
}

/**
 * Tag a config write as a lost race.
 *
 * Thrown from inside the editor's updater, which runs under the editor's file
 * lock and before anything is persisted — so a stale form aborts the write
 * instead of overwriting a newer one.
 *
 * @returns the tagged error.
 */
function staleRevision(): Error {
  return Object.assign(new Error('这行配置在别处被改过了，表单已经重读；刚才那一下没有写进去'), {
    code: 'SETTINGS_CONFLICT',
  })
}

/**
 * Whether a config write lost a race.
 *
 * Recognized by the error's `code` rather than by its class: the panel never
 * imports the host editor package, so the class identity is not available here
 * and a documented code is the only stable discriminator. One level of `cause`
 * is checked too, because a lock helper may re-wrap what the updater threw.
 *
 * @param error - whatever `edit` rejected with.
 * @returns true when another writer got there first.
 */
function isConflict(error: unknown): boolean {
  const carriesCode = (candidate: unknown): boolean =>
    typeof candidate === 'object' &&
    candidate !== null &&
    (candidate as { code?: unknown }).code === 'SETTINGS_CONFLICT'
  if (carriesCode(error)) return true
  return carriesCode((error as { cause?: unknown } | null | undefined)?.cause)
}

/**
 * Whether a write came from this origin.
 *
 * The panel has no credentials of its own: without this, any page open in the
 * same browser could rewrite the allow lists. A request without an `Origin`
 * (curl, the tests) is allowed; a browser always sends one.
 *
 * @param req - the request.
 * @returns true when the write may proceed.
 */
function originAllowed(req: PanelRequest): boolean {
  const headers = req.headers
  const origin = headers === undefined ? undefined : headers['origin']
  if (typeof origin !== 'string') return true
  const host = headers === undefined ? undefined : headers['host']
  if (typeof host !== 'string') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** One open event stream. */
interface Stream {
  write(chunk: string): void
  end(): void
  last: string | undefined
}

export function createBotPanel(
  options: Omit<PanelOptions, 'service'>,
  bots: PanelBotRegistry,
  authorize: (req: PanelRequest, botId: string | undefined) => number | undefined,
  allowSharedSettings: () => boolean = () => false,
): Panel {
  const panels = new Map<string, { bot: PanelService; panel: Panel }>()
  const sweep = (): void => {
    for (const [id, entry] of panels) {
      if (bots.get(id) === entry.bot) continue
      entry.panel.close()
      panels.delete(id)
    }
  }
  const handler: Panel['handler'] = async (req, res) => {
    const send = (status: number, value: unknown): void => {
      res.writeHead(status, JSON_HEADERS)
      res.end(JSON.stringify(value))
    }
    const url = new URL(req.url ?? '/', 'http://panel.invalid')
    const rest = restOf(url.pathname, options.base)
    const botIds = url.searchParams.getAll('botId')
    const botId = botIds[0]
    const rejection = authorize(req, botId)
    if (rejection !== undefined) return send(rejection, { error: 'Bot authorization required' })
    if (rest === '' && (req.method === undefined || req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, HTML_HEADERS)
      res.end(LANDING)
      return
    }
    if (rest === '/api/bots' && (req.method === undefined || req.method === 'GET')) {
      return send(200, { bots: bots.list().filter((id) => authorize(req, id) === undefined).map((id) => ({ id, name: bots.name(id)?.trim() || (id === 'default' ? 'Default Bot' : id) })) })
    }
    if (botIds.length !== 1 || !botId) return send(400, { error: 'exactly one botId is required' })
    const bot = bots.get(botId)
    if (bot === undefined) return send(404, { error: 'no such Bot' })
    if (!allowSharedSettings()) {
      if (rest === '/api/settings') {
        if (req.method !== undefined && req.method !== 'GET') {
          res.writeHead(405, { ...JSON_HEADERS, Allow: 'GET' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
          return
        }
        const claims = new Map(options.registry?.list().map((section) => [section.id, section]))
        const kinds = new Set(bot.sourceStatuses().map(({ kind }) => kind))
        for (const { kind, instances } of bot.listSources?.() ?? []) {
          if (instances.length > 0) kinds.add(kind)
        }
        const sections = [...kinds].map((id) => {
          const claim = claims.get(id)
          return {
            id,
            title: claim?.title ?? id,
            order: claim?.order ?? 0,
            group: claim?.group ?? '适配器',
            entries: [],
            groups: [],
          }
        })
        return send(200, { documentPath: '', sections })
      }
      if (rest?.startsWith('/api/settings/')) return send(403, { error: 'shared configuration is not Bot-scoped' })
    }
    sweep()
    let entry = panels.get(botId)
    if (entry === undefined) {
      entry = { bot, panel: createPanel({ ...options, service: bot }) }
      panels.set(botId, entry)
    }
    return entry.panel.handler(req, res)
  }
  const timer = setInterval(sweep, options.sseIntervalMs)
  timer.unref()
  return {
    handler,
    notify: () => { for (const { panel } of panels.values()) panel.notify() },
    close: () => {
      clearInterval(timer)
      for (const { panel } of panels.values()) panel.close()
      panels.clear()
    },
    connections: () => [...panels.values()].reduce((total, { panel }) => total + panel.connections(), 0),
  }
}

/**
 * Mount the panel.
 *
 * @param options - service plus the three tunables.
 * @returns the handler plus the push and teardown handles.
 */
export function createPanel(options: PanelOptions): Panel {
  const { service, base, endedLimit, sseIntervalMs, configEditor, llm, agentPresets, permissionPresets } = options
  const registry = options.registry ?? createSectionRegistry()
  const streams = new Map<Stream, () => void>()
  let timer: ReturnType<typeof setInterval> | undefined

  const tickets = (): TicketSections => sectionsOf(service, endedLimit)
  const frame = (): EventFrame => ({ tickets: tickets(), groups: service.groupPolicy() })

  const flush = (stream: Stream): void => {
    const payload = JSON.stringify(frame())
    // Re-sending an identical frame every tick trains the reader to ignore it.
    if (payload === stream.last) return
    stream.last = payload
    stream.write('data: ' + payload + '\n\n')
  }

  const flushAll = (): void => {
    for (const stream of [...streams.keys()]) {
      try {
        flush(stream)
      } catch {
        // A dead socket is dropped by its own close handler; one broken stream
        // must not stop the others from being served.
      }
    }
  }

  const startTimer = (): void => {
    if (timer !== undefined) return
    timer = setInterval(flushAll, sseIntervalMs)
    // An idle panel must not keep the host process awake.
    timer.unref()
  }

  const stopTimer = (): void => {
    if (timer === undefined) return
    clearInterval(timer)
    timer = undefined
  }

  const handler = async (req: PanelRequest, res: PanelResponse): Promise<void> => {
    let replied = false
    const send = (status: number, body: unknown): void => {
      replied = true
      res.writeHead(status, JSON_HEADERS)
      res.end(JSON.stringify(body))
    }
    const fail = (status: number, error: string): void => send(status, { error })
    const methodNotAllowed = (allow: string): void => {
      replied = true
      res.writeHead(405, { ...JSON_HEADERS, Allow: allow })
      res.end(JSON.stringify({ error: 'method not allowed' }))
    }

    try {
      const url = new URL(req.url === undefined ? '/' : req.url, 'http://panel.invalid')
      const rest = restOf(url.pathname, base)
      if (rest === undefined) {
        fail(404, 'not found')
        return
      }
      const method = (req.method === undefined ? 'GET' : req.method).toUpperCase()

      if (rest === '') {
        if (method !== 'GET' && method !== 'HEAD') {
          methodNotAllowed('GET')
          return
        }
        replied = true
        res.writeHead(200, HTML_HEADERS)
        res.end(LANDING)
        return
      }

      if (rest === '/api/tickets') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        send(200, tickets())
        return
      }

      // The flow: what arrived, what was delegated, what left. Newest first, and
      // read-only — every one of the three is a record of something that already
      // happened, so there is no route that can put a row in it.
      if (rest === '/api/flow') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        if (service.readFlow === undefined) {
          fail(503, 'this build keeps no message ledger')
          return
        }
        const asked = Number(url.searchParams.get('limit') ?? '')
        const limit = Number.isFinite(asked) && asked > 0 ? Math.min(500, Math.floor(asked)) : 200
        const messages = await service.readFlow(limit)
        send(200, { flow: mergeFlow({ messages, tickets: service.listTickets(), limit }) })
        return
      }

      // Read-only health: the source measures itself, the page only draws it.
      if (rest === '/api/sources') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        send(200, { sources: service.sourceStatuses(), kinds: service.listSources?.() ?? [] })
        return
      }

      // Bring one adapter back up without restarting the process. A wedged
      // socket and a first dial that lost a race with the other end both look
      // the same from here, and both are fixed by the same thing.
      const reconnect = /^\/api\/sources\/([^/]+)\/([^/]+)\/reconnect$/u.exec(rest)
      if (reconnect !== null) {
        if (method !== 'POST') {
          methodNotAllowed('POST')
          return
        }
        if (service.reconnectSource === undefined) {
          fail(503, 'this build cannot reconnect a source')
          return
        }
        const kind = decodeURIComponent(reconnect[1] ?? '')
        const instance = decodeURIComponent(reconnect[2] ?? '')
        try {
          await service.reconnectSource(kind, instance)
          send(200, { ok: true })
        } catch (error) {
          fail(400, errorMessage(error))
        }
        return
      }

      // Read-only. Which groups may wake the bot is config, and config is written
      // through the settings route below — one document, one writer path.
      if (rest === '/api/group-policy') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        send(200, service.groupPolicy())
        return
      }

      // Config is read and written through the host's config editor. The profile's
      // cordis.patch.yml is the document DSH starts from, and the editor is the
      // only writer that validates a candidate with the row's own schema, holds
      // the file lock, writes atomically, and reloads the row so the change takes
      // effect. Anything the panel wrote itself would be a second truth over that.
      if (rest === '/api/settings') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        if (configEditor === undefined) {
          send(200, { documentPath: '', sections: [] })
          return
        }
        // Secrets are masked on the way out: this response crosses into a browser,
        // and a config form has no reason to carry an access token there.
        send(200, {
          documentPath: configEditor.documentPath,
          sections: buildSections(readRows(configEditor), registry),
        })
        return
      }

      const settingsRow = /^\/api\/settings\/([^/]+)$/.exec(rest)
      if (settingsRow !== null) {
        if (method !== 'POST') {
          methodNotAllowed('POST')
          return
        }
        if (configEditor === undefined) {
          fail(503, 'config editing is unavailable in this deployment')
          return
        }
        if (!originAllowed(req)) {
          fail(403, 'cross-origin write refused')
          return
        }
        const ns = decodeSegment(settingsRow[1], 'config row id')
        if (!ns.ok) {
          fail(ns.status, ns.error)
          return
        }
        const state = configEditor.configuration().find((row) => row.entry.options.id === ns.value)
        if (state === undefined) {
          fail(404, 'no such config row')
          return
        }
        const row = readRow(state)
        if (row === undefined) {
          fail(400, 'this config row has no schema to edit')
          return
        }
        const body = await readJson(req)
        if (!body.ok) {
          fail(body.status, body.error)
          return
        }
        const write = parseSettingsWrite(body.value)
        if (!write.ok) {
          fail(write.status, write.error)
          return
        }
        // A mask that came back unchanged means "leave the secret alone"; writing
        // it over the real token would destroy a credential nobody touched.
        const patch = stripMasked(write.value.patch, row.secrets)
        const expected = write.value.revision
        try {
          await configEditor.edit(state.entry, (current) => {
            // Compared inside the updater: the editor holds its file lock here, so
            // this is the only place the check cannot race another writer.
            if (expected !== undefined && revisionOf(current) !== expected) throw staleRevision()
            return { ...current, ...patch }
          })
        } catch (error) {
          const message = errorMessage(error)
          // 409 is the only answer that lets a client re-read and retry; anything
          // else is a rejected patch and retrying it unchanged cannot help.
          if (isConflict(error)) {
            send(409, { error: 'conflict', message })
            return
          }
          send(400, { error: 'failed', message })
          return
        }
        // Re-read rather than assume: the editor drops the override entirely when
        // the next config equals the inherited layer, so only the document knows
        // what the row's revision is now.
        const after = configEditor.configuration().find((entry) => entry.entry.options.id === ns.value)
        const fresh = after === undefined ? undefined : readRow(after)
        // The board's group policy is served from the service, and a config write
        // is exactly what changes it, so subscribers get a frame now.
        flushAll()
        send(200, { ok: true, revision: fresh === undefined ? '' : fresh.revision })
        return
      }

      if (rest === '/api/models') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        if (llm === undefined) {
          send(200, { providers: [], failures: [] })
          return
        }
        send(200, await describeModels(llm))
        return
      }

      // The value domains a schema cannot spell out: which agent presets and
      // which permission presets this process registered. Read per request, so
      // a preset registered a second ago is already offered.
      if (rest === '/api/choices') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        send(200, await describeChoices(agentPresets, permissionPresets))
        return
      }

      // What a person needs to see before believing a bug report: which
      // conversation is resident, where its state lives, and what a dream would
      // find. Read-only, and assembled in one place so the shape is testable.
      if (rest === '/api/debug') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        send(200, debugView(service))
        return
      }

      // Who the bot thinks it is talking to. Read-only and unfiltered: there are
      // tens of these files, and the card is the only place a person can see
      // what a night decided about somebody without opening the tree by hand.
      if (rest === '/api/impressions') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        send(200, impressionsOf(service))
        return
      }

      // One dream, now. Forced on purpose: the page already shows why a dream
      // would be due, so a button that then refused for want of a signal would
      // be answering a question the person read and overruled.
      if (rest === '/api/dream') {
        if (method !== 'POST') {
          methodNotAllowed('POST')
          return
        }
        if (!originAllowed(req)) {
          fail(403, 'cross-origin write refused')
          return
        }
        const dreaming = service.dreaming
        if (dreaming === undefined) {
          fail(503, 'this deployment has no dreaming plugin')
          return
        }
        try {
          send(200, dreamView(await dreaming.run(true)))
        } catch (error) {
          fail(500, errorMessage(error))
        }
        return
      }

      // Destructive: the conversation the bot was in is gone from its point of
      // view. Origin-checked like every other write, and one confirmation away
      // on the page rather than one click.
      if (rest === '/api/session/reset') {
        if (method !== 'POST') {
          methodNotAllowed('POST')
          return
        }
        if (!originAllowed(req)) {
          fail(403, 'cross-origin write refused')
          return
        }
        if (service.resetSession === undefined) {
          fail(503, 'this deployment cannot reset the conversation')
          return
        }
        send(200, await service.resetSession())
        return
      }

      if (rest === '/api/events') {
        if (method !== 'GET') {
          methodNotAllowed('GET')
          return
        }
        if (typeof res.write !== 'function') {
          fail(500, 'this web server cannot hold a response open')
          return
        }
        replied = true
        res.writeHead(200, SSE_HEADERS)
        const stream: Stream = { write: (chunk: string) => res.write?.(chunk), end: () => res.end(), last: undefined }
        const unsubscribe = (): void => {
          if (!streams.delete(stream)) return
          if (streams.size === 0) stopTimer()
        }
        streams.set(stream, unsubscribe)
        startTimer()
        flush(stream)
        req.on?.('close', unsubscribe)
        return
      }

      const action = /^\/api\/tickets\/([^/]+)\/(cancel|retry)$/.exec(rest)
      if (action !== null) {
        if (method !== 'POST') {
          methodNotAllowed('POST')
          return
        }
        if (!originAllowed(req)) {
          fail(403, 'cross-origin write refused')
          return
        }
        const id = decodeSegment(action[1], 'ticket id')
        if (!id.ok) {
          fail(id.status, id.error)
          return
        }
        if (service.getTicket(id.value) === undefined) {
          fail(404, 'no such ticket')
          return
        }
        if (action[2] === 'cancel') {
          const body = await readJson(req)
          if (!body.ok) {
            fail(body.status, body.error)
            return
          }
          const cancel = parseCancel(body.value)
          if (!cancel.ok) {
            fail(cancel.status, cancel.error)
            return
          }
          await service.cancelTicket(id.value, cancel.value.reason)
        } else {
          await service.retryTicket(id.value)
        }
        flushAll()
        send(200, { ok: true, tickets: tickets() })
        return
      }

      fail(404, 'not found')
    } catch (error) {
      // Every branch above answers before it returns, so reaching here means the
      // service threw. Reporting it beats an empty socket the page cannot read.
      if (replied) return
      fail(500, errorMessage(error))
    }
  }

  return {
    handler,
    notify: flushAll,
    close: () => {
      for (const [stream, unsubscribe] of [...streams]) {
        unsubscribe()
        stream.end()
      }
      stopTimer()
    },
    connections: () => streams.size,
  }
}
