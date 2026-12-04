import { createServer, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Config, Super110, type InboundEvent, type ThreadRef } from '@super110/core'
import { NearBotControl } from '../src/control.ts'
import { maxPresentedBytes, type FileReference } from '../src/present.ts'
import { NearBotBridge, NearBotSource, nearBotFactory, type BridgeCommand, type MessageCommand } from '../src/source.ts'
import { NearBotWorker } from '../src/worker.ts'
import { NearBotWorkerSpawner } from '../src/worker-spawner.ts'
import { registerWakeTools } from '../src/wake-tools.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function command(id: string, leaseId: string): MessageCommand {
  return { id, leaseId, type: 'session.message', botId: 'remote-bot', sessionId: 'session-1', body: id }
}

async function wire() {
  const token = 'a'.repeat(64)
  const workerToken = 'b'.repeat(64)
  const queue: (BridgeCommand | number)[] = []
  const workerCommands: object[] = []
  const sessions = new Map<string, { id: string; botId: string }>()
  const taskBoards = new Map<string, Set<string>>()
  const artifacts = new Map<string, { name: string; body: string }[]>()
  const files = new Map<string, FileReference[]>()
  const uploads: { path: string; target: string; body: Buffer; file: FileReference; clientId: string | null }[] = []
  const inbound: InboundEvent[] = []
  const acknowledged: ThreadRef[] = []
  const events: unknown[] = []
  const catalogs: unknown[] = []
  const requests: string[] = []
  const auth: (string | undefined)[] = []
  const peerAuth: (string | undefined)[] = []
  const modelClearCapabilities: (string | string[] | undefined)[] = []
  const logs: string[] = []
  let replyStatus = 204
  let legacyReplies = false
  let hold: ServerResponse | undefined
  let beforeWorkerCreateReply: Promise<void> | undefined
  let beforeWorkerAnnouncementReply: Promise<void> | undefined
  let workerAnnouncementStatus = 204
  let loseWorkerCreateReplies = 0
  let workerCancelStatus = 204
  const server = createServer(async (req, res) => {
    auth.push(req.headers.authorization)
    const peerToken = req.headers['x-nearbot-peer-token']
    peerAuth.push(typeof peerToken === 'string' ? peerToken : undefined)
    requests.push(req.method + ' ' + req.url)
    if (req.url === '/api/bridge/peers') {
      res.writeHead(200).end(JSON.stringify([{ id: 'review-bot', name: 'Review Bot' }]))
      return
    }
    if (req.url === '/api/bridge/commands') {
      modelClearCapabilities.push(req.headers['nearbot-model-clear'])
      const current = req.headers.authorization === 'Bearer ' + workerToken ? workerCommands.shift() : queue.shift()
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
    const bytes = Buffer.concat(chunks)
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname.startsWith('/api/bridge/files/')) {
      const worker = url.pathname.endsWith('/worker.session.file')
      const target = (worker ? url.searchParams.get('sessionId') : url.searchParams.get('botId')) ?? ''
      const name = url.searchParams.get('name') ?? ''
      if (req.headers['content-type'] !== 'application/octet-stream' ||
          req.headers.authorization !== 'Bearer ' + (worker ? workerToken : token)) {
        res.writeHead(403).end()
        return
      }
      const file = { id: randomUUID(), name, size: bytes.length, mediaType: 'application/octet-stream' }
      uploads.push({ path: url.pathname, target, body: bytes, file, clientId: url.searchParams.get('clientId') })
      if (worker) files.set(target, [...(files.get(target) ?? []), file])
      res.writeHead(201).end(JSON.stringify(file))
      return
    }
    const event = JSON.parse(bytes.toString())
    if (event.type === 'runtime.catalog') {
      catalogs.push(event)
      res.writeHead(204).end()
      return
    }
    if (event.type === 'worker.tasks.list' || event.type === 'worker.task.remove') {
      const tickets = taskBoards.get(event.botId)
      if (event.type === 'worker.tasks.list') res.writeHead(200).end(JSON.stringify([...(tickets ?? [])]))
      else {
        tickets?.delete(event.ticketId)
        res.writeHead(204).end()
      }
      return
    }
    events.push(event)
    if (event.type === 'bot.wake.promise.create') {
      res.writeHead(201).end(JSON.stringify({ id: 'promise-1', ...event.wake }))
    } else if (event.type === 'bot.wake.promise.update') {
      res.writeHead(200).end(JSON.stringify(event.wake))
    } else if (event.type === 'bot.message.send') {
      res.writeHead(201).end(JSON.stringify({ id: 'outbound-message', threadId: event.replyToId ?? 'new-thread' }))
    } else if (event.type === 'worker.task.update') {
      const tickets = taskBoards.get(event.botId) ?? new Set<string>()
      tickets.add(event.workerTask.ticketId)
      taskBoards.set(event.botId, tickets)
      res.writeHead(204).end()
    } else if (event.type === 'worker.session.announce') {
      await beforeWorkerAnnouncementReply
      res.writeHead(workerAnnouncementStatus).end()
    } else if (event.type === 'worker.session.question') {
      res.writeHead(204).end()
    } else if (event.type === 'worker.session.create') {
      let session = sessions.get(event.requestId)
      if (session === undefined) {
        session = { id: 'worker-' + sessions.size, botId: event.botId }
        sessions.set(event.requestId, session)
        workerCommands.push({ type: 'worker.task', id: session.id + '-task', leaseId: 'task-lease', sessionId: session.id, body: event.task })
      }
      const gate = beforeWorkerCreateReply
      beforeWorkerCreateReply = undefined
      await gate
      if (loseWorkerCreateReplies > 0) {
        loseWorkerCreateReplies--
        res.destroy()
        return
      }
      res.writeHead(201).end(JSON.stringify({ id: session.id, status: 'running' }))
    } else if (event.type === 'worker.session.followup' || event.type === 'worker.session.cancel') {
      if (event.type === 'worker.session.cancel' && workerCancelStatus !== 204) {
        res.writeHead(workerCancelStatus).end()
        return
      }
      workerCommands.push(event.type === 'worker.session.followup'
        ? { type: 'worker.followup', id: event.sessionId + '-followup', leaseId: 'followup-lease', sessionId: event.sessionId, body: event.body }
        : { type: 'worker.cancel', id: event.sessionId + '-cancel', leaseId: 'cancel-lease', sessionId: event.sessionId })
      res.writeHead(204).end()
    } else if (event.type === 'worker.session.peek') {
      const session = [...sessions.values()].find(({ id, botId }) => id === event.sessionId && botId === event.botId)
      if (session === undefined) res.writeHead(404).end()
      else res.writeHead(200).end(JSON.stringify({ status: 'running', steps: [
        { title: 'Read README.md', status: 'completed', recordedAt: new Date().toISOString() },
        { title: 'Ran tests', status: 'failed', recordedAt: new Date().toISOString() },
      ] }))
    } else if (event.type === 'worker.session.result') {
      for (const [requestId, session] of sessions) {
        if (!String(event.commandId).startsWith(session.id + '-')) continue
        queue.push({ type: 'worker.result', id: event.commandId + '-result', leaseId: 'result-lease',
          sessionId: session.id, botId: session.botId, requestId, status: event.status, body: event.body,
          artifacts: [...(artifacts.get(session.id) ?? [])], files: [...(files.get(session.id) ?? [])] })
      }
      res.writeHead(204).end()
    } else if (event.type === 'worker.session.message' || event.type === 'worker.session.artifact' || event.type === 'worker.session.step') {
      if (event.type === 'worker.session.artifact') {
        artifacts.set(event.sessionId, [...(artifacts.get(event.sessionId) ?? []), { name: event.name, body: event.body }])
      }
      res.writeHead(201).end('{}')
    } else if (event.type === 'bot.chat.file.present') {
      const file = uploads.find(({ file }) => file.id === event.fileId)?.file
      res.writeHead(file === undefined ? 404 : 201).end(JSON.stringify(file))
    } else if (event.type === 'approval.request') res.writeHead(201).end(JSON.stringify({ id: 'approval-1' }))
    else if (legacyReplies && event.type === 'session.reply' && event.workerVerification !== undefined) {
      res.writeHead(400).end(JSON.stringify({ error: 'invalid JSON body' }))
    } else res.writeHead(replyStatus).end()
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
  return { source: connect(), connect, queue, requests, inbound, events, catalogs, auth, peerAuth, modelClearCapabilities, token, logs, acknowledged, credentials,
    sessions, taskBoards, uploads, worker: { url: credentials.url, token: workerToken },
    holdWorkerAnnouncement: () => {
      const gate = Promise.withResolvers<void>()
      beforeWorkerAnnouncementReply = gate.promise
      return gate.resolve
    },
    workerAnnouncementWith: (status: number) => { workerAnnouncementStatus = status },
    holdWorkerCreate: () => {
      const gate = Promise.withResolvers<void>()
      beforeWorkerCreateReply = gate.promise
      return gate.resolve
    },
    loseWorkerCreateReply: (count = 1) => { loseWorkerCreateReplies = count },
    workerCancelWith: (status: number) => { workerCancelStatus = status },
    replyWith: (status: number) => { replyStatus = status },
    legacyReplies: () => { legacyReplies = true },
    held: () => hold }
}

it('uploads Bot-local bytes without ending the chat turn and rejects unsafe paths', async () => {
  const f = await wire()
  const home = mkdtempSync(join(tmpdir(), 'super110-nearbot-files-'))
  cleanup.push(async () => rmSync(home, { recursive: true, force: true }))
  const exports = join(home, 'presented-files')
  mkdirSync(exports)
  const content = Buffer.from([0, 255, 10])
  const local = join(exports, '报告.pdf')
  writeFileSync(local, content)
  const privatePath = join(home, 'private.yml')
  writeFileSync(privatePath, 'private data')
  symlinkSync(privatePath, join(exports, 'symlink.yml'))
  const large = join(exports, 'large.pdf')
  writeFileSync(large, '')
  truncateSync(large, maxPresentedBytes + 1)
  await f.source.start()
  f.queue.push(command('file-turn', 'file-lease'))
  await vi.waitFor(() => expect(f.inbound).toHaveLength(1))
  for (const path of [privatePath, join(exports, 'symlink.yml'), exports, large]) {
    await expect(f.source.presentFile({ path }, home)).rejects.toThrow()
  }
  await expect(f.source.presentFile({ path: local, fileId: randomUUID() }, home)).rejects.toThrow('exactly one')
  expect(f.uploads).toHaveLength(0)
  const result = await f.source.presentFile({ path: 'presented-files/报告.pdf' }, home)
  expect(f.uploads).toEqual([{
    path: '/api/bridge/files/bot.chat.file', target: 'remote-bot', body: content, file: result, clientId: expect.any(String),
  }])
  expect(result).toMatchObject({ name: '报告.pdf', size: 3 })
  expect(f.events).toEqual([])
  await f.source.deliver(f.inbound[0]!.thread, { text: 'Attached.' })
  expect(f.events).toEqual([{ type: 'session.reply', commandId: 'file-turn', leaseId: 'file-lease', body: 'Attached.' }])
})

it('ingests Control wakes in their owed chat and replies through the leased command', async () => {
  const f = await wire()
  const wake = {
    type: 'bot.wake',
    id: 'timer-turn', leaseId: 'lease-1', botId: 'remote-bot', sessionId: 'owed-chat',
    wake: { reason: 'schedule', scheduleId: 'schedule-1', scheduledAt: '2026-11-26T10:00:00Z', prompt: 'Summarize activity.' },
  } as const
  f.queue.push(wake, { ...wake, leaseId: 'lease-2' })
  await f.source.start()
  await vi.waitFor(() => expect(f.requests.filter((r) => r === 'POST /api/bridge/commands').length).toBeGreaterThan(2))
  expect(f.inbound).toEqual([expect.objectContaining({
    eventId: 'timer-turn', origin: 'wake',
    sender: { id: 'nearbot-control', name: 'NearBot scheduler' },
    text: expect.stringContaining('Summarize activity.'),
    thread: { source: 'nearbot', instance: 'inbox', channel: 'session', channelId: 'owed-chat', replyToMessageId: 'timer-turn' },
  })])
  await f.source.deliver(f.inbound[0]!.thread, { text: 'Activity summarized.' })
  expect(f.events).toContainEqual({ type: 'session.reply', commandId: 'timer-turn', leaseId: 'lease-2', body: 'Activity summarized.' })
  const promise = { outcome: 'Check again', dueAt: '2026-11-26T12:00:00Z' }
  await expect(f.source.manageWake('promise.create', promise)).resolves.toMatchObject({ id: 'promise-1', ...promise })
  expect(f.events).toContainEqual({ type: 'bot.wake.promise.create', botId: 'remote-bot', wake: promise })
})

it('receives a peer request distinctly from self traffic and sends a reply in the same thread', async () => {
  const f = await wire()
  f.source.setPeerToken('test-peer-token')
  f.queue.push({
    type: 'bot.message', id: 'peer-request', leaseId: 'peer-lease', botId: 'remote-bot', threadId: 'peer-request',
    fromBotId: 'review-bot', fromBotName: 'Review Bot', body: 'Ready for review?',
  })
  void f.source.start()
  await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'peer-request', leaseId: 'peer-lease', ok: true }))
  expect(f.inbound).toEqual([{
    eventId: 'peer-request', origin: 'peer', addressed: true, attachments: [], text: 'Ready for review?',
    sender: { id: 'review-bot', name: 'Peer Review Bot' },
    thread: { source: 'nearbot', instance: 'inbox', channel: 'peer', channelId: 'peer-request', channelName: 'Peer Review Bot', replyToMessageId: 'peer-request' },
  }])
  expect(await f.source.listPeers()).toEqual([{ id: 'review-bot', name: 'Review Bot' }])
  expect(await f.source.sendPeer('Please review.', { toBotId: 'review-bot' })).toEqual({ id: 'outbound-message', threadId: 'new-thread' })
  expect(await f.source.sendPeer('Ready.', { replyToId: 'peer-request' })).toEqual({ id: 'outbound-message', threadId: 'peer-request' })
  expect(f.events.filter(event => (event as { type: string }).type === 'bot.message.send')).toEqual([
    { type: 'bot.message.send', toBotId: 'review-bot', body: 'Please review.', requestId: expect.any(String) },
    { type: 'bot.message.send', replyToId: 'peer-request', body: 'Ready.', requestId: 'peer-reply:peer-request' },
  ])
  expect(f.peerAuth.filter(Boolean)).toEqual(['test-peer-token', 'test-peer-token', 'test-peer-token'])
})

it('awaits the Worker announcement and does not create a Session when it fails', async () => {
  const f = await wire()
  const spawner = new NearBotWorkerSpawner(new NearBotBridge(f.credentials), 'remote-bot', () => {})
  const job = { ticketId: 'ticket', requestId: 'ticket:1', goal: 'Review the release', task: 'Review the release',
    originalRequest: '请审阅发布说明', signal: new AbortController().signal }
  const release = f.holdWorkerAnnouncement()
  const started = spawner.spawn(job)
  const notice = { type: 'worker.session.announce', botId: 'remote-bot', requestId: job.requestId,
    body: '我会请 Worker 处理这个任务：请审阅发布说明' }
  try {
    await vi.waitFor(() => expect(f.events).toEqual([notice]))
    expect(f.sessions.size).toBe(0)
  } finally {
    release()
  }
  await started
  expect(f.events).toEqual([notice, {
    type: 'worker.session.create', botId: 'remote-bot', requestId: job.requestId, title: '请审阅发布说明', task: job.task,
    taskDescription: job.goal,
  }])
  f.workerAnnouncementWith(503)
  await expect(spawner.spawn({ ...job, requestId: 'ticket:2' })).rejects.toThrow('Worker Session announcement returned HTTP 503')
  expect(f.sessions.has('ticket:2')).toBe(false)
})

it('uses a short Chinese Worker title without shortening the task description', async () => {
  const f = await wire()
  const spawner = new NearBotWorkerSpawner(new NearBotBridge(f.credentials), 'remote-bot', () => {})
  const goal = '制作一个独立的个人介绍网页，包含个人背景和项目。' + '详细要求'.repeat(20)
  const job = { ticketId: 'site', goal, task: 'Internal prompt', signal: new AbortController().signal }
  for (const [requestId, title, expected] of [
    ['named', '制作自我介绍网页', '制作自我介绍网页'],
    ['missing', undefined, '写个网页介绍你自己'],
    ['long', '介绍网页'.repeat(12), '介绍网页'.repeat(7) + '介绍网…'],
    ['emoji', '网'.repeat(30) + '🌐介绍', '网'.repeat(30) + '🌐…'],
  ] as const) {
    await spawner.spawn({ ...job, requestId, originalRequest: '写个网页介绍你自己。再写上项目。', ...(title === undefined ? {} : { title }) })
    expect(f.events.at(-1)).toMatchObject({ requestId, title: expected, task: job.task, taskDescription: goal })
  }
})

it('creates, updates, restores, routes and deletes sandbox Bots without replaying stale commands', async () => {
  const f = await wire()
  const stateDir = mkdtempSync(join(tmpdir(), 'super110-nearbot-control-'))
  cleanup.push(async () => rmSync(stateDir, { recursive: true, force: true }))
  const names = new Map<string, string>()
  const calls: { session: string; message: unknown }[] = []
  const disposed: string[] = []
  const routes = new Map<string, unknown>()
  const personas = new Map<string, () => string>()
  type DispatchArgs = { goal: string; continue_ticket_id?: string; announcement?: string; title?: string }
  const dispatches = new Map<string, (args: DispatchArgs) => Promise<{ ticket_id: string }>>()
  const dispatchRequired = new Map<string, string[] | undefined>()
  const peeks = new Map<string, (args: { ticket_id: string }) => Promise<unknown>>()
  const replies = new Map<string, (args: {
    text: string; ticket_id: string; to: string; verification_verdict?: 'verified' | 'unverified'
    verification_notes?: string; verified_evidence?: string[]
  }) => Promise<unknown>>()
  const tells = new Map<string, (args: { message: string; ticket_id: string; reply_to: string }) => Promise<unknown>>()
  const asks = new Map<string, (args: { ticket_id: string; question: string }) => Promise<unknown>>()
  const statuses = new Map<string, (args: { ticket_id: string; artifact_name?: string }) => Promise<unknown>>()
  type WakeTool = (args: Record<string, string>, exec: { agent: { id: string } }) => Promise<unknown>
  const wakeTools = new Map<string, WakeTool>()
  type StorageTable = {
    size: number
    entries: () => IterableIterator<[string, unknown]>
    put: (key: string, value: unknown) => void
    deleteMany: (keys: readonly string[]) => void
  }
  const domains = new Map<string, { table: () => StorageTable; close: () => void }>()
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
          register: (tool: { name: string; parameters?: { required?: string[] }; execute: (args: DispatchArgs) => Promise<{ ticket_id: string }> }) => {
            if (tool.name === 'super110_dispatch') {
              dispatchRequired.set(id, tool.parameters?.required)
              dispatches.set(id, tool.execute)
            }
            if (tool.name === 'super110_reply') replies.set(id, tool.execute as never)
            if (tool.name === 'super110_tell') tells.set(id, tool.execute as never)
            if (tool.name === 'super110_ask_person') asks.set(id, tool.execute as never)
            if (tool.name === 'super110_peek') peeks.set(id, tool.execute as never)
            if (tool.name === 'super110_status') statuses.set(id, tool.execute as never)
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
      get: (name: string) => name === 'storageDomain' ? { open: ({ name }: { name: string }) => {
        if (!domains.has(name)) {
          const rows = new Map<string, unknown>()
          domains.set(name, { table: () => ({
            size: rows.size,
            entries: () => rows.entries(),
            put: (key, value) => { rows.set(key, value) },
            deleteMany: (keys) => { for (const key of keys) rows.delete(key) },
          }), close: async () => {} })
        }
        return domains.get(name)
      } } : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'default-provider', model: 'default-model' }) } : undefined,
    } as unknown as Context
    const core = new Super110(ctx, { stateDir, config: Config({
      listenMode: 'denylist', listen: [], watchdogIntervalMs: 500, maxWorkers: 2,
      ...(configuredBotId === undefined ? {} : { bots: [{ id: configuredBotId, name: 'Static configuration' }] }),
    }) })
    core.registerSource(nearBotFactory())
    registerWakeTools({
      super110: core,
      effect: (register: () => unknown) => register(),
      tools: { register: (tool: { name: string; execute: WakeTool }) => {
        wakeTools.set(tool.name, tool.execute)
      } },
    } as unknown as Context)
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
  expect(f.modelClearCapabilities[0]).toBe('1')
  await vi.waitFor(() => expect(f.catalogs.at(-1)).toMatchObject({
    type: 'runtime.catalog', commands: [], skills: [],
    adaptors: expect.arrayContaining([{ id: 'nearbot', name: 'NearBot', enabled: true }, { id: 'telegram', name: 'Telegram', enabled: false }]),
  }))
  expect(dispatchRequired.get(firstSession)).toContain('title')
  expect(f.logs).toContain('NearBot message has no active managed Bot; leaving the command to re-lease')
  expect(f.events).toEqual([
    { type: 'command.ack', commandId: 'create', leaseId: 'l1', ok: true },
    { type: 'command.ack', commandId: 'create-second', leaseId: 'l3', ok: true },
  ])
  await h.core.bots.get(create.botId)!.deliver(reply, { text: 'answer' })
  expect(f.events.at(-1)).toEqual({ type: 'session.reply', commandId: 'unready', leaseId: 'l2', body: 'answer' })
  expect(names.get(firstSession)).toBe('First')
  const original = h.core.bots.get(create.botId)!
  const originalRequest = 'Write the full table.\n  发布完整 UTF-8 artifact, including all five rows.'
  f.queue.push({ ...command('worker-request', 'w1'), body: originalRequest })
  await vi.waitFor(() => expect(calls).toHaveLength(3))
  const announcement = 'I’ll have a Worker finish the table.'
  const { ticket_id: ticketId } = await dispatches.get(firstSession)!({
    goal: 'Keep working on this ticket', title: 'Finish the table', announcement,
  })
  expect(f.events.slice(-2)).toEqual([
    { type: 'worker.session.announce', botId: create.botId, body: announcement, requestId: ticketId + ':1' },
    expect.objectContaining({
      type: 'worker.session.create', requestId: ticketId + ':1', commandId: 'worker-request',
      title: 'Finish the table', taskDescription: 'Keep working on this ticket', task: expect.stringContaining(originalRequest),
    }),
  ])
  expect(original.getTicket(ticketId)).toMatchObject({ status: 'open', stage: 'working' })
  const beforePeek = f.events.length
  expect(await peeks.get(firstSession)!({ ticket_id: ticketId })).toMatchObject({
    ok: true, running: true, recent: ['completed: Read README.md', 'failed: Ran tests'],
  })
  expect(await peeks.get(secondSession)!({ ticket_id: ticketId })).toMatchObject({ ok: false, reason: 'not-found' })
  expect(f.events.slice(beforePeek)).toEqual([{
    type: 'worker.session.peek', botId: create.botId, sessionId: f.sessions.get(ticketId + ':1')?.id, limit: 10,
  }])
  expect(original.getTicket(ticketId)).toMatchObject({ status: 'open', stage: 'working' })
  expect(workersDisposed).toBe(0)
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

  const beforeRestart = f.events.length
  f.taskBoards.set(create.botId, new Set([ticketId, 'forgotten-ticket']))
  f.workerAnnouncementWith(503)
  const restarted = await mount()
  f.workerAnnouncementWith(204)
  f.replyWith(204)
  f.queue.push({ ...create, leaseId: 'replay-old' }, { ...update, leaseId: 'replay-update' }, command('restored', 'r1'))
  await vi.waitFor(() => expect(calls.map(({ session }) => session)).toEqual([firstSession, secondSession, firstSession, firstSession]))
  expect(names.get(firstSession)).toBe('Updated')
  expect(routes.get(firstSession)).toEqual(update.model)
  expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'update', leaseId: 'replay-update', ok: true })
  const resumedBot = restarted.core.bots.get(create.botId)!
  expect(resumedBot.getTicket(ticketId)).toMatchObject({ status: 'open', stage: 'working' })
  expect(f.sessions.size).toBe(1)
  expect(f.events.filter((event) => (event as { type: string }).type === 'worker.session.create')).toHaveLength(2)
  expect(f.events.slice(beforeRestart)).not.toContainEqual(expect.objectContaining({
    type: 'worker.session.announce', requestId: ticketId + ':1',
  }))
  const sessionId = f.sessions.get(ticketId + ':1')!.id
  const workerHome = join(stateDir, 'worker-home')
  const html = '<h1>About Shiling</h1>'
  mkdirSync(join(workerHome, 'worker-workspace'), { recursive: true })
  writeFileSync(join(workerHome, 'worker-workspace', 'about-shiling.html'), html)
  const cards = join(workerHome, 'super110', 'cards')
  mkdirSync(cards, { recursive: true })
  const cardPath = join(cards, 'card-test.png')
  const cardBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/9sAAAAASUVORK5CYII=', 'base64')
  writeFileSync(cardPath, cardBytes)
  const privatePath = join(workerHome, 'private.yml')
  writeFileSync(privatePath, 'private data')
  const escapedCard = join(cards, 'symlink.png')
  symlinkSync(privatePath, escapedCard)
  const worker = new NearBotWorker(new NearBotBridge(f.worker), sessionId, async (body, publish, _signal, step) => {
    if (body.includes('Clarification — Q:')) {
      await worker.presentFile('about-shiling.html', workerHome)
      await expect(worker.presentFile(privatePath, workerHome)).rejects.toThrow('presentable output directory')
      await expect(worker.presentFile(escapedCard, workerHome)).rejects.toThrow('symbolic link')
      await worker.presentFile(cardPath, workerHome)
      return { status: 'completed', body: 'The report is ready.' }
    }
    expect(body).toContain('Keep working on this ticket')
    expect(body).toContain('【用户原话】\n' + originalRequest)
    publish('正在检查'.repeat(2000))
    step({ kind: 'tool', title: 'Ran ' + '检'.repeat(100), body: '输出'.repeat(5000), status: 'completed', startedAt: 1_000, durationMs: 4_200.4 })
    await worker.artifact('findings.md', '# Findings')
    await worker.artifact('明细.md', '# 明细\n梨 ✓')
    return { status: 'blocked', body: 'Which version?' }
  }, (message) => f.logs.push(message))
  cleanup.push(() => worker.stop())
  void worker.start()
  await vi.waitFor(() => expect(resumedBot.getTicket(ticketId)?.stage).toBe('person/blocked'))
  const taskStatus = (status: string) => expect.objectContaining({
    type: 'worker.task.update', botId: create.botId,
    workerTask: expect.objectContaining({ ticketId, goal: 'Keep working on this ticket', sessionId, status }),
  })
  await vi.waitFor(() => expect(f.events).toContainEqual(taskStatus('person/blocked')), { timeout: 2400 })
  expect(f.taskBoards.get(create.botId)).toEqual(new Set([ticketId]))
  await vi.waitFor(() => expect(f.events).toContainEqual({
    type: 'command.ack', commandId: sessionId + '-task-result', leaseId: 'result-lease', ok: true,
  }))
  expect(f.events).toContainEqual(expect.objectContaining({ type: 'worker.session.message', sessionId, role: 'worker', body: expect.not.stringContaining('\uFFFD') }))
  expect(f.events).toContainEqual(expect.objectContaining({ type: 'worker.session.artifact', sessionId, name: 'findings.md', body: '# Findings' }))
  const step = f.events.find((event) => (event as { type: string }).type === 'worker.session.step') as Record<string, unknown>
  expect(step).toMatchObject({ sessionId, kind: 'tool', status: 'completed', startedAt: '1970-01-01T00:00:01.000Z', durationMs: 4_200 })
  expect(Buffer.byteLength(step.title as string)).toBeLessThanOrEqual(200)
  expect(Buffer.byteLength(step.body as string)).toBeLessThanOrEqual(16_000)
  const originalTarget = 'nearbot:control-remote-bot:session:session-1#reply=worker-request'
  expect(f.events).not.toContainEqual(expect.objectContaining({ type: 'worker.session.question' }))
  await expect(asks.get(firstSession)!({ ticket_id: ticketId, question: 'Which version?' })).resolves.toEqual({ ok: true })
  expect(f.events).toContainEqual({
    type: 'worker.session.question', sessionId, resultId: sessionId + '-task-result', body: 'Which version?',
  })
  f.queue.push(command('worker-request', 'r-question'))
  await vi.waitFor(async () => expect(await replies.get(firstSession)!({ text: 'Which version?', ticket_id: ticketId, to: originalTarget })).toMatchObject({ ok: true }))
  f.queue.push(command('clarification', 'r-answer'))
  const answerTarget = 'nearbot:control-remote-bot:session:session-1#reply=clarification'
  await vi.waitFor(async () => expect(await tells.get(firstSession)!({ message: 'Version 2', ticket_id: ticketId, reply_to: answerTarget })).toMatchObject({ ok: true }))
  expect(f.events).toContainEqual(expect.objectContaining({
    type: 'worker.session.followup', sessionId, resultId: sessionId + '-task-result', commandId: 'clarification',
  }))
  await vi.waitFor(() => expect(resumedBot.getTicket(ticketId)?.stage).toBe('person/review'))
  const upload = f.uploads[0]!
  expect(upload).toMatchObject({ path: '/api/bridge/files/worker.session.file', target: sessionId, body: Buffer.from(html) })
  expect(f.uploads).toHaveLength(2)
  expect(f.uploads[1]).toMatchObject({
    path: '/api/bridge/files/worker.session.file', target: sessionId, body: cardBytes, file: { name: 'card-test.png' },
  })
  const fileId = upload.file.id
  const modelId = resumedBot.session.sessionId!
  const nearBot = restarted.core.sourceForSession(modelId, 'nearbot') as NearBotSource
  await expect(nearBot.presentFile({ fileId }, workerHome)).resolves.toEqual(upload.file)
  expect(f.events).toContainEqual({ type: 'bot.chat.file.present', botId: create.botId, fileId })
  await vi.waitFor(() => {
    const stored = [...domains.values()].flatMap((domain) => [...domain.table().entries()])
    expect(stored).toContainEqual([ticketId, expect.objectContaining({
      workerArtifacts: [{ name: 'findings.md', body: '# Findings' }, { name: '明细.md', body: '# 明细\n梨 ✓' }],
      reports: expect.arrayContaining([expect.objectContaining({ kind: 'ready', text: expect.stringContaining('file_id=' + fileId + ' "about-shiling.html"') })]),
    })])
  })
  const resultReply = { text: 'The report is ready.', ticket_id: ticketId, to: answerTarget }
  expect(await statuses.get(firstSession)!({ ticket_id: ticketId })).toMatchObject({
    original_request: originalRequest,
    evidence: {
      text_artifacts: expect.arrayContaining([{ name: '明细.md', excerpt: '# 明细\n梨 ✓', truncated: false }]),
      uploaded_files: expect.arrayContaining([expect.objectContaining({ id: fileId, name: 'about-shiling.html' })]),
    },
  })
  expect(await statuses.get(firstSession)!({ ticket_id: ticketId, artifact_name: '明细.md' })).toEqual({
    name: '明细.md', body: '# 明细\n梨 ✓',
  })
  expect(await replies.get(firstSession)!(resultReply)).toMatchObject({ ok: false, reason: 'verification-required' })
  expect(await replies.get(firstSession)!({
    ...resultReply, verification_verdict: 'verified', verification_notes: 'The table has five rows.', verified_evidence: ['missing.md'],
  })).toMatchObject({ ok: false, reason: 'verification-evidence' })
  const verification = {
    verification_verdict: 'verified' as const,
    verification_notes: 'I checked the item in 明细.md against the request.',
    verified_evidence: ['明细.md'],
  }
  expect(await replies.get(firstSession)!({
    ...resultReply, ...verification, text: '梨'.repeat(5333),
  })).toMatchObject({ ok: false, reason: 'reply-too-long' })
  expect(f.events).not.toContainEqual(expect.objectContaining({ type: 'session.reply', commandId: 'clarification' }))
  expect(resumedBot.getTicket(ticketId)?.status).toBe('open')
  expect(await replies.get(firstSession)!({ ...resultReply, ...verification })).toMatchObject({ ok: true })
  expect(f.events).toContainEqual({
    type: 'session.reply', commandId: 'clarification', leaseId: 'r-answer', workerVerification: 'verified',
    body: 'The report is ready.\n\nVerified: I checked the item in 明细.md against the request.',
  })
  await vi.waitFor(() => expect(f.events).toContainEqual(taskStatus('ended')), { timeout: 2400 })
  f.queue.push({ type: 'bot.update', id: 'clear-model', leaseId: 'clear-lease', botId: create.botId, name: 'Updated', persona: 'Careful', clearModel: true })
  await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'clear-model', leaseId: 'clear-lease', ok: true }))
  expect(routes.get(firstSession)).toEqual({ provider: 'default-provider', model: 'default-model' })
  expect(restarted.core.bots.get(create.botId)).toBe(resumedBot)
  expect(JSON.parse(readFileSync(manifest, 'utf8')).bots.find((bot: { id: string }) => bot.id === create.botId)).not.toHaveProperty('model')
  await worker.stop()
  const { ticket_id: cancelled } = await dispatches.get(firstSession)!({ goal: 'Cancel this worker', title: 'Cancel worker' })
  const cancelledSession = f.sessions.get(cancelled + ':1')!.id
  const run = vi.fn(async (_body: string, _publish: (text: string) => void, signal: AbortSignal) => {
    await delay(60_000, undefined, { signal })
    return { status: 'completed', body: 'Should not finish' } as const
  })
  const cancelledWorker = new NearBotWorker(new NearBotBridge(f.worker), cancelledSession, run, (message) => f.logs.push(message))
  cleanup.push(() => cancelledWorker.stop())
  void cancelledWorker.start()
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
  await resumedBot.cancelTicket(cancelled, 'Cancelled by test')
  await vi.waitFor(() => expect(f.events).toContainEqual({
    type: 'worker.session.result', commandId: cancelledSession + '-cancel', leaseId: 'cancel-lease', status: 'failed', body: 'Worker cancelled.',
  }))
  expect(run.mock.calls[0]![2].aborted).toBe(true)
  await cancelledWorker.stop()
  const releaseCreate = f.holdWorkerCreate()
  const starting = dispatches.get(firstSession)!({ goal: 'Cancel during creation', title: 'Cancel creation' })
  let cancellation: ReturnType<typeof resumedBot.cancelTicket> | undefined
  try {
    const [created] = await vi.waitFor(() => {
      const created = [...f.sessions.entries()].at(-1)!
      expect(f.sessions.size).toBe(3)
      return created
    })
    const id = created.split(':')[0]!
    cancellation = resumedBot.cancelTicket(id, 'Cancel before the Session ID is known')
    await delay(30)
    expect(resumedBot.getTicket(id)?.status).toBe('open')
  } finally {
    releaseCreate()
  }
  expect(await cancellation).toMatchObject({ status: 'ended' })
  expect(f.events).toContainEqual({ type: 'worker.session.cancel', sessionId: 'worker-2' })
  await starting
  expect(resumedBot.getTicket(ticketId)?.status).toBe('ended')
  const beforeContinuation = f.sessions.size
  const arrivals = calls.length
  f.queue.push({ ...command('unrelated-chat', 'different-chat'), sessionId: 'different-chat' })
  await vi.waitFor(() => expect(calls).toHaveLength(arrivals + 1))
  expect(await dispatches.get(firstSession)!({ goal: 'Use the previous result', title: 'Reuse result', continue_ticket_id: ticketId }))
    .toMatchObject({ ok: false, reason: 'invalid-continuation' })
  expect(f.sessions.size).toBe(beforeContinuation)
  const followup = 'Add the original five rows to the report.'
  f.queue.push({ ...command('continue-completed', 'continue-lease'), body: followup })
  await vi.waitFor(() => expect(calls).toHaveLength(arrivals + 2))
  const { ticket_id: continuation } = await dispatches.get(firstSession)!({
    goal: 'Extend the report', title: 'Extend report', continue_ticket_id: ticketId,
  })
  const continuationRequestId = continuation + ':1'
  const continuationSession = f.sessions.get(continuationRequestId)!.id
  expect(continuationSession).not.toBe(sessionId)
  const createContinuation = f.events.find((event): event is { requestId: string; task: string } =>
    (event as { type?: string }).type === 'worker.session.create' &&
    (event as { requestId?: string }).requestId === continuationRequestId)
  expect(createContinuation?.task).toContain(followup)
  expect(createContinuation?.task).toContain(originalRequest)
  expect(createContinuation?.task).toContain('Clarification — Q: Which version?\nA: Version 2')
  expect(createContinuation?.task).toContain(sessionId)
  expect(createContinuation?.task).toContain('The report is ready.')
  expect(createContinuation?.task).toContain('文件名："findings.md"\n# Findings\n\n文件名："明细.md"\n# 明细\n梨 ✓')
  f.queue.push({ type: 'worker.result', id: 'continue-result', leaseId: 'continue-result-lease',
    sessionId: continuationSession, requestId: continuationRequestId, botId: create.botId,
    status: 'completed', body: 'Follow-up report ready' })
  await vi.waitFor(() => expect(resumedBot.getTicket(continuation)?.stage).toBe('person/review'))
  expect(await replies.get(firstSession)!({
    text: 'Follow-up report ready', ticket_id: continuation, to: 'nearbot:control-remote-bot:session:session-1#reply=continue-completed',
    verification_verdict: 'unverified', verification_notes: 'The Worker did not supply evidence for the follow-up.',
  })).toMatchObject({ ok: true })
  expect(f.events).toContainEqual(expect.objectContaining({
    type: 'session.reply', commandId: 'continue-completed', workerVerification: 'unverified',
    body: expect.stringContaining('Not fully verified:'),
  }))
  const { ticket_id: retried } = await dispatches.get(firstSession)!({ goal: 'Retry a failed worker', title: 'Retry worker' })
  const failedAttempt = {
    type: 'worker.result', id: 'retry-failed', leaseId: 'retry-lease',
    botId: create.botId, requestId: retried + ':1', sessionId: f.sessions.get(retried + ':1')!.id,
    status: 'failed', body: 'First attempt failed',
  } as const
  f.queue.push(failedAttempt)
  await vi.waitFor(() => expect(resumedBot.getTicket(retried)?.stage).toBe('person/failed'))
  await resumedBot.retryTicket(retried)
  const secondAttempt = f.sessions.get(retried + ':2')!.id
  expect(secondAttempt).not.toBe(failedAttempt.sessionId)
  f.queue.push({ ...failedAttempt, id: 'late-first-result', status: 'completed', body: 'Stale result' })
  await vi.waitFor(() => expect(f.events).toContainEqual({
    type: 'command.ack', commandId: 'late-first-result', leaseId: failedAttempt.leaseId, ok: true,
  }))
  expect(resumedBot.getTicket(retried)?.stage).not.toBe('person/review')
  f.queue.push({ type: 'worker.milestone', id: 'second-pr', leaseId: 'pr-lease', botId: create.botId,
    requestId: retried + ':2', sessionId: secondAttempt, milestone: 'pr_opened', body: 'Opened https://github.com/o/r/pull/9' })
  await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'second-pr', leaseId: 'pr-lease', ok: true }))
  expect(resumedBot.listTicketReports(retried).at(-1)).toMatchObject({
    kind: 'progress', milestone: 'pr_opened', text: 'Opened https://github.com/o/r/pull/9',
  })
  expect(resumedBot.getTicket(retried)?.status).toBe('open')
  const reportsAfterPr = resumedBot.listTicketReports(retried).length
  f.queue.push({ type: 'worker.milestone', id: 'early-pr', leaseId: 'early-lease', botId: create.botId,
    requestId: retried + ':2', sessionId: 'session-not-saved-yet', milestone: 'progress', body: 'Started' })
  f.queue.push({ type: 'worker.milestone', id: 'second-pr', leaseId: 'pr-relet', botId: create.botId,
    requestId: retried + ':2', sessionId: secondAttempt, milestone: 'pr_opened', body: 'Opened https://github.com/o/r/pull/9' })
  await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'second-pr', leaseId: 'pr-relet', ok: true }))
  expect(f.events).not.toContainEqual(expect.objectContaining({ type: 'command.ack', commandId: 'early-pr' }))
  expect(resumedBot.listTicketReports(retried)).toHaveLength(reportsAfterPr)
  f.queue.push({ ...failedAttempt, id: 'second-result', requestId: retried + ':2', sessionId: secondAttempt,
    status: 'completed', body: 'Second attempt finished' })
  await vi.waitFor(() => expect(resumedBot.getTicket(retried)?.stage).toBe('person/review'))
  f.queue.push({ type: 'worker.milestone', id: 'overtaken', leaseId: 'overtaken-lease', botId: create.botId,
    requestId: retried + ':2', sessionId: secondAttempt, milestone: 'progress', body: 'Checks running' })
  await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'overtaken', leaseId: 'overtaken-lease', ok: true }))
  f.queue.push({ type: 'worker.milestone', id: 'overtaken', leaseId: 'overtaken-relet', botId: create.botId,
    requestId: retried + ':2', sessionId: secondAttempt, milestone: 'progress', body: 'Checks running' })
  await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'command.ack', commandId: 'overtaken', leaseId: 'overtaken-relet', ok: true }))
  const settledReports = resumedBot.listTicketReports(retried)
  expect(settledReports.filter((report) => report.text === 'Checks running')).toHaveLength(1)
  expect(settledReports.at(-1)).toMatchObject({ kind: 'ready', text: 'Second attempt finished' })
  expect(resumedBot.getTicket(retried)?.stage).toBe('person/review')
  f.workerAnnouncementWith(503)
  const { ticket_id: cancelledBeforeCreate } = await dispatches.get(firstSession)!({ goal: 'Cancel after a rejected announcement', title: 'Cancel rejected Worker' })
  expect(resumedBot.getTicket(cancelledBeforeCreate)?.stage).toBe('person/failed')
  const beforeCancel = f.events.length
  await resumedBot.cancelTicket(cancelledBeforeCreate, 'Cancel without starting a Worker')
  expect(resumedBot.getTicket(cancelledBeforeCreate)?.status).toBe('ended')
  expect(f.events.slice(beforeCancel)).toEqual([])
  expect(f.sessions.has(cancelledBeforeCreate + ':1')).toBe(false)

  const { ticket_id: retriedBeforeCreate } = await dispatches.get(firstSession)!({ goal: 'Retry after a rejected announcement', title: 'Retry rejected Worker' })
  expect(resumedBot.getTicket(retriedBeforeCreate)?.stage).toBe('person/failed')
  f.workerAnnouncementWith(204)
  const beforeAnnouncementRetry = f.events.length
  await resumedBot.retryTicket(retriedBeforeCreate)
  expect(f.events.slice(beforeAnnouncementRetry)).toEqual([
    expect.objectContaining({ type: 'worker.session.announce', requestId: retriedBeforeCreate + ':2' }),
    expect.objectContaining({ type: 'worker.session.create', requestId: retriedBeforeCreate + ':2' }),
  ])
  expect(f.sessions.has(retriedBeforeCreate + ':1')).toBe(false)

  f.loseWorkerCreateReply(2)
  const { ticket_id: ambiguous } = await dispatches.get(firstSession)!({ goal: 'Retry a create whose response was lost', title: 'Retry unknown create' })
  expect(resumedBot.getTicket(ambiguous)?.stage).toBe('person/failed')
  const ambiguousRequest = ambiguous + ':1'
  const ambiguousSession = f.sessions.get(ambiguousRequest)!.id
  f.workerCancelWith(503)
  await expect(resumedBot.retryTicket(ambiguous)).rejects.toThrow('Worker Session cancel returned HTTP 503')
  expect(f.sessions.has(ambiguous + ':2')).toBe(false)
  f.workerCancelWith(204)
  const beforeRetry = f.events.length
  await resumedBot.retryTicket(ambiguous)
  expect(f.events.slice(beforeRetry)).toEqual([
    expect.objectContaining({ type: 'worker.session.create', requestId: ambiguousRequest }),
    { type: 'worker.session.cancel', sessionId: ambiguousSession },
    expect.objectContaining({ type: 'worker.session.announce', requestId: ambiguous + ':2' }),
    expect.objectContaining({ type: 'worker.session.create', requestId: ambiguous + ':2' }),
  ])
  const { ticket_id: blocked } = await dispatches.get(firstSession)!({ goal: 'Restart a blocked worker', title: 'Restart Worker' })
  const blockedSession = f.sessions.get(blocked + ':1')!.id
  f.queue.push({ ...failedAttempt, id: 'blocked-before-retry', requestId: blocked + ':1', sessionId: blockedSession,
    status: 'blocked', body: 'Which environment?' })
  await vi.waitFor(() => expect(resumedBot.getTicket(blocked)?.stage).toBe('person/blocked'))
  const beforeBlockedRetry = f.events.length
  await resumedBot.retryTicket(blocked)
  expect(f.events.slice(beforeBlockedRetry)).toContainEqual({ type: 'worker.session.cancel', sessionId: blockedSession })
  const retirementIndex = f.events.findIndex((event, index) => index >= beforeBlockedRetry &&
    (event as { type: string; sessionId?: string }).type === 'worker.session.cancel' &&
    (event as { sessionId?: string }).sessionId === blockedSession)
  const replacementIndex = f.events.findIndex((event) => (event as { type?: string }).type === 'worker.session.create' &&
    (event as { requestId?: string }).requestId === blocked + ':2')
  expect(replacementIndex).toBeGreaterThan(retirementIndex)
  await resumedBot.cancelTicket(blocked, 'Free a Worker slot for the owner-question case')
  await resumedBot.cancelTicket(ambiguous, 'Free a normal Worker slot for the clarification answer')
  const beforeNeedsYou = calls.length
  f.queue.push(command('needs-you-task', 'needs-you-lease'))
  await vi.waitFor(() => expect(calls.length).toBeGreaterThan(beforeNeedsYou))
  const { ticket_id: needsYou } = await dispatches.get(firstSession)!({ goal: 'Ask the owner before publishing', title: 'Publish' })
  const needsYouSession = f.sessions.get(needsYou + ':1')!.id
  f.queue.push({ ...failedAttempt, id: 'needs-you-blocked', requestId: needsYou + ':1', sessionId: needsYouSession,
    status: 'blocked', body: 'Where should it go?' })
  await vi.waitFor(() => expect(resumedBot.getTicket(needsYou)?.stage).toBe('person/blocked'))
  const board = resumedBot['board']
  board.update(needsYou, (ticket) => ({ ...ticket, workerQuestionResultId: 'needs-you-blocked' }))
  await expect(asks.get(firstSession)!({ ticket_id: needsYou, question: 'Where should it go?', options: ['Docs', 'Docs'] } as never))
    .resolves.toMatchObject({ ok: false })
  await expect(asks.get(firstSession)!({ ticket_id: needsYou, question: 'Where should it go?', options: [' The public changelog ', 'The release notes'] } as never))
    .resolves.toEqual({ ok: true })
  expect(f.events).toContainEqual({
    type: 'worker.session.question', sessionId: needsYouSession, resultId: 'needs-you-blocked', body: 'Where should it go?',
    options: ['The public changelog', 'The release notes'],
  })
  const { createdAt, budget } = board.get(needsYou)!
  board.update(needsYou, (ticket) => ({ ...ticket, createdAt: Date.now() - budget.wallMs - 1 }))
  const beforeExpiredAnswer = f.events.length
  await expect(resumedBot.answerWorkerQuestion(needsYouSession, 'needs-you-blocked', 'Too late.', {
    ...reply, replyToMessageId: 'expired-answer',
  })).resolves.toBe(false)
  expect(f.events.slice(beforeExpiredAnswer)).not.toContainEqual(expect.objectContaining({
    type: 'worker.session.followup', sessionId: needsYouSession,
  }))
  board.update(needsYou, (ticket) => ({ ...ticket, createdAt }))
  f.queue.push({ ...command('needs-you-answer', 'answer-lease'), resultId: 'needs-you-blocked',
    workerSessionId: needsYouSession, body: '    The public changelog.\n' })
  await vi.waitFor(() => expect(f.events).toContainEqual({
    type: 'worker.session.followup', sessionId: needsYouSession, resultId: 'needs-you-blocked',
    commandId: 'needs-you-answer', body: '上级让它接着干：Clarification — Q: Where should it go?\nA:     The public changelog.\n',
  }))
  const resetBotId = 'reset-bot'
  const resetBotSession = 'super110-bot-' + resetBotId
  f.queue.push({ ...create, id: 'create-reset-bot', botId: resetBotId },
    { ...command('before-reset', 'reset-lease'), botId: resetBotId })
  await vi.waitFor(() => expect(calls.some(({ session }) => session === resetBotSession)).toBe(true))
  const resetBot = restarted.core.bots.get(resetBotId)!
  await dispatches.get(resetBotSession)!({ goal: 'First slot before reset', title: 'First slot' })
  await dispatches.get(resetBotSession)!({ goal: 'Second slot before reset', title: 'Second slot' })
  await dispatches.get(resetBotSession)!({ goal: 'Reserved slot before reset', title: 'Reserve slot' })
  const beforeReset = resetBot.listTickets({ status: 'open' })
  expect(beforeReset.map((ticket) => ticket.stage)).toEqual(['working', 'working', 'working'])
  await vi.waitFor(() => expect(f.taskBoards.get(resetBotId)).toEqual(new Set(beforeReset.map(ticket => ticket.id))), { timeout: 2400 })
  f.workerCancelWith(503)
  let resetSession: string
  try {
    const reset = await resetBot.resetSession()
    resetSession = reset.sessionId
    expect(reset.tickets).toBe(3)
  } finally {
    f.workerCancelWith(204)
  }
  f.queue.push({ ...command('after-reset', 'reset-lease'), botId: resetBotId })
  await vi.waitFor(() => expect(calls.some(({ session }) => session === resetSession)).toBe(true))
  const { ticket_id: afterReset } = await dispatches.get(resetSession)!({ goal: 'A slot after failed cancellation', title: 'Open slot' })
  expect(f.sessions.has(afterReset + ':1')).toBe(true)
  expect(resetBot.getTicket(afterReset)?.stage).toBe('working')
  await vi.waitFor(() => expect(f.taskBoards.get(resetBotId)).toEqual(new Set([afterReset])), { timeout: 2400 })
  for (const status of ['completed', 'blocked'] as const) {
    const peerId = 'delegated-peer-' + status
    const replyTo = 'nearbot:control-' + resetBotId + ':peer:' + peerId + '#reply=' + peerId
    f.queue.push({
      type: 'bot.message', id: peerId, leaseId: 'peer-lease', botId: resetBotId, threadId: peerId,
      fromBotId: 'review-bot', fromBotName: 'Review Bot', body: 'Please run a check',
    })
    await vi.waitFor(() => expect(f.events).toContainEqual({
      type: 'command.ack', commandId: peerId, leaseId: 'peer-lease', ok: true,
    }))
    expect(calls.at(-1)?.message).toMatchObject({
      content: [expect.objectContaining({ text: expect.stringContaining('super110_reply to="' + replyTo + '"') })],
    })
    const { ticket_id: peerTicket } = await dispatches.get(resetSession)!({ goal: 'Run the peer check', title: 'Run check' })
    const requestId = peerTicket + ':1'
    const body = status === 'completed' ? 'Checks passed.' : 'Which version?'
    f.queue.push({ ...failedAttempt, botId: resetBotId, id: peerId + '-result', status, body, requestId, sessionId: f.sessions.get(requestId)!.id })
    await vi.waitFor(() => expect(resetBot.getTicket(peerTicket)?.latestReport).toMatchObject({ text: body }))
    const notes = 'The Worker reported passing checks but did not attach evidence.'
    expect(await replies.get(resetSession)!({
      text: body, ticket_id: peerTicket, to: replyTo,
      ...(status === 'completed' ? { verification_verdict: 'unverified', verification_notes: notes } : {}),
    })).toMatchObject({ ok: true })
    expect(f.events).toContainEqual({
      type: 'bot.message.send', replyToId: peerId,
      body: status === 'completed' ? body + '\n\nNot fully verified: ' + notes : body,
      requestId: 'peer-reply:' + peerId,
    })
    if (status === 'completed') {
      expect(resetBot.getTicket(peerTicket)?.status).toBe('ended')
    } else {
      await vi.waitFor(() => {
        const stored = [...domains.values()].flatMap((domain) => [...domain.table().entries()])
        expect(stored).toContainEqual([peerTicket, expect.objectContaining({
          status: 'open', threads: [expect.objectContaining({ awaitingFollowup: expect.objectContaining({ text: body }) })],
        })])
      })
    }
  }
  const runCount = calls.length
  f.queue.push({ ...command('promised-request', 'main-lease'), botId: resetBotId })
  await vi.waitFor(() => expect(calls).toHaveLength(runCount + 1))
  const { ticket_id: promisedTicket } = await dispatches.get(resetSession)!({ goal: 'Check the report', title: 'Check report' })
  const { ticket_id: siblingTicket } = await dispatches.get(resetSession)!({ goal: 'Check the dependencies', title: 'Check dependencies' })
  const promisedRequest = promisedTicket + ':1'
  const promisedWorker = f.sessions.get(promisedRequest)!.id
  f.queue.push({ ...failedAttempt, botId: resetBotId, id: 'promised-result', status: 'completed',
    body: 'The report is complete.', requestId: promisedRequest, sessionId: promisedWorker })
  await vi.waitFor(() => expect(resetBot.getTicket(promisedTicket)?.stage).toBe('person/review'))
  const wake = {
    type: 'bot.wake', id: 'promise-finished', leaseId: 'promise-lease', botId: resetBotId, sessionId: 'session-1',
    wake: { reason: 'promise.worker_finished', promiseId: 'promise-1', outcome: 'Check the report',
      dueAt: '2026-11-26T12:00:00Z', workerSessionId: promisedWorker, workerStatus: 'completed' },
  } as const
  f.queue.push({ ...wake, id: 'unrelated-wake', wake: { ...wake.wake, workerSessionId: 'different-worker' } }, wake)
  await vi.waitFor(() => expect(calls.at(-1)?.message).toMatchObject({
    content: [expect.objectContaining({ text: expect.stringContaining('Worker session: ' + promisedWorker) })],
  }))
  const conclusion = {
    text: 'The report is complete.', ticket_id: promisedTicket, verification_verdict: 'unverified',
    verification_notes: 'The Worker did not supply evidence.',
  } as const
  const wakeTarget = 'nearbot:control-' + resetBotId + ':session:session-1#reply='
  expect(await replies.get(resetSession)!({ ...conclusion, to: wakeTarget + 'unrelated-wake' }))
    .toMatchObject({ ok: false, reason: 'unknown-ticket' })
  expect(await replies.get(resetSession)!({ ...conclusion, to: wakeTarget + wake.id })).toMatchObject({ ok: true })
  expect(f.events).toContainEqual({
    type: 'session.reply', commandId: wake.id, leaseId: wake.leaseId, workerVerification: 'unverified',
    body: 'The report is complete.\n\nNot fully verified: The Worker did not supply evidence.',
  })
  expect(resetBot.getTicket(promisedTicket)?.status).toBe('ended')
  // The sibling Worker from the same request still answers the original message.
  f.queue.push({ ...failedAttempt, botId: resetBotId, id: 'sibling-result', status: 'completed',
    body: 'The dependencies are current.', requestId: siblingTicket + ':1', sessionId: f.sessions.get(siblingTicket + ':1')!.id })
  await vi.waitFor(() => expect(resetBot.getTicket(siblingTicket)?.stage).toBe('person/review'))
  expect(await replies.get(resetSession)!({
    ...conclusion, text: 'The dependencies are current.', ticket_id: siblingTicket, to: wakeTarget + 'promised-request',
  })).toMatchObject({ ok: true })
  expect(resetBot.getTicket(siblingTicket)?.status).toBe('ended')
  const exec = { agent: { id: resetSession } }
  const revised = '2026-11-27T12:00:00Z'
  expect(await wakeTools.get('super110_nearbot_redate_promise')!({ id: 'promise-1', dueAt: revised }, exec))
    .toMatchObject({ ok: true })
  expect(await wakeTools.get('super110_nearbot_close_promise')!({ id: 'promise-1' }, exec))
    .toMatchObject({ ok: true })
  expect(f.events.slice(-2)).toEqual([
    { type: 'bot.wake.promise.update', botId: resetBotId, wake: { id: 'promise-1', dueAt: revised } },
    { type: 'bot.wake.promise.update', botId: resetBotId, wake: { id: 'promise-1', closed: true } },
  ])
  expect(await wakeTools.get('super110_nearbot_create_schedule')!({ kind: 'interval', expression: '1m', prompt: 'Check the report' }, exec))
    .toMatchObject({ ok: false })
  const nextTurn = calls.length
  f.queue.push({ ...command('after-promise', 'after-promise-lease'), botId: resetBotId })
  await vi.waitFor(() => expect(calls).toHaveLength(nextTurn + 1))
  expect(await replies.get(resetSession)!({ text: 'Another answer' })).not.toMatchObject({
    reason: 'ambiguous-target',
    candidates: expect.arrayContaining([{ reply_to: wakeTarget + 'promised-request' }]),
  })
  f.queue.push({ ...remove, id: 'delete-reset-bot', botId: resetBotId })
  await vi.waitFor(() => expect(f.events.at(-1)).toEqual({
    type: 'command.ack', commandId: 'delete-reset-bot', leaseId: remove.leaseId, ok: true,
  }))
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
  }), { timeout: 5_000 })
  expect(f.logs).toContain('Skipping saved NearBot Bot ' + second.botId + ': ID is configured outside NearBot control')
  expect(shadowed.core.bots.get(second.botId)?.sourceForResident('nearbot')).toBeUndefined()
  expect(names.get(secondSession)).toBe('Static configuration')
  expect(shadowed.core.bots.get(create.botId)?.sourceForResident('nearbot')).toBeDefined()
  expect(JSON.parse(readFileSync(manifest, 'utf8')).bots).toContainEqual({
    id: second.botId, name: second.name, persona: second.persona,
  })
}, 20_000)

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

it('includes the verification in the reply text on older Control releases', async () => {
  const f = await wire()
  f.legacyReplies()
  f.queue.push(command('one', 'lease-1'))
  await f.source.start()
  await vi.waitFor(() => expect(f.inbound).toHaveLength(1))
  const body = 'Done.\n\nNot fully verified: the Worker supplied no evidence.'
  await f.source.deliver(f.inbound[0]!.thread, { text: body, workerVerification: 'unverified' })
  const event = { type: 'session.reply', commandId: 'one', leaseId: 'lease-1', body }
  expect(f.events).toEqual([{ ...event, workerVerification: 'unverified' }, event])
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
