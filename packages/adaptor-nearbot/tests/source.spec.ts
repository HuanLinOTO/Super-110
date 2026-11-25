import { createServer, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import type { InboundEvent, ThreadRef } from '@super110/core'
import { NearBotSource, nearBotFactory } from '../src/source.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function command(id: string, leaseId: string) {
  return { id, leaseId, type: 'session.message', botId: 'remote-bot', sessionId: 'session-1', body: id }
}

async function wire() {
  const token = 'a'.repeat(64)
  const queue: (ReturnType<typeof command> | number)[] = []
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
  return { source: connect(), connect, queue, requests, inbound, events, auth, token, logs, acknowledged,
    replyWith: (status: number) => { replyStatus = status }, held: () => hold }
}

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
