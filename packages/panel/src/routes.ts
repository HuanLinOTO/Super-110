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
import type {
  GroupPolicyView,
  PanelRequest,
  PanelResponse,
  PanelService,
} from './contract.ts'
import { pageHtml } from './page.ts'
import { sectionsOf, type TicketSections } from './views.ts'
import { accept, parseCancel, parseGroupPatch, parsePreview, reject, type Validated } from './validate.ts'

/** A request body larger than this is refused rather than buffered. */
const MAX_BODY_BYTES = 64 * 1024

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
const HTML_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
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
function decodeId(raw: string | undefined): Validated<string> {
  if (raw === undefined || raw === '') return reject('ticket id is required')
  try {
    return accept(decodeURIComponent(raw))
  } catch {
    return reject('ticket id is not valid percent-encoding')
  }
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
  last: string | undefined
}

/**
 * Mount the panel.
 *
 * @param options - service plus the three tunables.
 * @returns the handler plus the push and teardown handles.
 */
export function createPanel(options: PanelOptions): Panel {
  const { service, base, endedLimit, sseIntervalMs } = options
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
        res.end(pageHtml(base))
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

      if (rest === '/api/groups') {
        if (method === 'GET') {
          send(200, service.groupPolicy())
          return
        }
        if (method !== 'PUT') {
          methodNotAllowed('GET, PUT')
          return
        }
        if (!originAllowed(req)) {
          fail(403, 'cross-origin write refused')
          return
        }
        const body = await readJson(req)
        if (!body.ok) {
          fail(body.status, body.error)
          return
        }
        const patch = parseGroupPatch(body.value)
        if (!patch.ok) {
          fail(patch.status, patch.error)
          return
        }
        await service.setGroupPolicy(patch.value)
        flushAll()
        send(200, { ok: true, groups: service.groupPolicy() })
        return
      }

      if (rest === '/api/preview') {
        if (method !== 'POST') {
          methodNotAllowed('POST')
          return
        }
        if (!originAllowed(req)) {
          fail(403, 'cross-origin write refused')
          return
        }
        const body = await readJson(req)
        if (!body.ok) {
          fail(body.status, body.error)
          return
        }
        const input = parsePreview(body.value)
        if (!input.ok) {
          fail(input.status, input.error)
          return
        }
        send(200, service.previewOutbound(input.value))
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
        const stream: Stream = { write: (chunk: string) => res.write?.(chunk), last: undefined }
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
        const id = decodeId(action[1])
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
      fail(500, error instanceof Error ? error.message : String(error))
    }
  }

  return {
    handler,
    notify: flushAll,
    close: () => {
      for (const unsubscribe of [...streams.values()]) unsubscribe()
      stopTimer()
    },
    connections: () => streams.size,
  }
}
