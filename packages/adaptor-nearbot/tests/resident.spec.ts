import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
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
