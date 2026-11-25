import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dispatcher } from '../src/dispatch/dispatcher.ts'
import { WorkerPool } from '../src/dispatch/pool.ts'
import type { WorkerJob, WorkerResult, WorkerSpawner } from '../src/dispatch/spawner.ts'
import { TicketBoard } from '../src/dispatch/tickets.ts'
import { threadKey } from '../src/domain/model.ts'
import { GuestCapabilities, installGuestBoundaries, type DesktopRequest } from '../src/external/capabilities.ts'
import { ExternalRuntime } from '../src/external/runtime.ts'

const source = 'nearbot'
const instance = '11111111-1111-4111-8111-111111111111'
const botId = '22222222-2222-4222-8222-222222222222'
const otherBot = '22222222-2222-4222-8222-222222222223'
const session = '33333333-3333-4333-8333-333333333333'
const scheduleId = '44444444-4444-4444-8444-444444444444'
const thread = { source, instance, channel: 'private', channelId: session }
const input = { botId, thread, idempotencyKey: 'create-once', task: 'Prepare meeting notes' }
const bot = { botId, source, instance, persona: 'A concise scheduling assistant' }
const good = { stopReason: 'completed', output: 'Public result' }
const roots = new Set<string>()
const close = new Set<() => Promise<void>>()

function fixture(path?: string) {
  const stateDir = path ?? mkdtempSync(join(tmpdir(), 'super110-external-'))
  roots.add(stateDir)
  const time = { wall: Date.parse('2026-11-22T00:00:00.000Z'), monotonic: 1, live: true }
  const faults: unknown[] = []
  const runs: WorkerJob[] = []
  const completions: ((result: WorkerResult) => void)[] = []
  const sent: { worker: string; text: string; key?: string }[] = []
  const talked: { botId: string; thread: unknown; text: string; sender: { id: string; name: string } }[] = []
  const spawner: WorkerSpawner = {
    async spawn(job) {
      // Read real committed SQLite state before the model boundary sees the initial task.
      expect(runtime.store.getTicket(job.ticketId)?.assignment?.status).toBe('running')
      runs.push(job)
      return { sessionId: job.external!.sessionId, result: new Promise(resolve => completions.push(resolve)), async dispose() {} }
    },
    async send(worker, text, _signal, key) { sent.push({ worker, text, ...(key === undefined ? {} : { key }) }) },
    publicResult: async () => ({ stopReason: 'completed', output: 'Public follow-up' }),
    waitIdle: async () => true,
    interrupt: () => {},
  }
  const board = new TicketBoard(ticket => runtime.changed(ticket), ticket => runtime.persist(ticket))
  const dispatcher = new Dispatcher({ board, pool: new WorkerPool(1, false), spawner,
    mayLaunch: ticket => runtime.mayLaunch(ticket), now: () => time.wall })
  const runtime = new ExternalRuntime({ stateDir, board, dispatcher,
    isSourceLive: (kind, id) => time.live && kind === source && id === instance,
    onFault: (error) => faults.push(error), now: () => time.wall, monotonic: () => time.monotonic,
    talk: async (payload) => { talked.push(payload) } })
  runtime.open()
  runtime.recover()
  runtime.startClock()
  const shutdown = async () => {
    if (!close.delete(shutdown)) return
    await runtime.close()
    runtime.disposeStore()
  }
  close.add(shutdown)
  const lease = (ttlMs = 15_000) => runtime.schedules.setLease({ source, instance, ttlMs })
  return { runtime, board, dispatcher, stateDir, time, runs, completions, shutdown, sent, talked, lease, faults }
}

afterEach(async () => {
  for (const stop of [...close]) await stop()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.clear()
})

describe('work the Super dispatches itself', () => {
  it('reaches the adapter that serves the conversation it was dispatched from', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const seen: { botId: string; ticketId: string; channelId: string; status: string; result?: string }[] = []
    f.runtime.observeTickets(view => seen.push({ botId: view.botId, ticketId: view.ticketId, channelId: view.thread.channelId, status: view.status,
      ...(view.result === undefined ? {} : { result: view.result.text }) }))
    // No start() call, so the ticket carries no adapter reservation: this is the shape a
    // Super creates with its own dispatch tool.
    const ticket = f.board.create({ goal: 'Write the page', threads: [{ key: threadKey(thread), thread }],
      originTriggerId: 'super110/tool', fromPerson: true, trigger: { text: 'Write the page', sender: '用户' } })
    expect(seen).toContainEqual({ botId, ticketId: ticket.id, channelId: session, status: 'queued' })
    f.board.report(ticket.id, { kind: 'ready', text: 'the page is written' }, f.time.wall)
    // The adapter sees the worker's words too, which is what it files as the answer.
    expect(seen.at(-1)).toMatchObject({ botId, ticketId: ticket.id, result: 'the page is written' })
  })

  it('stays silent about tickets whose thread belongs to no configured Bot', async () => {
    const f = fixture()
    const seen: string[] = []
    f.runtime.observeTickets(view => seen.push(view.ticketId))
    f.board.create({ goal: 'Nobody asked', threads: [{ key: threadKey(thread), thread }],
      originTriggerId: 'super110/tool', fromPerson: true, trigger: { text: 'Nobody asked', sender: '用户' } })
    expect(seen).toEqual([])
  })
})

describe('the conversation with a Bot', () => {
  it('hands the words to that Bot without creating a ticket or a worker', async () => {
    const f = fixture()
    f.lease()
    const words = { idempotencyKey: 'talk-once', botId, thread, text: '你是 Worker 吗', sender: { id: 'person-1', name: 'HuanLin' } }
    await Promise.all([f.runtime.talk(words), f.runtime.talk(words)])
    expect(f.talked).toHaveLength(1)
    expect(f.talked[0]).toEqual({ botId, thread, text: '你是 Worker 吗', sender: { id: 'person-1', name: 'HuanLin' } })
    // A conversation is not work: no worker ran for it.
    expect(f.runs).toHaveLength(0)
  })
  it('refuses a conversation it cannot hand to a Super', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-external-'))
    roots.add(stateDir)
    const board = new TicketBoard(() => {}, () => {})
    const dispatcher = new Dispatcher({ board, pool: new WorkerPool(1, false),
      spawner: { async spawn() { throw new Error('no workers here') } } as unknown as WorkerSpawner,
      mayLaunch: () => false })
    const runtime = new ExternalRuntime({ stateDir, board, dispatcher, isSourceLive: () => true, onFault: () => {} })
    runtime.open()
    const shutdown = async () => { await runtime.close(); runtime.disposeStore() }
    close.add(shutdown)
    await expect(runtime.talk({ idempotencyKey: 'talk-none', botId, thread, text: 'hi', sender: { id: 'p', name: 'P' } }))
      .rejects.toThrow(/Super/)
  })
})

describe('typed external tickets', () => {
  it('atomically reserves one stable ticket for same-key retries and refuses changed commands', async () => {
    const f = fixture()
    await expect(f.runtime.configureBot(bot)).rejects.toThrow(/lease/)
    f.lease()
    await f.runtime.configureBot(bot)
    const [a, b] = await Promise.all([f.runtime.start(input), f.runtime.start(input)])
    expect(a.ticketId).toBe(b.ticketId)
    await f.runtime.drive()
    expect(f.runs).toHaveLength(1)
    expect(f.runs[0]?.external).toEqual({ botId, persona: bot.persona, sessionId: a.workerSessionId })
    await expect(f.runtime.start({ ...input, task: 'Changed task' })).rejects.toThrow(/idempotency/)
    await expect(f.runtime.start({ ...input, idempotencyKey: 'same-session-different-command' })).rejects.toThrow()
    expect(f.runtime.get({ ...a, botId: otherBot })).toBeUndefined()
    expect(f.runtime.get({ ...a, thread: { ...thread, instance: otherBot } })).toBeUndefined()
    f.completions[0]!(good)
    await vi.waitFor(() => expect(f.runtime.get(a)?.result?.text).toBe('Public result'))
    await f.shutdown()
    const restarted = fixture(f.stateDir)
    expect(await restarted.runtime.start(input)).toMatchObject({ ticketId: a.ticketId, status: 'suspended' })
    expect(restarted.runs).toHaveLength(0)
    expect(restarted.faults).toEqual([])
  })

  it('queues a follow-up while a Worker runs and delivers once to the same Worker', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const a = await f.runtime.start(input)
    await f.runtime.drive()
    const message = { ...a, idempotencyKey: 'message-once', text: 'One follow-up' }
    await f.runtime.message(message)
    await f.runtime.message(message)
    await f.runtime.drive()
    expect(f.sent).toEqual([])
    f.completions[0]!(good)
    await vi.waitFor(() => expect(f.runtime.get(a)?.status).toBe('suspended'))
    await f.runtime.drive()
    await vi.waitFor(() => expect(f.runtime.get(a)?.result?.text).toBe('Public follow-up'))
    expect(f.sent).toEqual([{ worker: a.workerSessionId, key: 'product:message-once', text: message.text }])
    expect(f.runs).toHaveLength(1)
    await expect(f.runtime.message({ ...message, text: 'Changed' })).rejects.toThrow(/idempotency/)
    const stopped = await f.runtime.stop({ ...a, idempotencyKey: 'stop-once' })
    expect(stopped.status).toBe('ended')
    expect(await f.runtime.stop({ ...a, idempotencyKey: 'stop-once' })).toEqual(stopped)
    expect(f.runtime.fromWorker(a.workerSessionId!)).toBeUndefined()
    expect(f.faults).toEqual([])
  })

  it('does not re-run an indeterminate activation after a process restart', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const a = await f.runtime.start(input)
    await f.runtime.drive()
    expect(f.runtime.get(a)?.status).toBe('running')
    await f.shutdown()
    const restarted = fixture(f.stateDir)
    restarted.lease()
    const repeated = await restarted.runtime.start(input)
    expect(repeated).toMatchObject({ ticketId: a.ticketId, status: 'failed' })
    await restarted.runtime.drive()
    expect(restarted.runs).toHaveLength(0)
  })
})

const scheduleInput = { idempotencyKey: 'schedule-create', scheduleId, botId, name: 'Briefing', cron: '30 8 * * *',
  timezone: 'Asia/Shanghai', text: 'Prepare an agenda', enabled: true }

describe('Guest cron', () => {
  it('waits for a live lease, coalesces missed occurrences using the timezone, and replays by cursor across restart', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const row = await f.runtime.schedules.upsert(scheduleInput)
    expect(row.nextAt).toBe(Date.parse('2026-11-22T00:30:00.000Z'))
    f.time.wall = Date.parse('2026-11-25T01:00:00.000Z')
    f.time.monotonic = 20_000
    await f.runtime.drive()
    expect(f.runtime.schedules.occurrencesAfter()).toEqual({ cursor: 0, items: [] })
    f.lease()
    await f.runtime.drive()
    const page = f.runtime.schedules.occurrencesAfter()
    expect(page.items).toHaveLength(1)
    const [o] = page.items
    expect(o).toMatchObject({ created: true, scheduleId, occurrenceAt: Date.parse('2026-11-25T00:30:00.000Z') })
    expect(o?.ticket.thread.channelId).toBe(o?.occurrenceId)
    expect(f.runs).toHaveLength(1)
    f.completions[0]!(good)
    await vi.waitFor(() => expect(f.runtime.get(o!.ticket)?.status).toBe('suspended'))
    await f.shutdown()
    const restarted = fixture(f.stateDir)
    restarted.time.wall = f.time.wall
    restarted.lease()
    await restarted.runtime.drive()
    expect(restarted.runtime.schedules.occurrencesAfter()).toEqual(page)
    expect(restarted.runtime.schedules.occurrencesAfter(page.cursor)).toEqual({ cursor: page.cursor, items: [] })
    expect(restarted.runs).toHaveLength(0)
  })

  it('atomically admits manual triggers; unavailable targets never produce a new Session', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const ticket = await f.runtime.start(input)
    await f.runtime.drive()
    await f.runtime.schedules.upsert({ ...scheduleInput, target: ticket })
    const command = { idempotencyKey: 'manual', scheduleId, botId }
    const occ = await f.runtime.schedules.run(command)
    expect(occ).toMatchObject({ created: false, ticket: { ticketId: ticket.ticketId } })
    expect(await f.runtime.schedules.run(command)).toEqual(occ)
    await f.runtime.stop({ ...ticket, idempotencyKey: 'stop-target' })
    f.time.wall += 86_400_000
    await f.runtime.drive()
    expect(f.runtime.schedules.get(scheduleId, botId)?.status).toBe('error')
    await expect(f.runtime.schedules.run({ ...command, idempotencyKey: 'attempt-closed' })).rejects.toThrow()
    expect(f.runtime.schedules.occurrencesAfter().items).toEqual([occ])
    expect(f.runs).toHaveLength(1)
  })
})

describe('restricted capabilities', () => {
  it('uses only registered resource names and rejects unauthorized Workers', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const a = await f.runtime.start(input)
    await f.runtime.drive()
    const caps = new GuestCapabilities(f.runtime)
    const signal = new AbortController().signal
    const read = vi.fn(async () => 'Approved page')
    await expect(caps.read(a.workerSessionId!, 'Docs', signal)).rejects.toThrow(/unavailable/)
    caps.registerBrowser({ sites: ['Docs'], read })
    await expect(caps.read(a.workerSessionId!, 'Unapproved', signal)).rejects.toThrow(/unavailable/)
    await expect(caps.read(otherBot, 'Docs', signal)).rejects.toThrow(/authorized/)
    await expect(caps.read(a.workerSessionId!, 'Docs', signal)).resolves.toBe('Approved page')
    expect(read).toHaveBeenCalledTimes(1)
    f.lease(0)
    await expect(caps.read(a.workerSessionId!, 'Docs', signal)).rejects.toThrow(/authorized/)
  })

  it('publishes a fixed-action desktop proposal then consumes approval once, including after the Worker becomes idle', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const a = await f.runtime.start(input)
    await f.runtime.drive()
    const caps = new GuestCapabilities(f.runtime)
    const requests: DesktopRequest[] = []
    const action = vi.fn(async () => 'Approved window status')
    caps.observeDesktopRequests(p => requests.push(p))
    caps.registerDesktop({ apps: { Notes: ['status', 'activate'] }, act: action })
    const signal = new AbortController().signal
    const worker = a.workerSessionId!
    await expect(caps.act(worker, 'Unknown', 'status', signal)).rejects.toThrow(/unavailable/)
    await caps.act(worker, 'Notes', 'status', signal)
    await caps.act(worker, 'Notes', 'status', signal)
    expect(requests).toHaveLength(1)
    const [p] = requests
    expect(p?.scope).toMatchObject({ botId, ticketId: a.ticketId, workerSessionId: worker, thread })
    expect(action).not.toHaveBeenCalled()
    const approve = { requestId: p!.requestId, workerSessionId: worker, app: 'Notes', action: 'status', signal }
    f.completions[0]!(good)
    await vi.waitFor(() => expect(f.runtime.get(a)?.status).toBe('suspended'))
    await expect(caps.approveDesktopRequest({ ...approve, action: 'activate' })).rejects.toThrow(/unavailable/)
    await expect(caps.approveDesktopRequest({ ...approve, workerSessionId: otherBot })).rejects.toThrow(/unavailable/)
    expect(await Promise.all([caps.approveDesktopRequest(approve), caps.approveDesktopRequest(approve)])).toEqual(['Approved window status', 'Approved window status'])
    expect(action).toHaveBeenCalledTimes(1)
    f.lease(0)
    f.lease()
    await expect(caps.approveDesktopRequest(approve)).rejects.toThrow(/unavailable/)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('refuses expired and reload-lost approvals before calling the provider', async () => {
    const f = fixture()
    f.lease()
    await f.runtime.configureBot(bot)
    const a = await f.runtime.start(input)
    await f.runtime.drive()
    const caps = new GuestCapabilities(f.runtime)
    const action = vi.fn(async () => 'Status')
    const provider = { apps: { Notes: ['status'] }, act: action }
    caps.registerDesktop(provider)
    const signal = new AbortController().signal
    const workerSessionId = a.workerSessionId!
    let requestId = ''
    caps.observeDesktopRequests(x => { requestId = x.requestId })
    await caps.act(workerSessionId, 'Notes', 'status', signal)
    const approval = { app: 'Notes', action: 'status', requestId, workerSessionId, signal }
    const reloaded = new GuestCapabilities(f.runtime)
    reloaded.registerDesktop(provider)
    await expect(reloaded.approveDesktopRequest(approval)).rejects.toThrow(/unavailable/)
    f.time.wall += 50_000
    await expect(caps.approveDesktopRequest(approval)).rejects.toThrow(/unavailable/)
    expect(action).not.toHaveBeenCalled()
  })
})

/**
 * The Guest is the user's own container, so a ticket Worker keeps the working
 * tools that container mounts. What the ticket still gates is whether it may act.
 */
async function boundary() {
  const f = fixture()
  f.lease()
  await f.runtime.configureBot(bot)
  const started = await f.runtime.start(input)
  await f.runtime.drive()
  const ctx = new Context()
  const handler = vi.fn(async () => 'done')
  const dispose = async () => { await ctx.fiber.dispose() }
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  // A stand-in for a mounted working tool (shell, files, web…), which used to
  // be filtered out of a Guest ticket by name.
  for (const name of ['working_tool', 'nearbot_propose_bot']) ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }, execute: handler,
  }))
  installGuestBoundaries(ctx, f.runtime, new GuestCapabilities(f.runtime))
  const worker = { id: started.workerSessionId } as Agent
  const scope = createScope(ctx, worker)
  Object.assign(worker, { ctx: scope.ctx })
  await ctx.serial(scopeTarget(worker, worker), 'agent/created', { agent: worker, source: 'startup' })
  const signal = new AbortController().signal
  const call = async (name: string) => (await ctx.tools.execute({
    agent: worker, signal, calls: [{ type: 'tool-call', id: 't1', name, arguments: '{}' }],
  })).results[0]?.result.isError
  return { f, ctx, worker, handler, started, scope, call, signal,
    async stop() { await scope.dispose(); await dispose() } }
}

it('hands a Guest ticket Worker the working tools of its own Guest', async () => {
  const b = await boundary()
  try {
    const toolSet = await b.ctx.tools.resolve({ agent: b.worker, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: b.signal })
    try { expect(b.ctx.tools.definitions(b.worker, toolSet).map(tool => tool.name).sort()).toEqual(['nearbot_propose_bot', 'working_tool']) }
    finally { toolSet.dispose() }
    expect(await b.call('working_tool')).toBeFalsy()
    expect(await b.call('nearbot_propose_bot')).toBeFalsy()
    expect(b.handler).toHaveBeenCalledTimes(2)
    const prompt = JSON.stringify(await b.ctx.systemPrompt.assemble({ scope: b.worker }))
    expect(prompt).toContain(bot.persona)
    // The policy no longer tells the Worker to go without the tools it has.
    expect(prompt).not.toContain('Do not attempt to acquire tools')
    expect(prompt).toContain('nearbot_publish_artifact')
  } finally { await b.stop() }
})

it('refuses the same tools once no running Worker holds the ticket', async () => {
  const b = await boundary()
  try {
    expect(await b.call('working_tool')).toBeFalsy()
    expect(b.handler).toHaveBeenCalledTimes(1)
    // The authorization lease is what makes the Worker running at all.
    b.f.lease(0)
    expect(await b.call('working_tool')).toBe(true)
    expect(b.handler).toHaveBeenCalledTimes(1)
    // A renewed leash admits it again — the gate is live, not a one-time latch.
    b.f.lease()
    expect(await b.call('working_tool')).toBeFalsy()
    expect(b.handler).toHaveBeenCalledTimes(2)
    // An ended ticket is nobody's running Worker, whatever the leash says.
    b.f.board.end(b.started.ticketId, 'person', 'the person stopped asking')
    expect(await b.call('working_tool')).toBe(true)
    expect(b.handler).toHaveBeenCalledTimes(2)
  } finally { await b.stop() }
})
