import { createServer, type ServerResponse } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Config, Super110, type InboundEvent, type ThreadRef } from '@super110/core'
import { NearBotControl } from '../src/control.ts'
import { NearBotSource, nearBotFactory, type BridgeCommand, type MessageCommand } from '../src/source.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function command(id: string, leaseId: string): MessageCommand {
  return { id, leaseId, type: 'session.message', botId: 'remote-bot', sessionId: 'session-1', body: id }
}

async function wire() {
  const token = 'a'.repeat(64)
  const queue: (BridgeCommand | number)[] = []
  const inbound: InboundEvent[] = []
  const acknowledged: ThreadRef[] = []
  const events: unknown[] = []
  const requests: string[] = []
  const auth: (string | undefined)[] = []
  const logs: string[] = []
  let replyStatus = 204
  let hold: ServerResponse | undefined
  const server = createServer(async (req, res) => {
    auth.push(req.headers.authorization)
    requests.push(req.method + ' ' + req.url)
    if (req.url === '/api/bridge/commands') {
      const current = queue.shift()
      if (current === undefined) {
        hold = res
        await delay(30)
        res.writeHead(204).end()
      } else if (typeof current === 'number') res.writeHead(current).end()
      else res.writeHead(200).end(JSON.stringify(current))
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const event = JSON.parse(Buffer.concat(chunks).toString())
    events.push(event)
    if (event.type === 'approval.request') res.writeHead(201).end(JSON.stringify({ id: 'approval-1' }))
    else res.writeHead(replyStatus).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const addr = server.address()
  if (typeof addr !== 'object' || addr === null) throw new Error('fake server has no port')
  const credentials = { url: 'http://127.0.0.1:' + addr.port, token }
  const factory = nearBotFactory()
  const connect = () => {
    const host = {
      ingest: async (event: InboundEvent) => { inbound.push(event) },
      log: (_level: string, message: string) => { logs.push(message) },
      onReplyDelivered: (thread: ThreadRef) => { acknowledged.push(thread) },
    }
    const source = factory.create('inbox', credentials, host) as NearBotSource
    cleanup.push(() => source.stop())
    return source
  }
  return { source: connect(), connect, queue, requests, inbound, events, auth, token, logs, acknowledged, credentials,
    replyWith: (status: number) => { replyStatus = status }, held: () => hold }
}

it('creates, updates, restores, routes and deletes sandbox Bots without replaying stale commands', async () => {
  const f = await wire()
  const stateDir = mkdtempSync(join(tmpdir(), 'super110-nearbot-control-'))
  cleanup.push(async () => rmSync(stateDir, { recursive: true, force: true }))
  const names = new Map<string, string>()
  const calls: { session: string; message: unknown }[] = []
  const disposed: string[] = []
  const routes = new Map<string, unknown>()
  const personas = new Map<string, () => string>()
  const dispatches = new Map<string, (args: { goal: string }) => Promise<{ ticket_id: string }>>()
  let workersDisposed = 0
  async function mount(configuredBotId?: string) {
    const open = async (options: { sessionId: string; setup: (scope: Context) => void }) => {
      const id = String(options.sessionId)
      options.setup({
        systemPrompt: {
          getSectionOrder: () => 0,
          getContextOrder: () => 0,
          section: (section: { name: string; text: string | (() => string) }) => {
            if (section.name === 'deployment:persona-prefix') {
              const { text } = section
              personas.set(id, typeof text === 'function' ? text : () => text)
            }
          },
          context: () => () => {},
        },
        tools: {
          register: (tool: { name: string; execute: (args: { goal: string }) => Promise<{ ticket_id: string }> }) => {
            if (tool.name === 'super110_dispatch') dispatches.set(id, tool.execute)
          },
          restrict: () => () => {},
        },
      } as unknown as Context)
      return {
        agent: {
          status: 'idle',
          session: { id, header: { createdAt: 0 } },
          followup: (message: unknown) => { calls.push({ session: id, message }) },
          model: { select: async (route: unknown) => { routes.set(id, route) } },
        },
        dispose: async () => { disposed.push(id) },
      }
    }
    const ctx = {
      reflect: { provide: () => {} },
      workspaceRegistry: {
        create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }),
      },
      agents: { create: open, resume: (options: { resumeSessionId: string; setup: (scope: Context) => void }) => open({
        sessionId: options.resumeSessionId, setup: options.setup,
      }) },
      subagents: {
        startActivation: async () => ({
          childId: 'worker-1',
          result: new Promise(() => {}),
          dispose: async () => { workersDisposed += 1 },
        }),
        interrupt: () => {},
      },
      permissionPresets: { set: () => {} },
      sessionTitle: { rename: (session: { id: string }, name: string) => names.set(session.id, name) },
      get: () => undefined,
    } as unknown as Context
    const core = new Super110(ctx, { stateDir, config: Config({
      listenMode: 'denylist', listen: [],
      ...(configuredBotId === undefined ? {} : { bots: [{ id: configuredBotId, name: 'Static configuration' }] }),
    }) })
    core.registerSource(nearBotFactory())
    await core.start()
    const control = new NearBotControl(core, f.credentials, (message) => f.logs.push(message))
    void control.start()
    const stop = async () => {
      await control.stop()
      await core.dispose()
    }
    cleanup.push(stop)
    return { core, stop }
  }

  const create: BridgeCommand = { type: 'bot.create', id: 'create', leaseId: 'l1', botId: 'remote-bot', name: 'First', persona: 'Helpful' }
  const update: BridgeCommand = { ...create, id: 'update', leaseId: 'l4', name: 'Updated', persona: 'Careful', model: { provider: 'p', model: 'm' } }
  const remove: BridgeCommand = { type: 'bot.delete', id: 'delete', leaseId: 'l6', botId: create.botId }
  const second: BridgeCommand = { ...create, id: 'create-second', leaseId: 'l3', botId: 'second-bot', name: 'Second' }
  const firstSession = 'super110-bot-' + create.botId
  const secondSession = 'super110-bot-' + second.botId
  const reply = { botId: create.botId, source: 'nearbot', instance: 'control-remote-bot', channel: 'session', channelId: 'session-1', replyToMessageId: 'unready' } as const
  const manifest = join(stateDir, 'nearbot-bots.json')
  const h = await mount()
  f.queue.push(command('unready', 'l0'), create, command('unready', 'l2'), second, { ...command('other', 'l5'), botId: second.botId })
  await vi.waitFor(() => expect(calls.map(({ session }) => session)).toEqual([firstSession, secondSession]))
  expect(f.logs).toContain('NearBot message has no active managed Bot; leaving the command to re-lease')
  expect(f.events).toEqual([
    { type: 'command.ack', commandId: 'create', leaseId: 'l1', ok: true },
    { type: 'command.ack', commandId: 'create-second', leaseId: 'l3', ok: true },
  ])
  await h.core.bots.get(create.botId)!.deliver(reply, { text: 'answer' })
  expect(f.events.at(-1)).toEqual({ type: 'session.reply', commandId: 'unready', leaseId: 'l2', body: 'answer' })
  expect(names.get(firstSession)).toBe('First')
  const original = h.core.bots.get(create.botId)!
  const { ticket_id: ticketId } = await dispatches.get(firstSession)!({ goal: 'Keep working on this ticket' })
  expect(original.getTicket(ticketId)).toMatchObject({ status: 'open', stage: 'working' })
  expect(personas.get(firstSession)?.()).toBe('Helpful')
  f.replyWith(404)
  f.queue.push(update)
  await vi.waitFor(() => expect(f.events.at(-1)).toEqual({ type: 'command.ack', commandId: 'update', leaseId: 'l4', ok: true }))
  expect(names.get(firstSession)).toBe('Updated')
  expect(routes.get(firstSession)).toEqual(update.model)
  expect(personas.get(firstSession)?.()).toBe('Careful')
  expect(h.core.bots.get(create.botId)).toBe(original)
  expect(original.getTicket(ticketId)).toMatchObject({ status: 'open', stage: 'working' })
  expect(workersDisposed).toBe(0)
  const saved = readFileSync(manifest, 'utf8')
  expect(saved).toContain('Careful')
  expect(saved).not.toContain(f.token)
  expect(disposed).not.toContain(firstSession)
  await h.stop()
  expect(disposed).toContain(firstSession)

  const restarted = await mount()
  f.replyWith(204)
  f.queue.push({ ...create, leaseId: 'replay-old' }, { ...update, leaseId: 'replay-update' }, command('restored', 'r1'))
  await vi.waitFor(() => expect(calls.map(({ session }) => session)).toEqual([firstSession, secondSession, firstSession]))
  expect(names.get(firstSession)).toBe('Updated')
  expect(routes.get(firstSession)).toEqual(update.model)
  expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'update', leaseId: 'replay-update', ok: true })
  const botState = restarted.core.bots.get(create.botId)!.stateDir
  f.queue.push(remove, { ...remove, id: 'delete-missing', leaseId: 'l7' }, { ...create, leaseId: 'replay-deleted' })
  await vi.waitFor(() => expect(f.events.at(-1)).toEqual({ type: 'command.ack', commandId: 'create', leaseId: 'replay-deleted', ok: true }))
  expect(restarted.core.bots.get(create.botId)).toBeUndefined()
  expect(restarted.core.bots.get(second.botId)).toBeDefined()
  expect(existsSync(botState)).toBe(true)
  expect(JSON.parse(readFileSync(manifest, 'utf8')).bots).toEqual([{ id: second.botId, name: second.name, persona: second.persona }])
  await restarted.stop()

  const shadowed = await mount(second.botId)
  f.queue.push({ ...create, id: 'create-after-conflict', leaseId: 'r2' })
  await vi.waitFor(() => expect(f.events.at(-1)).toEqual({
    type: 'command.ack', commandId: 'create-after-conflict', leaseId: 'r2', ok: true,
  }))
  expect(f.logs).toContain('Skipping saved NearBot Bot ' + second.botId + ': ID is configured outside NearBot control')
  expect(shadowed.core.bots.get(second.botId)?.sourceForResident('nearbot')).toBeUndefined()
  expect(names.get(secondSession)).toBe('Static configuration')
  expect(shadowed.core.bots.get(create.botId)?.sourceForResident('nearbot')).toBeDefined()
  expect(JSON.parse(readFileSync(manifest, 'utf8')).bots).toContainEqual({
    id: second.botId, name: second.name, persona: second.persona,
  })
})

it('refuses to send a bridge token over plain HTTP except on loopback', () => {
  const host = { ingest: async () => {}, log: () => {} }
  const source = (url: string) => new NearBotSource('inbox', { url, token: 'a'.repeat(64) }, host)
  expect(() => source('http://nearbot.example')).toThrow('HTTPS')
  expect(() => source('http://localhost.nearbot.example')).toThrow('HTTPS')
  expect(() => source('http://localhost:8080')).not.toThrow()
  expect(() => source('http://127.0.0.1:8080')).not.toThrow()
  expect(() => source('http://[::1]:8080')).not.toThrow()
  expect(() => source('https://nearbot.example')).not.toThrow()
})

it('routes two commands in one session by command id and accepts only one final text for each', async () => {
  const f = await wire()
  f.queue.push(command('one', 'lease-1'), command('two', 'lease-2'))
  await f.source.start()
  await vi.waitFor(() => expect(f.inbound).toHaveLength(2))
  const [first, second] = f.inbound
  expect(first).toMatchObject({
    eventId: 'one',
    thread: { source: 'nearbot', instance: 'inbox', channel: 'session', channelId: 'session-1', replyToMessageId: 'one' },
    addressed: true, origin: 'person', text: 'one',
  })
  await expect(f.source.deliver(first!.thread, { text: 'working', progress: true })).rejects.toThrow('plain-text conclusion')
  await expect(f.source.deliver(first!.thread, { text: '你'.repeat(6000) })).rejects.toThrow('16')
  await f.source.deliver(second!.thread, { text: 'answer two' })
  await expect(f.source.deliver(second!.thread, { text: 'duplicate' })).rejects.toThrow('no unanswered')
  await expect(f.source.deliver({ ...first!.thread, channelId: 'other-session' }, { text: 'wrong room' })).rejects.toThrow('no unanswered')
  await f.source.deliver(first!.thread, { text: 'answer one' })
  expect(f.events).toEqual([
    { type: 'session.reply', commandId: 'two', leaseId: 'lease-2', body: 'answer two' },
    { type: 'session.reply', commandId: 'one', leaseId: 'lease-1', body: 'answer one' },
  ])
  expect(new Set(f.auth)).toEqual(new Set(['Bearer ' + f.token]))
  expect(f.requests).toContain('POST /api/bridge/events')
})

it('deduplicates a command with no answer yet and retries an answer on a new lease', async () => {
  const f = await wire()
  f.queue.push(command('one', 'lease-1'), command('one', 'lease-2'))
  await f.source.start()
  await vi.waitFor(() => expect(f.held()).toBeDefined())
  expect(f.inbound).toHaveLength(1)
  expect(f.events).toEqual([])
  f.replyWith(404)
  const thread = f.inbound[0]!.thread
  await expect(f.source.deliver(thread, { text: 'late answer' })).rejects.toThrow('HTTP 404')
  f.replyWith(204)
  f.queue.push(command('one', 'lease-3'))
  await vi.waitFor(() => expect(f.source.status().outboundPerMinute).toBe(1))
  expect(f.inbound).toHaveLength(1)
  expect(f.events).toEqual([
    { type: 'session.reply', commandId: 'one', leaseId: 'lease-2', body: 'late answer' },
    { type: 'session.reply', commandId: 'one', leaseId: 'lease-3', body: 'late answer' },
  ])
})

it('reports poll failures, backs off, recovers, and aborts an in-flight long poll', async () => {
  const f = await wire()
  f.queue.push(503)
  await f.source.start()
  await vi.waitFor(() => expect(f.logs).toEqual(['NearBot commands returned HTTP 503']))
  expect(f.source.status().link).toBe('down')
  await delay(100)
  expect(f.requests).toEqual(['POST /api/bridge/commands'])
  await vi.waitFor(() => expect(f.source.status().link).toBe('up'), { timeout: 2000 })
  await f.source.stop()
  expect(f.source.status().link).toBe('down')
  const count = f.requests.length
  await delay(100)
  expect(f.requests).toHaveLength(count)
})

it('preserves a pending command and its queued conclusion across a connection replacement', async () => {
  const f = await wire()
  f.queue.push(command('one', 'lease-1'))
  await f.source.start()
  await vi.waitFor(() => expect(f.inbound).toHaveLength(1))
  const thread = f.inbound[0]!.thread
  f.replyWith(404)
  await expect(f.source.deliver(thread, { text: 'queued before reconnect' })).rejects.toThrow('HTTP 404')
  await f.source.stop()
  f.replyWith(204)
  f.queue.push(command('one', 'lease-2'))
  const reconnected = f.connect()
  await reconnected.start()
  await vi.waitFor(() => expect(f.events).toContainEqual({
    type: 'session.reply', commandId: 'one', leaseId: 'lease-2', body: 'queued before reconnect',
  }))
  expect(f.inbound).toHaveLength(1)
})

it('acknowledges a deferred conclusion only when the bridge accepts it', async () => {
  const f = await wire()
  f.queue.push(command('one', 'lease-1'))
  await f.source.start()
  await vi.waitFor(() => expect(f.inbound).toHaveLength(1))
  const thread = f.inbound[0]!.thread
  f.replyWith(404)
  await expect(f.source.deliver(thread, { text: 'late answer' })).rejects.toThrow('HTTP 404')
  expect(f.acknowledged).toEqual([])
  f.replyWith(204)
  f.queue.push(command('one', 'lease-2'))
  await vi.waitFor(() => expect(f.acknowledged).toEqual([thread]))
})

it('posts an approval proposal without requiring a pending message', async () => {
  const f = await wire()
  await f.source.start()
  expect(await f.source.requestApproval(' Publish? ', ' Review this proposal ')).toBe('approval-1')
  expect(f.events).toEqual([{ type: 'approval.request', title: 'Publish?', body: 'Review this proposal' }])
})
