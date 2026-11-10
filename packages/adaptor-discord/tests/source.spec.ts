import { describe, expect, it } from 'vitest'
import { describeSourceContract } from '@super110/core'
import type { InboundEvent, SourceFactory, SourceHost, ThreadRef } from '@super110/core'
import { DiscordSource, splitText } from '../src/source.ts'
import { MockDiscord } from '../src/testing/mock-discord.ts'

const CHANNEL = '900000000000000111'
const GROUP: ThreadRef = {
  source: 'discord',
  instance: 'default',
  channel: 'group',
  channelId: CHANNEL,
  channelName: 'sharepoint / #general',
}
const ELSEWHERE: ThreadRef = { source: 'telegram', instance: 'default', channel: 'private', channelId: '42' }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sourceFor(
  mock: MockDiscord,
  options: { minSendIntervalMs?: number; host?: SourceHost } = {},
): DiscordSource {
  const host: SourceHost = options.host ?? { ingest: async () => {}, log: () => {} }
  return new DiscordSource(
    {
      instance: 'default',
      token: 'secret-token',
      apiBaseUrl: 'https://discord.com/api/v10',
      gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
      intents: 37_377,
      reconnectDelayMs: 10,
      requestTimeoutMs: 2000,
      minSendIntervalMs: options.minSendIntervalMs ?? 0,
      fetch: mock.fetch,
      socketFactory: mock.socketFactory,
    },
    host,
  )
}

describe('DiscordSource deliver', () => {
  it('sends text into the channel the thread names', async () => {
    const mock = new MockDiscord()
    const source = sourceFor(mock)
    await source.start()
    const receipt = await source.deliver(GROUP, { text: '做好了' })
    const call = mock.lastCall('POST', '/messages')
    expect(call?.path).toBe('/api/v10/channels/' + CHANNEL + '/messages')
    expect(call?.params).toEqual({ content: '做好了' })
    expect(call?.authorization).toBe('Bot secret-token')
    expect(receipt.thread).toEqual(GROUP)
    expect(receipt.messageId).toBeDefined()
    await source.stop()
  })

  it('refuses a thread another source owns and sends no request at all', async () => {
    const mock = new MockDiscord()
    const source = sourceFor(mock)
    await source.start()
    await expect(source.deliver(ELSEWHERE, { text: 'hi' })).rejects.toThrow('refusing to deliver')
    expect(mock.allCalls('POST')).toHaveLength(0)
    await source.stop()
  })

  it('refuses an empty message, because a silent send is a bug nobody can see', async () => {
    const mock = new MockDiscord()
    const source = sourceFor(mock)
    await source.start()
    await expect(source.deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
    expect(mock.allCalls('POST')).toHaveLength(0)
    await source.stop()
  })

  it('refuses delivery before start() has completed', async () => {
    const mock = new MockDiscord()
    await expect(sourceFor(mock).deliver(GROUP, { text: 'hi' })).rejects.toThrow('not running')
  })

  it('uploads a local attachment as multipart, in the same request as the prose', async () => {
    const mock = new MockDiscord()
    const source = sourceFor(mock)
    await source.start()
    const { writeFile, mkdtemp } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'super110-discord-src-'))
    const path = join(dir, '报告.txt')
    await writeFile(path, 'contents')
    await source.deliver(GROUP, { text: '给你', attachments: [{ kind: 'file', path, name: '报告.txt' }] })
    // One text message, one attachment message: a reader sees the words, then the file they refer to.
    const posts = mock.allCalls('POST', '/messages')
    expect(posts).toHaveLength(2)
    expect(posts[0]?.params).toEqual({ content: '给你' })
    expect(posts[1]?.params['payload_json']).toBe('{}')
    expect(posts[1]?.params['files[0]']).toEqual({ filename: '报告.txt', size: 8 })
    await source.stop()
  })

  it('splits a long answer rather than letting the platform truncate the conclusion', async () => {
    const mock = new MockDiscord()
    const source = sourceFor(mock)
    await source.start()
    const body = ('第一段。'.repeat(200) + '\n').repeat(10) + '结论在最后'
    await source.deliver(GROUP, { text: body })
    const calls = mock.allCalls('POST', '/messages')
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.map((call) => String(call.params['content'])).join('')).toContain('结论在最后')
    await source.stop()
  })

  it('keeps the credential out of an error message', async () => {
    const mock = new MockDiscord({ sendError: { status: 403, code: 50_001, message: 'Missing Access' } })
    const source = sourceFor(mock)
    await source.start()
    const error = await source.deliver(GROUP, { text: 'hi' }).catch((caught: unknown) => caught)
    expect(String((error as Error).message)).toContain('Missing Access')
    expect(String((error as Error).message)).not.toContain('secret-token')
    await source.stop()
  })
})

describe('DiscordSource reads', () => {
  it('reads a quoted message back by id, because Discord has the endpoint', async () => {
    const mock = new MockDiscord()
    const source = sourceFor(mock)
    await source.start()
    const quoted = mock.injectMessage({ authorId: '42', authorName: '某甲', text: '页面白屏了' })
    const entry = await source.message(GROUP, quoted.id)
    expect(entry?.text).toBe('页面白屏了')
    expect(entry?.sender.id).toBe('42')
    await source.stop()
  })

  it('answers with undefined for a message it cannot read instead of inventing words', async () => {
    const mock = new MockDiscord()
    const source = sourceFor(mock)
    await source.start()
    expect(await source.message(GROUP, 'nope')).toBeUndefined()
    await source.stop()
  })

  it('hands history over oldest first', async () => {
    const mock = new MockDiscord()
    const older = mock.injectMessage({ authorId: '42', text: '第一句', messageId: '1' })
    const newer = mock.injectMessage({ authorId: '42', text: '第二句', messageId: '2' })
    mock.historyByChannel.set(CHANNEL, [newer, older])
    const source = sourceFor(mock)
    await source.start()
    const entries = await source.history(GROUP, 10)
    expect(entries.map((entry) => entry.text)).toEqual(['第一句', '第二句'])
    await source.stop()
  })
})

describe('DiscordSource inbound and health', () => {
  it('passes a gateway message to host.ingest with the place name learned from GUILD_CREATE', async () => {
    const events: InboundEvent[] = []
    const mock = new MockDiscord()
    const source = sourceFor(mock, {
      host: { ingest: async (event) => void events.push(event), log: () => {} },
    })
    await source.start()
    // Channel and guild names only ever appear in GUILD_CREATE / CHANNEL_CREATE.
    mock.injectGuild({ id: 'guild-1', name: 'sharepoint', channels: [{ id: CHANNEL, type: 0, name: 'general' }] })
    const sent = mock.injectMessage({
      guildId: 'guild-1',
      authorId: '350994934800000001',
      authorName: '某甲',
      text: '<@' + mock.selfId + '> 这个页面白屏了',
      mentions: [{ id: mock.selfId, name: mock.selfName }],
    })
    await sleep(10)
    expect(events).toHaveLength(1)
    expect(events[0]?.eventId).toBe(sent.id)
    expect(events[0]?.thread).toEqual({
      source: 'discord',
      instance: 'default',
      channel: 'group',
      channelId: CHANNEL,
      channelName: 'sharepoint / #general',
    })
    expect(events[0]?.addressed).toBe(true)
    expect(events[0]?.origin).toBe('person')
    await source.stop()
  })

  it('counts a message without guild_id as private, without having learned that channel first', async () => {
    const events: InboundEvent[] = []
    const mock = new MockDiscord()
    const source = sourceFor(mock, {
      host: { ingest: async (event) => void events.push(event), log: () => {} },
    })
    await source.start()
    mock.injectMessage({ channelId: 'dm-9', authorId: '42', authorName: '某甲', text: '在吗' })
    await sleep(10)
    expect(events[0]?.thread.channel).toBe('private')
    expect(events[0]?.addressed).toBe(true)
    await source.stop()
  })

  it('reports who the bot is only after READY, and down once stopped', async () => {
    const mock = new MockDiscord({ id: '4242', name: 'super110_bot' })
    const source = sourceFor(mock)
    expect(source.status().self).toBeUndefined()
    await source.start()
    expect(source.status().self).toEqual({ id: '4242', name: 'super110_bot' })
    expect(source.status().link).toBe('up')
    await source.stop()
    expect(source.status().link).toBe('down')
  })
})

describe('splitText', () => {
  it('leaves a short answer alone', () => {
    expect(splitText('就一句')).toEqual(['就一句'])
  })

  it('sends nothing for an empty string', () => {
    expect(splitText('')).toEqual([])
  })

  it('never loses a character', () => {
    const body = '字'.repeat(9000)
    expect(splitText(body).join('')).toHaveLength(9000)
  })

  it('breaks on a paragraph boundary when one is near and keeps cutting the rest at the limit', () => {
    const chunks = splitText('x'.repeat(1000) + '\n' + 'y'.repeat(3000))
    expect(chunks[0]).toBe('x'.repeat(1000))
    expect(chunks[1]).toBe('y'.repeat(1900))
    expect(chunks[2]).toBe('y'.repeat(1100))
  })
})

// The core's own source contract suite: kind, instance, idempotent stop, and a pre-start delivery that must not hang.
const contractMock = new MockDiscord()
const factory: SourceFactory = {
  kind: 'discord',
  create: (instance, _config, host) =>
    new DiscordSource(
      {
        instance,
        token: 'secret-token',
        apiBaseUrl: 'https://discord.com/api/v10',
        gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
        intents: 37_377,
        reconnectDelayMs: 10,
        requestTimeoutMs: 2000,
        minSendIntervalMs: 0,
        fetch: contractMock.fetch,
        socketFactory: contractMock.socketFactory,
      },
      host,
    ),
}
describeSourceContract({ describe, it }, {
  label: 'adaptor-discord',
  factory,
  config: {},
  thread: GROUP,
  stepTimeoutMs: 2000,
})
