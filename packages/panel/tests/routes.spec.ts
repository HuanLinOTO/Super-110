import { describe, expect, it } from 'vitest'
import { createBotPanel, createPanel, normalizeBase, restOf, type Panel, type PanelOptions } from '../src/routes.ts'
import type { MessageRecordView } from '../src/contract.ts'
import { FakeService, call, ticket } from './fake-panel.ts'

const BASE = '/super110'

function panelOf(service: FakeService, extra: Partial<PanelOptions> = {}): Panel {
  return createPanel({ service, base: BASE, endedLimit: 20, sseIntervalMs: 2000, ...extra })
}

describe('Bot-scoped routes', () => {
  it('filters the registry and confines reads and writes to the authorized Bot', async () => {
    const alpha = new FakeService().add(ticket({ id: 'tk-1', goal: 'alpha' }))
    const beta = new FakeService().add(ticket({ id: 'tk-1', goal: 'beta' }))
    alpha.kinds = [{ kind: 'slack', instances: ['left'] }, { kind: 'onebot', instances: [] }]
    beta.kinds = [{ kind: 'onebot', instances: ['right'] }]
    const bots = new Map([['alpha', alpha], ['beta', beta]])
    const panel = createBotPanel(
      { base: BASE, endedLimit: 20, sseIntervalMs: 2000 },
      { list: () => [...bots.keys()], get: (id) => bots.get(id), name: (id) => id === 'alpha' ? 'Alpha Bot' : 'Beta Bot' },
      (req, id) => req.headers['authorization'] !== 'operator' ? 401 : id === 'beta' ? 403 : undefined,
    )
    const hit = (path: string, init = {}) => call(panel.handler, {
      url: BASE + path, headers: { authorization: 'operator' }, ...init,
    })
    try {
      expect((await hit('/api/bots')).json).toEqual({ bots: [{ id: 'alpha', name: 'Alpha Bot' }] })
      expect((await hit('/api/tickets')).response.status).toBe(400)
      expect((await hit('/api/tickets?botId=alpha&botId=beta')).response.status).toBe(400)
      expect((await hit('/api/tickets?botId=beta')).response.status).toBe(403)
      expect((await hit('/api/tickets?botId=alpha', { headers: {} })).response.status).toBe(401)
      expect((await hit('/api/tickets?botId=alpha')).json).toMatchObject({ working: [{ goal: 'alpha' }] })
      expect((await hit('/api/tickets/tk-1/cancel?botId=alpha', { method: 'POST', body: { reason: 'test' } })).response.status).toBe(200)
      expect(alpha.cancelled).toEqual([{ id: 'tk-1', reason: 'test' }])
      expect(beta.cancelled).toEqual([])
      expect((await hit('/api/settings?botId=alpha')).json).toEqual({
        documentPath: '',
        sections: [{ id: 'slack', title: 'slack', order: 0, group: '适配器', entries: [], groups: [] }],
      })
      expect((await hit('/api/sources/slack/left/reconnect?botId=alpha', { method: 'POST' })).response.status).toBe(200)
      expect(alpha.reconnected).toEqual([['slack', 'left']])
      expect(beta.reconnected).toEqual([])
      expect((await hit('/api/settings/super110-core?botId=alpha', { method: 'POST' })).response.status).toBe(403)
    } finally {
      panel.close()
    }
  })
})

describe('route table', () => {
  it('points the bare prefix at the sidebar instead of drawing a second panel', async () => {
    const panel = panelOf(new FakeService())
    const { response } = await call((req, res) => panel.handler(req, res), { url: BASE })
    expect(response.status).toBe(200)
    expect(response.headers['Content-Type']).toContain('text/html')
    // A second rendition of the panel lived here and drifted: it never grew the
    // single-ticket board, the ticket list or the delete control, so anyone who
    // opened this URL saw an older product than the sidebar did.
    expect(response.body).toContain('十一灵在侧栏')
    expect(response.body).not.toContain('/api/')
  })

  it('answers 404 for a path it does not own, without leaking the page', async () => {
    const panel = panelOf(new FakeService())
    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/nope' })
    expect(response.status).toBe(404)
    expect(json).toEqual({ error: 'not found' })
  })

  it('refuses a write method on a read route instead of pretending it worked', async () => {
    const panel = panelOf(new FakeService())
    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets',
      method: 'POST',
    })
    expect(response.status).toBe(405)
    expect(response.headers['Allow']).toBe('GET')
    expect(json).toEqual({ error: 'method not allowed' })
  })
})

describe('GET /api/flow', () => {
  const line = (overrides: Partial<MessageRecordView> = {}): MessageRecordView => ({
    at: 1_700_000_000_000,
    direction: 'in',
    thread: { source: 'onebot', instance: 'default', channel: 'group', channelId: '1001', channelName: '技术群' },
    sender: { id: '10001', name: 'huanlin' },
    text: '在吗',
    attachments: 0,
    verdict: 'woken',
    ...overrides,
  })

  it('puts arrival, delegation and delivery on one timeline', async () => {
    const service = new FakeService()
    service.messages = [
      line({ at: 1_700_000_300_000, direction: 'out', verdict: 'sent', text: '在' }),
      line({ at: 1_700_000_000_000 }),
    ]
    service.add(ticket({ id: 'tk-1', createdAt: 1_700_000_100_000, stage: 'working' }))
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/flow' })
    expect(response.status).toBe(200)
    const flow = (json as { flow: { kind: string; at: number }[] }).flow
    expect(flow.map((entry) => entry.kind)).toEqual(['out', 'dispatch', 'in'])
    expect(flow.map((entry) => entry.at)).toEqual([1_700_000_300_000, 1_700_000_100_000, 1_700_000_000_000])
    // No query means the page's own default, not "everything since boot".
    expect(service.messageLimits).toEqual([200])
  })

  it('honours a limit and clamps the one a caller invents', async () => {
    const service = new FakeService()
    const panel = panelOf(service)
    const ask = async (query: string): Promise<number> => {
      await call((req, res) => panel.handler(req, res), { url: BASE + '/api/flow' + query })
      return service.messageLimits.at(-1) ?? 0
    }
    expect(await ask('?limit=5')).toBe(5)
    expect(await ask('?limit=100000')).toBe(500)
    expect(await ask('?limit=abc')).toBe(200)
    expect(await ask('?limit=0')).toBe(200)
  })

  it('says so instead of answering an empty timeline when this build keeps no ledger', async () => {
    const service = new FakeService()
    // A test double that only implements what the board needs. Own property, so
    // it shadows the class method instead of leaving it on the prototype.
    Object.defineProperty(service, 'readFlow', { value: undefined, configurable: true })
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/flow' })
    expect(response.status).toBe(503)
    expect(json).toEqual({ error: 'this build keeps no message ledger' })
  })

  it('refuses a write, because a record of what happened cannot be edited', async () => {
    const panel = panelOf(new FakeService())
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/flow',
      method: 'POST',
    })
    expect(response.status).toBe(405)
    expect(response.headers['Allow']).toBe('GET')
  })
})


describe('GET /api/choices', () => {
  it('serves the preset rosters a schema cannot spell out', async () => {
    const panel = panelOf(new FakeService(), {
      agentPresets: {
        list: async () => [
          { id: 'super110-router', name: 'Router' },
          // A preset that failed to activate is still listed: hiding it would
          // leave a config naming something the page cannot show.
          { id: 'gone', broken: 'boom' },
        ],
      },
      permissionPresets: {
        catalog: () => ({ options: [{ value: 'workspace-write', name: 'Workspace Write' }] }),
      },
    })

    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/choices' })
    expect(response.status).toBe(200)
    expect(json).toEqual({
      preset: [
        { value: 'super110-router', label: 'Router' },
        { value: 'gone', label: 'gone（加载失败：boom）' },
      ],
      'permission-preset': [{ value: 'workspace-write', label: 'Workspace Write' }],
    })
  })

  it('omits a domain nobody can enumerate, so the field stays a text box', async () => {
    const panel = panelOf(new FakeService())
    const { json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/choices' })
    expect(json).toEqual({})
  })
})

describe('GET /api/tickets', () => {
  it('splits waiting, running and finished tickets into the three lanes', async () => {
    const service = new FakeService()
      .add(ticket({ id: 'tk-wait', goal: '等人回答' }))
      .add(ticket({ id: 'tk-run', goal: '在跑' }))
      .add(ticket({ id: 'tk-done', status: 'ended', ended: { at: 2, by: 'person', reason: '不要了' } }))
    service.stages.set('tk-wait', 'person/answer')
    const panel = panelOf(service)

    const { json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/tickets' })
    const sections = json as Record<string, { id: string }[]>
    expect(sections['waiting']?.map((row) => row.id)).toEqual(['tk-wait'])
    expect(sections['working']?.map((row) => row.id)).toEqual(['tk-run'])
    expect(sections['ended']?.map((row) => row.id)).toEqual(['tk-done'])
  })

  it('believes the live stage over the stored one, because that is the question a person asks', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1', stage: 'working' }))
    service.stages.set('tk-1', 'person/review')
    const panel = panelOf(service)

    const { json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/tickets' })
    const sections = json as Record<string, { id: string; stage: string }[]>
    expect(sections['waiting']?.map((row) => row.id)).toEqual(['tk-1'])
    expect(sections['waiting']?.[0]?.stage).toBe('person/review')
    expect(sections['working']).toEqual([])
  })

  it('keeps only the newest finished tickets the operator asked to see', async () => {
    const service = new FakeService()
    for (const [index, id] of ['a', 'b', 'c'].entries()) {
      service.add(ticket({ id, status: 'ended', ended: { at: index, by: 'person', reason: 'x' } }))
    }
    const panel = createPanel({ service, base: BASE, endedLimit: 2, sseIntervalMs: 2000 })
    const { json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/tickets' })
    expect((json as Record<string, { id: string }[]>)['ended']?.map((row) => row.id)).toEqual(['c', 'b'])
  })

  it('carries the heartbeat and the last worker line, which is all a board needs', async () => {
    const service = new FakeService().add(
      ticket({
        id: 'tk-1',
        heartbeatAt: 1_700_000_123_000,
        latestReport: { kind: 'progress', text: '读完了仓库', at: 1_700_000_100_000 },
      }),
    )
    const panel = panelOf(service)
    const { json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/tickets' })
    const working = (json as Record<string, Record<string, unknown>[]>)['working'] ?? []
    expect(working[0]).toMatchObject({
      id: 'tk-1',
      heartbeatAt: 1_700_000_123_000,
      latestReport: { kind: 'progress', text: '读完了仓库' },
    })
  })
})

describe('group policy', () => {
  it('reads the policy over its own route', async () => {
    const service = new FakeService()
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/group-policy',
    })
    expect(response.status).toBe(200)
    expect(json).toEqual({
      listenMode: 'allowlist',
      listen: ['onebot:default:group:1001', 'onebot:default:private:3003', 'github:default:issue:acme/widgets#1'],
      adminOnlyGroups: ['2002'],
      owners: ['4004'],
    })
  })

  it('no longer offers a write: that is a config row now, written through the settings route', async () => {
    const service = new FakeService()
    const panel = panelOf(service)
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/group-policy',
      method: 'PUT',
      body: { listen: [] },
    })
    expect(response.status).toBe(405)
    expect(response.headers['Allow']).toBe('GET')
    expect(service.policy.listen).toEqual([
      'onebot:default:group:1001',
      'onebot:default:private:3003',
      'github:default:issue:acme/widgets#1',
    ])
  })
})

describe('source health', () => {
  it('reports what each live source says about itself', async () => {
    const service = new FakeService()
    service.sources = [{
      kind: 'onebot',
      instance: 'default',
      status: {
        link: 'up',
        inboundPerMinute: 6,
        outboundPerMinute: 2,
        self: { id: '10002', name: '示例机器人' },
        endpoint: 'ws://127.0.0.1:3001',
      },
    }]
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/sources',
    })
    expect(response.status).toBe(200)
    expect(json).toEqual({ sources: service.sources, kinds: [] })
  })

  it('lists every registered kind, so an adapter with nothing running still has a row', async () => {
    const service = new FakeService()
    service.kinds = [{ kind: 'onebot', instances: [] }, { kind: 'feishu', instances: ['default'] }]
    const panel = panelOf(service)
    const { json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/sources' })
    expect(json).toEqual({ sources: [], kinds: service.kinds })
  })

  it('restarts one adapter on request, and reports why when the host refuses', async () => {
    const service = new FakeService()
    const panel = panelOf(service)
    const handler = (req: unknown, res: unknown) => panel.handler(req as never, res as never)

    const ok = await call(handler, { url: BASE + '/api/sources/onebot/default/reconnect', method: 'POST' })
    expect(ok.response.status).toBe(200)
    expect(ok.json).toEqual({ ok: true })
    expect(service.reconnected).toEqual([['onebot', 'default']])

    service.reconnectError = new Error('never started')
    const refused = await call(handler, { url: BASE + '/api/sources/onebot/default/reconnect', method: 'POST' })
    expect(refused.response.status).toBe(400)
    expect(refused.json).toEqual({ error: 'never started' })
  })

  it('refuses a reconnect that is not a POST', async () => {
    const service = new FakeService()
    const panel = panelOf(service)
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/sources/onebot/default/reconnect',
    })
    expect(response.status).toBe(405)
    expect(service.reconnected).toEqual([])
  })

  it('is read-only: there is nothing here to write', async () => {
    const service = new FakeService()
    const panel = panelOf(service)
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/sources',
      method: 'POST',
      body: {},
    })
    expect(response.status).toBe(405)
    expect(response.headers['Allow']).toBe('GET')
  })
})

describe('origin guard', () => {
  it('refuses a cross-origin write on a surviving route', async () => {
    const service = new FakeService()
    const panel = panelOf(service)
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets/tk-1/cancel',
      method: 'POST',
      body: { reason: '换个做法' },
      headers: { origin: 'http://evil.test', host: '127.0.0.1:3080' },
    })
    expect(response.status).toBe(403)
    expect(service.cancelled).toEqual([])
  })

  it('accepts a write from the page it serves', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const panel = panelOf(service)
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets/tk-1/cancel',
      method: 'POST',
      body: { reason: '换个做法' },
      headers: { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' },
    })
    expect(response.status).toBe(200)
    expect(service.cancelled).toEqual([{ id: 'tk-1', reason: '换个做法' }])
  })
})

describe('ticket actions', () => {
  it('records the trimmed reason a cancel arrived with', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const panel = panelOf(service)
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets/tk-1/cancel',
      method: 'POST',
      body: { reason: '  换个做法  ' },
    })
    expect(response.status).toBe(200)
    expect(service.cancelled).toEqual([{ id: 'tk-1', reason: '换个做法' }])
  })

  it('rejects a cancel with no reason, because the ticket has to record why', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets/tk-1/cancel',
      method: 'POST',
      body: { reason: '   ' },
    })
    expect(response.status).toBe(400)
    expect(json).toEqual({ error: 'reason must not be empty' })
    expect(service.cancelled).toEqual([])
  })

  it('rejects a body that is not JSON at all', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets/tk-1/cancel',
      method: 'POST',
      raw: '{not json',
    })
    expect(response.status).toBe(400)
    expect(json).toEqual({ error: 'body must be valid JSON' })
    expect(service.cancelled).toEqual([])
  })

  it('retries a ticket it knows and refuses one it does not', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const panel = panelOf(service)
    const known = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets/tk-1/retry',
      method: 'POST',
    })
    expect(known.response.status).toBe(200)
    expect(service.retried).toEqual(['tk-1'])

    const unknown = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/tickets/tk-404/retry',
      method: 'POST',
    })
    expect(unknown.response.status).toBe(404)
    expect(service.retried).toEqual(['tk-1'])
  })
})

describe('GET /api/events', () => {
  it('opens a stream whose first frame already carries the whole board', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const panel = panelOf(service)
    const { request, response } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/events' })
    try {
      expect(response.status).toBe(200)
      expect(response.headers['Content-Type']).toContain('text/event-stream')
      expect(response.chunks.length).toBe(1)
      const frame = String(response.chunks[0])
      expect(frame.startsWith('data: ')).toBe(true)
      expect(frame.endsWith('\n\n')).toBe(true)
      const payload = JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>
      expect(Object.keys(payload).sort()).toEqual(['groups', 'tickets'])
      expect((payload['tickets'] as Record<string, { id: string }[]>)['working']?.map((row) => row.id)).toEqual([
        'tk-1',
      ])
      expect(payload['groups']).toMatchObject({ owners: ['4004'] })
      expect(panel.connections()).toBe(1)
    } finally {
      request.emit('close')
      }
  })

  it('pushes a new frame when the board changed, and stays quiet when it did not', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const panel = panelOf(service)
    const { request, response } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/events' })
    try {
      expect(response.chunks.length).toBe(1)
      // Nothing changed: re-reading the same board must not resend it.
      panel.notify()
      expect(response.chunks.length).toBe(1)

      service.add(ticket({ id: 'tk-2' }))
      panel.notify()
      expect(response.chunks.length).toBe(2)
      const payload = JSON.parse(String(response.chunks[1]).slice('data: '.length)) as Record<string, unknown>
      expect((payload['tickets'] as Record<string, { id: string }[]>)['working']?.map((row) => row.id)).toEqual([
        'tk-1',
        'tk-2',
      ])
    } finally {
      request.emit('close')
      }
  })

  it('drops the stream when the browser goes away, so an idle timer cannot pile up', async () => {
    const panel = panelOf(new FakeService())
    const { request } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/events' })
    expect(panel.connections()).toBe(1)
    request.emit('close')
    expect(panel.connections()).toBe(0)
  })
})

describe('prefix handling', () => {
  it('normalizes a configured path into the form the host route takes', () => {
    expect(normalizeBase('super110')).toBe('/super110')
    expect(normalizeBase('/super110/')).toBe('/super110')
    expect(normalizeBase('  /panel//  ')).toBe('/panel')
    expect(normalizeBase('')).toBe('/super110')
  })

  it('finds the part after the prefix, and nothing outside it', () => {
    expect(restOf('/super110', BASE)).toBe('')
    expect(restOf('/super110/api/tickets', BASE)).toBe('/api/tickets')
    expect(restOf('/super1100/api/tickets', BASE)).toBeUndefined()
    expect(restOf('/other', BASE)).toBeUndefined()
  })

  it('serves under a configured prefix that is not the default', async () => {
    const service = new FakeService()
    const panel = createPanel({ service, base: '/ops', endedLimit: 5, sseIntervalMs: 2000 })
    const ok = await call((req, res) => panel.handler(req, res), { url: '/ops/api/tickets' })
    expect(ok.response.status).toBe(200)
    const elsewhere = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/tickets' })
    expect(elsewhere.response.status).toBe(404)
  })
})

describe('POST /api/session/reset', () => {
  it('drops the conversation and reports the session that replaced it', async () => {
    const service = new FakeService()
    const panel = createPanel({ service, base: BASE, endedLimit: 5, sseIntervalMs: 1000 })
    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/session/reset',
      method: 'POST',
    })
    expect(response.status).toBe(200)
    expect(service.resets).toBe(1)
    expect((json as { sessionId?: string }).sessionId).toBe('super110-super-test')
  })

  it('refuses a cross-origin write, like every other destructive route', async () => {
    const service = new FakeService()
    const panel = createPanel({ service, base: BASE, endedLimit: 5, sseIntervalMs: 1000 })
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/session/reset',
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    })
    expect(response.status).toBe(403)
    expect(service.resets).toBe(0)
  })
})

describe('GET /api/debug', () => {
  it('reports the resident conversation, its state and what a dream would find', async () => {
    const service = new FakeService()
    service.stateDir = 'D:/state'
    service.session = { sessionId: 'super110-super' }
    service.dreaming = {
      inspect: () => ({ inboxLines: 4, topics: 2, lastSuccessAt: 1_700_000_000_000, dueReasons: ['4 条收件箱'] }),
      run: async () => ({ ran: false }),
    }
    const panel = panelOf(service)

    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/debug' })
    expect(response.status).toBe(200)
    expect(json).toMatchObject({
      sessionId: 'super110-super',
      stateDir: 'D:/state',
      memory: { inboxLines: 4, topics: 2, dueReasons: ['4 条收件箱'] },
    })
    // Uptime is this process's own; the shape is what a page can rely on.
    expect(typeof (json as { uptimeMs?: unknown }).uptimeMs).toBe('number')
  })

  it('leaves the memory card out rather than failing when dreaming is not mounted', async () => {
    const panel = panelOf(new FakeService())
    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/debug' })
    expect(response.status).toBe(200)
    expect(json).not.toHaveProperty('memory')
    expect(json).not.toHaveProperty('sessionId')
  })
})

describe('GET /api/impressions', () => {
  it('lists people newest first, one impression each, with where they live', async () => {
    const service = new FakeService()
    service.impressions = {
      root: 'D:/state/memory/people',
      all: () => [
        { person: 'onebot:1', name: '旧的', updated: '2026-12-01', impression: '旧的一段。', evidence: [{ id: 's#1' }] },
        { person: 'onebot:2', name: '新的', updated: '2026-12-06', impression: '新的一段。', evidence: [{ id: 's#2', role: 'owner' }] },
      ],
    }
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/impressions' })
    expect(response.status).toBe(200)
    const board = json as { root?: string; people: { person: string; impression: string }[] }
    expect(board.root).toBe('D:/state/memory/people')
    expect(board.people.map((row) => row.person)).toEqual(['onebot:2', 'onebot:1'])
    // The paragraph travels whole: the card's job is to show it, not to summarise it.
    expect(board.people[0]?.impression).toBe('新的一段。')
  })

  it('answers an empty board when the package is not mounted', async () => {
    const panel = panelOf(new FakeService())
    const { response, json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/impressions' })
    expect(response.status).toBe(200)
    expect(json).toEqual({ people: [] })
  })

  it('refuses a write, because a dossier is written at night', async () => {
    const panel = panelOf(new FakeService())
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/impressions',
      method: 'POST',
    })
    expect(response.status).toBe(405)
    expect(response.headers['Allow']).toBe('GET')
  })
})

describe('POST /api/dream', () => {
  it('runs one dream, forced, and reports what it wrote', async () => {
    const service = new FakeService()
    const forced: boolean[] = []
    service.dreaming = {
      inspect: () => ({ inboxLines: 0, topics: 0, dueReasons: [] }),
      run: async (force?: boolean) => {
        forced.push(force === true)
        return {
          ran: true,
          candidates: '## 候选 1\n\n当 x 时，y。\n',
          wrote: true,
          outputPath: 'D:/state/memory/dreams/2026-11-11/candidates.md',
          events: 12,
          tickets: 1,
        }
      },
    }
    const panel = panelOf(service)

    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/dream',
      method: 'POST',
    })
    expect(response.status).toBe(200)
    // The button is the signal: the card already showed why a dream was due, so
    // a run that then refused for want of a signal would ask again.
    expect(forced).toEqual([true])
    expect(json).toMatchObject({ ran: true, wrote: true, events: 12, tickets: 1 })
    expect((json as { candidates?: string }).candidates).toContain('候选 1')
  })

  it('tells a run that wrote nothing apart from a failure', async () => {
    const service = new FakeService()
    service.dreaming = {
      inspect: () => ({ inboxLines: 0, topics: 0, dueReasons: [] }),
      run: async () => ({ ran: true, candidates: '   ', wrote: false, events: 198, tickets: 0 }),
    }
    const panel = panelOf(service)

    const { json } = await call((req, res) => panel.handler(req, res), { url: BASE + '/api/dream', method: 'POST' })
    expect(json).toMatchObject({ ran: true, wrote: false, events: 198 })
  })

  it('answers 503 when this deployment has no dreaming plugin', async () => {
    const panel = panelOf(new FakeService())
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/dream',
      method: 'POST',
    })
    expect(response.status).toBe(503)
  })

  it('reports what the dream threw instead of an empty socket', async () => {
    const service = new FakeService()
    service.dreaming = {
      inspect: () => ({ inboxLines: 0, topics: 0, dueReasons: [] }),
      run: async () => {
        throw new Error('没有模型路由')
      },
    }
    const panel = panelOf(service)
    const { response, json } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/dream',
      method: 'POST',
    })
    expect(response.status).toBe(500)
    expect(json).toEqual({ error: '没有模型路由' })
  })

  it('refuses a cross-origin write', async () => {
    const service = new FakeService()
    let ran = 0
    service.dreaming = {
      inspect: () => ({ inboxLines: 0, topics: 0, dueReasons: [] }),
      run: async () => {
        ran += 1
        return { ran: true, candidates: '' }
      },
    }
    const panel = panelOf(service)
    const { response } = await call((req, res) => panel.handler(req, res), {
      url: BASE + '/api/dream',
      method: 'POST',
      headers: { origin: 'https://evil.example', host: '127.0.0.1:3080' },
    })
    expect(response.status).toBe(403)
    expect(ran).toBe(0)
  })
})