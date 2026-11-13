import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { InboundEvent, SourceHost, ThreadRef } from '@super110/core'
import { OneBotSource } from '../src/source.ts'

/**
 * Reverse WS against a real socket.
 *
 * Nothing here is faked on our side: the source binds a kernel port, the test
 * dials it with the runtime's own `WebSocket`, and the assertions are about the
 * world — an ingest that happened, a segment that arrived on the wire.
 */

const SELF = '2690838570'
const GROUP = 747348481
const OWNER = 3509949348
const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: String(GROUP) }

interface Harness {
  readonly source: OneBotSource
  readonly ingested: InboundEvent[]
  readonly port: number
}

const live: { source: OneBotSource; socket?: WebSocket }[] = []

afterEach(async () => {
  for (const entry of live.splice(0)) {
    try {
      entry.socket?.close()
    } catch {
      // Already gone.
    }
    await entry.source.stop()
  }
})

async function reverseSource(options: { token?: string } = {}): Promise<Harness> {
  const ingested: InboundEvent[] = []
  const host: SourceHost = {
    ingest: async (event) => {
      ingested.push(event)
    },
    log: () => {},
  }
  const source = new OneBotSource(
    {
      instance: 'default',
      endpoint: '',
      mode: 'reverse',
      reverse: { host: '127.0.0.1', port: 0, path: '/onebot' },
      token: options.token ?? '',
      selfId: SELF,
      reconnectDelayMs: 60_000,
      requestTimeoutMs: 2000,
      minSendIntervalMs: 0,
    },
    host,
  )
  await source.start()
  const port = source.port
  if (port === undefined) throw new Error('reverse source bound no port')
  live.push({ source })
  return { source, ingested, port }
}

/** Everything the implementation received, so a test can assert on the wire. */
interface Implementation {
  readonly socket: WebSocket
  readonly received: { action: string; params: Record<string, unknown> }[]
  send(event: Record<string, unknown>): void
}

/** Dial in like an OneBot implementation would, and answer the actions it gets. */
async function dial(port: number, options: { token?: string; path?: string } = {}): Promise<Implementation> {
  const url = `ws://127.0.0.1:${port}${options.path ?? '/onebot'}`
  const socket =
    options.token === undefined
      ? new WebSocket(url)
      : new WebSocket(url, { headers: { Authorization: `Bearer ${options.token}` } })
  const received: { action: string; params: Record<string, unknown> }[] = []
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error('reverse: handshake was refused')), { once: true })
  })
  socket.addEventListener('message', (event) => {
    const command = JSON.parse(String((event as { data?: unknown }).data)) as {
      action?: string
      params?: Record<string, unknown>
      echo?: number
    }
    const action = command.action ?? ''
    const params = command.params ?? {}
    received.push({ action, params })
    const data =
      action === 'get_group_info'
        ? { group_id: params['group_id'], group_name: 'sharepoint' }
        : { message_id: 7000 + received.length }
    setTimeout(() => {
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: command.echo }))
    }, 0)
  })
  const implementation: Implementation = {
    socket,
    received,
    send: (event) => {
      socket.send(JSON.stringify(event))
    },
  }
  const tracked = live.find((entry) => entry.source.port === port)
  if (tracked !== undefined) tracked.socket = socket
  return implementation
}

/** Wait for the world to change, instead of sleeping a guessed number of ms. */
async function waitFor(check: () => boolean, what = 'the source to react', timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`reverse: timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Try a handshake and report what the server did with it. */
async function handshake(port: number, options: { token?: string; path?: string } = {}): Promise<'open' | 'refused' | 'timeout'> {
  const url = `ws://127.0.0.1:${port}${options.path ?? '/onebot'}`
  const socket =
    options.token === undefined
      ? new WebSocket(url)
      : new WebSocket(url, { headers: { Authorization: `Bearer ${options.token}` } })
  const outcome = await new Promise<'open' | 'refused' | 'timeout'>((resolve) => {
    socket.addEventListener('open', () => resolve('open'), { once: true })
    socket.addEventListener('error', () => resolve('refused'), { once: true })
    setTimeout(() => resolve('timeout'), 2000)
  })
  try {
    socket.close()
  } catch {
    // Already closed by the server.
  }
  return outcome
}

function memberMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: Number(SELF),
    message_id: 9001,
    group_id: GROUP,
    user_id: 10001,
    raw_message: `[CQ:at,qq=${SELF}] 白屏了`,
    sender: { user_id: 10001, nickname: '某甲' },
    ...overrides,
  }
}

describe('reverse WebSocket', () => {
  it('ingests what an authenticated implementation sends', async () => {
    const h = await reverseSource({ token: 'secret' })
    const implementation = await dial(h.port, { token: 'secret' })
    implementation.send(memberMessage())
    await waitFor(() => h.ingested.length === 1, 'the event to be ingested')
    expect(h.ingested[0]?.addressed).toBe(true)
    expect(h.ingested[0]?.thread.channelId).toBe(String(GROUP))
    // The group name came back over the same reverse socket, so actions work too.
    expect(h.ingested[0]?.thread.channelName).toBe('sharepoint')
  })

  it('sends an outbound reply on the socket the implementation dialed', async () => {
    const h = await reverseSource({ token: 'secret' })
    const implementation = await dial(h.port, { token: 'secret' })
    const dir = await mkdtemp(join(tmpdir(), 'super110-reverse-'))
    const report = join(dir, 'report.pdf')
    await writeFile(report, '%PDF-1.4')
    await h.source.deliver(group, { text: '在', attachments: [{ kind: 'file', path: report }] })
    const sent = implementation.received.find((entry) => entry.action === 'send_group_msg')
    expect(sent?.params['group_id']).toBe(GROUP)
    expect(sent?.params['message']).toEqual([
      { type: 'text', data: { text: '在' } },
      { type: 'file', data: { file: 'base64://' + Buffer.from('%PDF-1.4').toString('base64') } },
    ])
  })

  it('refuses a handshake that carries no token', async () => {
    const h = await reverseSource({ token: 'secret' })
    expect(await handshake(h.port)).toBe('refused')
    // The refused peer never became a connection: nothing can be sent to it.
    await expect(h.source.deliver(group, { text: '在' })).rejects.toThrow(/not connected/)
    // The listener survived the refusal: a good token still gets in.
    const implementation = await dial(h.port, { token: 'secret' })
    implementation.send(memberMessage({ message_id: 9002 }))
    await waitFor(() => h.ingested.length === 1, 'the event to be ingested')
  })

  it('refuses a handshake with the wrong token', async () => {
    const h = await reverseSource({ token: 'secret' })
    expect(await handshake(h.port, { token: 'guess' })).toBe('refused')
    expect(h.ingested).toHaveLength(0)
  })

  it('refuses a handshake on the wrong path', async () => {
    const h = await reverseSource({ token: 'secret' })
    expect(await handshake(h.port, { token: 'secret', path: '/elsewhere' })).toBe('refused')
  })

  it('refuses to send while no implementation is connected', async () => {
    const h = await reverseSource({ token: 'secret' })
    await expect(h.source.deliver(group, { text: '在' })).rejects.toThrow(/not connected/)
  })

  it('answers a private message from the owner without an at', async () => {
    const h = await reverseSource()
    const implementation = await dial(h.port)
    implementation.send({
      post_type: 'message',
      message_type: 'private',
      self_id: Number(SELF),
      message_id: 9100,
      user_id: OWNER,
      raw_message: '在吗',
      sender: { user_id: OWNER, nickname: '老板' },
    })
    await waitFor(() => h.ingested.length === 1, 'the private message to be ingested')
    expect(h.ingested[0]?.thread.channel).toBe('private')
  })
})
