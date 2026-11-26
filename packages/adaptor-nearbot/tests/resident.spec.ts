import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { afterEach, expect, it, vi } from 'vitest'
import { Config, Super110 } from '@super110/core'
import { NearBotSource, nearBotFactory, presentationSource, sessionSource, type MessageCommand } from '../src/source.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

type ToolExecute = (args: Record<string, unknown>) => Promise<unknown>

/** A NearBot Control stand-in that records every bridge event it accepts. */
async function control() {
  const queue: object[] = []
  const events: Record<string, unknown>[] = []
  const uploads: string[] = []
  const status = new Map<string, number>()
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/api/bridge/commands') {
      const next = queue.shift()
      if (next === undefined) {
        await delay(20)
        res.writeHead(204).end()
      } else res.writeHead(200).end(JSON.stringify(next))
      return
    }
    if (url.pathname === '/api/bridge/files/bot.chat.file') {
      const name = url.searchParams.get('name') ?? ''
      uploads.push(name)
      events.push({ type: 'upload', name })
      res.writeHead(201).end(JSON.stringify({ id: randomUUID(), name, mediaType: 'application/pdf', size: Buffer.concat(chunks).length }))
      return
    }
    const event = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
    events.push(event)
    res.writeHead(status.get(String(event.type)) ?? 204).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('fake Control has no port')
  return { credentials: { url: 'http://127.0.0.1:' + address.port, token: 'a'.repeat(64) }, queue, events, uploads, status }
}

/** One configured Bot whose resident session is a recording stand-in. */
async function resident(credentials: { url: string; token: string }) {
  const stateDir = mkdtempSync(join(tmpdir(), 'super110-nearbot-resident-'))
  cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
  const tools = new Map<string, ToolExecute>()
  const followups: unknown[] = []
  const agent = {
    status: 'idle',
    session: { id: 'super110-bot-alpha', header: { createdAt: 0 } },
    followup: (message: unknown) => { followups.push(message) },
    cancel: () => {},
  }
  const scope = {
    systemPrompt: { getSectionOrder: () => 0, getContextOrder: () => 0, section: () => {}, context: () => () => {} },
    tools: {
      register: (tool: { name: string; execute: ToolExecute }) => { tools.set(tool.name, tool.execute) },
      restrict: () => () => {},
    },
  } as unknown as Context
  const open = async (options: { setup?: (scope: Context) => void }) => {
    options.setup?.(scope)
    return { agent, dispose: async () => {} }
  }
  const ctx = {
    reflect: { provide: () => {} },
    workspaceRegistry: { create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }) },
    agents: { create: open, resume: open },
    permissionPresets: { set: () => {} },
    sessionTitle: { rename: () => {} },
    get: () => undefined,
  } as unknown as Context
  const service = new Super110(ctx, { stateDir, config: Config({ listenMode: 'denylist', listen: [], bots: [{ id: 'alpha' }] }) })
  service.registerSource(nearBotFactory())
  await service.start()
  await service.startSource('nearbot', 'inbox', credentials, 'alpha')
  cleanup.push(() => service.dispose())
  const source = service.bots.get('alpha')!.sourceForResident('nearbot')
  if (!(source instanceof NearBotSource)) throw new Error('NearBot source did not start')
  return { service, source, agent, tools, followups, sessionId: agent.session.id, stateDir }
}

function message(id: string, extra: Partial<MessageCommand> = {}): MessageCommand {
  return { type: 'session.message', id, leaseId: 'lease-' + id, botId: 'remote-bot', sessionId: 'chat-1', body: 'Prepare the report.', ...extra }
}

it('presents a file after the conclusion of the same turn and keeps it below the reply', async () => {
  const nearbot = await control()
  const bot = await resident(nearbot.credentials)
  const exports = join(bot.stateDir, 'presented-files')
  mkdirSync(exports)
  writeFileSync(join(exports, 'report.pdf'), 'report')
  nearbot.queue.push(message('turn-1'))
  await vi.waitFor(() => expect(bot.followups).toHaveLength(1))
  await expect(bot.tools.get('super110_reply')!({ text: 'The report is ready.' })).resolves.toMatchObject({ ok: true })
  expect(sessionSource(bot.service, bot.sessionId, { requireCurrentTurn: true, channel: 'session' })).toBeUndefined()
  const source = presentationSource(bot.service, bot.sessionId)
  expect(source).toBe(bot.source)
  await source!.presentFile({ path: 'presented-files/report.pdf' }, bot.stateDir)
  expect(nearbot.events.map((event) => event.type)).toEqual(['session.reply', 'upload'])
})

function frames(service: Super110, agent: { session: { id: string } }) {
  let index = 0
  const observe = (frame: object) => service.observeAssistantStream(agent as unknown as Agent, frame as AssistantStreamFrame)
  return {
    start: () => observe({ type: 'start', attemptId: 'attempt-1', revision: 0, turn: 1, step: 1 }),
    delta: (argumentsDelta: string, name?: string) => observe({
      type: 'chunk', attemptId: 'attempt-1', revision: index, index: index++, time: 0,
      chunk: { type: 'tool-call-delta', index: 0, id: 'call-1', ...(name === undefined ? {} : { name }), argumentsDelta },
    }),
  }
}

it('streams the conclusion being written as cumulative drafts and stops once it is delivered', async () => {
  const nearbot = await control()
  const bot = await resident(nearbot.credentials)
  nearbot.queue.push(message('turn-1'))
  await vi.waitFor(() => expect(bot.followups).toHaveLength(1))
  const stream = frames(bot.service, bot.agent)
  stream.start()
  stream.delta('{"kind":"conclusion","text":"The report', 'super110_reply')
  stream.delta(' is \\"ready\\"')
  stream.delta(' — see below.')
  const drafts = () => nearbot.events.filter((event) => event.type === 'session.reply.draft')
  await vi.waitFor(() => expect(drafts().at(-1)?.body).toBe('The report is "ready" — see below.'))
  expect(drafts()[0]).toEqual({ type: 'session.reply.draft', commandId: 'turn-1', leaseId: 'lease-turn-1', body: 'The report' })
  expect(drafts().length).toBeLessThanOrEqual(2)
  stream.delta(' Extra')
  await bot.tools.get('super110_reply')!({ text: 'The report is "ready" — see below.' })
  await delay(250)
  expect(nearbot.events.at(-1)).toMatchObject({ type: 'session.reply', commandId: 'turn-1' })
  expect(drafts().map((event) => event.body)).not.toContain('The report is "ready" — see below. Extra')
})

it('sends no drafts for progress replies or peer threads and stops after Control refuses them', async () => {
  const nearbot = await control()
  const bot = await resident(nearbot.credentials)
  nearbot.queue.push(message('turn-1'))
  await vi.waitFor(() => expect(bot.followups).toHaveLength(1))
  const stream = frames(bot.service, bot.agent)
  stream.start()
  stream.delta('{"kind":"progress","text":"Still working', 'super110_reply')
  bot.source.draft({ source: 'nearbot', instance: 'inbox', channel: 'peer', channelId: 'thread-1', replyToMessageId: 'turn-1' }, 'Peer text')
  await delay(200)
  expect(nearbot.events).toEqual([])

  nearbot.status.set('session.reply.draft', 400)
  const thread = { source: 'nearbot', instance: 'inbox', channel: 'session', channelId: 'chat-1', replyToMessageId: 'turn-1' }
  bot.source.draft(thread, 'First')
  await vi.waitFor(() => expect(nearbot.events).toHaveLength(1))
  for (const text of ['First two', 'First two three']) {
    bot.source.draft(thread, text)
    await delay(200)
  }
  expect(nearbot.events).toEqual([{ type: 'session.reply.draft', commandId: 'turn-1', leaseId: 'lease-turn-1', body: 'First' }])
})
