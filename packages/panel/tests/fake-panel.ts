/**
 * Test doubles for the panel's two edges.
 *
 * Only what is genuinely non-deterministic is faked: the ticket store (a real
 * one belongs to @super110/core) and the socket pair. Everything else — the
 * route table, the validation, the page — is the real implementation.
 */

import { Readable } from 'node:stream'
import type {
  DreamingView,
  GroupPolicyView,
  ImpressionsView,
  MessageRecordView,
  PanelRequest,
  PanelResponse,
  PanelService,
  SourceHealthView,
  SourceKindView,
  TicketView,
} from '../src/contract.ts'

/** One ticket with every field the board reads. */
export function ticket(overrides: Partial<TicketView> & { id: string }): TicketView {
  return {
    revision: 1,
    goal: '目标 ' + overrides.id,
    stage: 'working',
    priority: 'normal',
    status: 'open',
    threads: [{ key: 'onebot/default/group:1', channel: 'group', channelId: '1' }],
    heartbeatAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

/** An in-memory service, recording every write it receives. */
export class FakeService implements PanelService {
  readonly tickets = new Map<string, TicketView>()
  /** Live stage overrides, keyed by ticket id. */
  readonly stages = new Map<string, string>()
  readonly cancelled: { id: string; reason: string }[] = []
  readonly retried: string[] = []
  /** How many times the conversation was dropped. */
  resets = 0
  /** What the health card draws; a test fills this in. */
  sources: SourceHealthView[] = []
  /** Every registered kind, including the ones with nothing running. */
  kinds: SourceKindView[] = []
  /** Reconnect calls the routes made, in order. */
  readonly reconnected: [string, string][] = []
  /** Set to make the next reconnect refuse, the way the host does for an unstarted instance. */
  reconnectError: Error | undefined = undefined
  /** The dreaming handle the debug view reads; left undefined, the deployment has none. */
  dreaming: DreamingView | undefined = undefined
  /** The dossiers the people card reads; left undefined, the deployment has none. */
  impressions: ImpressionsView | undefined = undefined
  /** Where the state tree lives; left undefined, the debug view says so. */
  stateDir: string | undefined = undefined
  /** The ledger the message feed reads; empty means nothing has happened. */
  messages: MessageRecordView[] = []
  /** The limits the routes asked for, in order. */
  readonly messageLimits: number[] = []
  /** The resident conversation, as the core publishes it. */
  session: { sessionId: string } | undefined = undefined
  policy: GroupPolicyView = {
    listenMode: 'allowlist',
    listen: ['onebot:default:group:1001', 'onebot:default:private:3003', 'github:default:issue:acme/widgets#1'],
    adminOnlyGroups: ['2002'],
    owners: ['4004'],
  }

  add(view: TicketView): this {
    this.tickets.set(view.id, view)
    return this
  }

  listTickets(filter?: { status?: 'open' | 'ended' }): TicketView[] {
    const all = [...this.tickets.values()]
    if (filter?.status === undefined) return all
    return all.filter((view) => view.status === filter.status)
  }

  getTicket(id: string): TicketView | undefined {
    return this.tickets.get(id)
  }

  cancelTicket(id: string, reason: string): Promise<void> {
    this.cancelled.push({ id, reason })
    const view = this.tickets.get(id)
    if (view !== undefined) {
      this.tickets.set(id, {
        ...view,
        status: 'ended',
        ended: { at: 1_700_000_100_000, by: 'person', reason },
      })
    }
    return Promise.resolve()
  }

  retryTicket(id: string): Promise<void> {
    this.retried.push(id)
    return Promise.resolve()
  }

  stageOf(id: string): string | undefined {
    return this.stages.get(id)
  }

  readFlow(limit = 200): Promise<readonly MessageRecordView[]> {
    this.messageLimits.push(limit)
    return Promise.resolve(this.messages.slice(0, limit))
  }

  resetSession(): Promise<{ sessionId: string; tickets: number }> {
    this.resets += 1
    const dropped = this.tickets.size
    this.tickets.clear()
    return Promise.resolve({ sessionId: 'super110-super-test', tickets: dropped })
  }

  groupPolicy(): GroupPolicyView {
    return this.policy
  }

  sourceStatuses(): readonly SourceHealthView[] {
    return this.sources
  }

  listSources(): readonly SourceKindView[] {
    return this.kinds
  }

  reconnectSource(kind: string, instance: string): Promise<void> {
    if (this.reconnectError !== undefined) return Promise.reject(this.reconnectError)
    this.reconnected.push([kind, instance])
    return Promise.resolve()
  }
}

/** What a test hands a route. */
export interface CallInit {
  url?: string
  method?: string
  /** Sent as the JSON body; omit for no body at all. */
  body?: unknown
  /** Sent verbatim instead of `body`, to exercise a malformed payload. */
  raw?: string
  headers?: Record<string, string>
}

/** A request that a route can read: a real stream plus the HTTP fields. */
export class FakeRequest extends Readable {
  url: string
  method: string
  headers: Record<string, string>

  constructor(init: CallInit = {}) {
    super()
    this.url = init.url ?? '/super110'
    this.method = init.method ?? 'GET'
    this.headers = init.headers ?? {}
    if (init.raw !== undefined) this.push(init.raw)
    else if (init.body !== undefined) this.push(init.body === null ? 'null' : JSON.stringify(init.body))
    this.push(null)
  }
}

/** A response that records what the route wrote. */
export interface FakeResponse extends PanelResponse {
  status: number | undefined
  headers: Record<string, string>
  body: string
  chunks: string[]
}

/** Build the recorder. */
export function fakeResponse(): FakeResponse {
  const response: FakeResponse = {
    status: undefined,
    headers: {},
    body: '',
    chunks: [],
    writeHead(status: number, headers: Record<string, string>): unknown {
      response.status = status
      response.headers = headers
      return response
    },
    write(chunk: string): unknown {
      response.chunks.push(chunk)
      return true
    },
    end(body?: string): unknown {
      if (body !== undefined) response.body = body
      return response
    },
  }
  return response
}

/** Drive one request through a handler and return what it answered. */
export async function call(
  handler: (req: PanelRequest, res: PanelResponse) => Promise<void>,
  init: CallInit = {},
): Promise<{ request: FakeRequest; response: FakeResponse; json: unknown }> {
  const request = new FakeRequest(init)
  const response = fakeResponse()
  await handler(request, response)
  let json: unknown
  try {
    json = response.body === '' ? undefined : JSON.parse(response.body)
  } catch {
    json = undefined
  }
  return { request, response, json }
}
