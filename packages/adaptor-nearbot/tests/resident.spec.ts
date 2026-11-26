import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { afterEach, expect, it, vi } from 'vitest'
import { Config, Super110 } from '@super110/core'
import { BUNDLED_ADAPTORS, NearBotControl } from '../src/control.ts'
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
  const files = new Map<string, Buffer>()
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
    if (req.method === 'GET' && url.pathname.startsWith('/api/bridge/uploads/')) {
      const file = req.headers.authorization === 'Bearer ' + 'a'.repeat(64) ? files.get(url.pathname.slice('/api/bridge/uploads/'.length)) : undefined
      if (file === undefined) res.writeHead(404).end()
      else res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(file)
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
  return { credentials: { url: 'http://127.0.0.1:' + address.port, token: 'a'.repeat(64) }, queue, events, uploads, status, files }
}

/** A Super-110 runtime whose agents are recording stand-ins. */
function runtime(services: Record<string, unknown>, bots: { id: string }[]) {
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
    get: (name: string) => services[name],
  } as unknown as Context
  const service = new Super110(ctx, { stateDir, config: Config({ listenMode: 'denylist', listen: [], ...(bots.length === 0 ? {} : { bots }) }) })
  service.registerSource(nearBotFactory())
  cleanup.push(() => service.dispose())
  return { service, agent, tools, followups, stateDir }
}

/** One configured Bot whose resident session is a recording stand-in. */
async function resident(credentials: { url: string; token: string }, services: Record<string, unknown> = {}) {
  const { service, agent, tools, followups, stateDir } = runtime(services, [{ id: 'alpha' }])
  await service.start()
  await service.startSource('nearbot', 'inbox', credentials, 'alpha')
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

it('saves uploaded attachments under DSH_HOME/inbound and hands them to the model', async () => {
  const nearbot = await control()
  const home = mkdtempSync(join(tmpdir(), 'super110-nearbot-home-'))
  cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', home)
  cleanup.push(() => { vi.unstubAllEnvs() })
  const bot = await resident(nearbot.credentials)
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const pdf = Buffer.from('%PDF-1.7 quarterly figures')
  const image = { id: randomUUID(), name: 'screenshot.png', mediaType: 'image/png', size: png.length }
  const document = { id: randomUUID(), name: 'report.pdf', mediaType: 'application/pdf', size: pdf.length }
  const absent = { id: randomUUID(), name: 'notes.txt', mediaType: 'text/plain', size: 5 }
  const traversal = { id: randomUUID(), name: '..', mediaType: 'text/plain', size: pdf.length }
  nearbot.files.set(image.id, png)
  nearbot.files.set(document.id, pdf)
  nearbot.files.set(traversal.id, pdf)
  nearbot.queue.push(message('upload-turn', { body: 'Summarize these.', attachments: [image, document, absent, traversal] }))
  await vi.waitFor(() => expect(bot.followups).toHaveLength(1))
  const inbound = join(home, 'inbound', 'upload-turn')
  expect(readFileSync(join(inbound, 'screenshot.png'))).toEqual(png)
  expect(readFileSync(join(inbound, 'report.pdf'))).toEqual(pdf)
  expect(readFileSync(join(inbound, traversal.id))).toEqual(pdf)
  const wake = bot.followups[0] as { content: { text: string }[]; source: { attachments: number; text: string } }
  expect(wake.source.attachments).toBe(3)
  expect(wake.source.text).toBe('Summarize these.\n[附件未能获取：notes.txt]')
  expect(wake.content[0]!.text).toContain(`<image path="${join(inbound, 'screenshot.png')}" name="screenshot.png"/>`)
  expect(wake.content[0]!.text).toContain(`<file path="${join(inbound, 'report.pdf')}" name="report.pdf"/>`)
})

it('rejects a message command with more than five attachments', async () => {
  const nearbot = await control()
  const bot = await resident(nearbot.credentials)
  const file = { id: randomUUID(), name: 'a.txt', mediaType: 'text/plain', size: 1 }
  nearbot.queue.push(message('too-many', { attachments: Array.from({ length: 6 }, () => file) }), message('next'))
  await vi.waitFor(() => expect(bot.followups).toHaveLength(1), { timeout: 3_000 })
  expect((bot.followups[0] as { source: { text: string } }).source.text).toBe('Prepare the report.')
})

/** DSH's command and skill registries as the resident session would see them. */
function registries() {
  const executed: string[] = []
  const skills = [
    { name: 'pdf-report', description: 'Produce a PDF report.', invocation: { modelInvocable: true, userInvocable: true }, source: 'bundled', provider: 'test' },
    { name: 'model-only', description: 'Internal routing.', invocation: { modelInvocable: true, userInvocable: false }, source: 'bundled', provider: 'test' },
  ]
  const services = {
    commands: {
      list: () => [{ name: 'compact', description: 'Compact the conversation context.' }],
      find: (_agent: unknown, name: string) => name === 'compact' ? { name } : undefined,
      execute: async (_agent: unknown, line: string) => {
        executed.push(line)
        return { commandId: 'command-1', result: { kind: 'success', text: 'Context compacted.' } }
      },
    },
    skills: {
      list: async () => skills,
      get: async (name: string) => {
        const skill = skills.find((entry) => entry.name === name)
        return skill === undefined ? undefined : { ...skill, content: 'Lay the report out on A4.' }
      },
    },
    workingDirectory: { ensure: async () => '/workspace' },
  }
  return { services, executed }
}

it('runs a slash command without waking the model and answers with its result', async () => {
  const nearbot = await control()
  const { services, executed } = registries()
  const bot = await resident(nearbot.credentials, services)
  nearbot.queue.push(message('command-turn', { body: '/compact keep the plan' }))
  await vi.waitFor(() => expect(nearbot.events).toContainEqual({
    type: 'session.reply', commandId: 'command-turn', leaseId: 'lease-command-turn', body: 'Context compacted.',
  }))
  expect(executed).toEqual(['/compact keep the plan'])
  expect(bot.followups).toEqual([])
})

it('loads a user-invocable skill beside the message and leaves other text to the model', async () => {
  const nearbot = await control()
  const { services, executed } = registries()
  const bot = await resident(nearbot.credentials, services)
  nearbot.queue.push(message('skill-turn', { body: '/pdf-report for the third quarter' }))
  await vi.waitFor(() => expect(bot.followups).toHaveLength(2))
  const [wake, skill] = bot.followups as { content: { text: string }[]; source: { kind: string; text?: string; name?: string } }[]
  expect(wake!.source).toMatchObject({ kind: 'super110', text: '/pdf-report for the third quarter' })
  expect(skill!.source).toEqual({ kind: 'skill-invocation', name: 'pdf-report', form: 'instructions' })
  expect(skill!.content[0]!.text).toContain('<skill_content name="pdf-report">')
  expect(skill!.content[0]!.text).toContain('Lay the report out on A4.')

  nearbot.queue.push(message('hidden-turn', { body: '/model-only now' }), message('path-turn', { body: '/usr/bin is missing' }))
  await vi.waitFor(() => expect(bot.followups).toHaveLength(4))
  expect((bot.followups as { source: { kind: string } }[]).slice(2).map(({ source }) => source.kind)).toEqual(['super110', 'super110'])
  expect(executed).toEqual([])
  expect(await bot.service.bots.get('alpha')!.slashCatalog()).toEqual({
    commands: [{ name: 'compact', description: 'Compact the conversation context.' }],
    skills: [{ name: 'pdf-report', description: 'Produce a PDF report.' }],
  })
})

it('reports the runtime catalog once a managed Bot opens and again when it changes', async () => {
  const nearbot = await control()
  const { services } = registries()
  const { service } = runtime(services, [])
  service.registerSource({ kind: 'telegram', create: () => { throw new Error('not configured') } })
  await service.start()
  const debug: string[] = []
  const controller = new NearBotControl(service, nearbot.credentials, () => {}, BUNDLED_ADAPTORS, (line) => debug.push(line))
  cleanup.push(() => controller.stop())
  const catalogs = () => nearbot.events.filter((event) => event.type === 'runtime.catalog')
  void controller.start()
  await vi.waitFor(() => expect(catalogs()).toHaveLength(1))
  expect(catalogs()[0]).toMatchObject({ commands: [], skills: [] })
  nearbot.queue.push({ type: 'bot.create', id: 'create-1', leaseId: 'lease-create', botId: 'remote-bot', name: 'Analyst', persona: 'Precise' })
  await vi.waitFor(() => expect(catalogs()).toHaveLength(2))
  expect(catalogs()[1]).toEqual({
    type: 'runtime.catalog',
    commands: [{ name: 'compact', description: 'Compact the conversation context.' }],
    skills: [{ name: 'pdf-report', description: 'Produce a PDF report.' }],
    adaptors: BUNDLED_ADAPTORS.map(({ id, name }) => ({ id, name, enabled: id === 'nearbot' || id === 'telegram' })),
  })
  expect(debug).toEqual([])
})

it('stops resending a catalog that an older Control refuses', async () => {
  const nearbot = await control()
  nearbot.status.set('runtime.catalog', 400)
  const { service } = runtime({}, [])
  await service.start()
  const debug: string[] = []
  const controller = new NearBotControl(service, nearbot.credentials, () => {}, BUNDLED_ADAPTORS, (line) => debug.push(line))
  cleanup.push(() => controller.stop())
  void controller.start()
  await vi.waitFor(() => expect(debug).toEqual(['NearBot Control does not accept the runtime catalog']))
  await delay(300)
  expect(nearbot.events.filter((event) => event.type === 'runtime.catalog')).toHaveLength(1)
})
