import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeSourceContract } from '@super110/core'
import type { SourceHost, ThreadRef, Trigger } from '@super110/core'
import { SlackSource, splitText, type SlackSourceOptions } from '../src/source.ts'
import { MockSlack } from '../src/testing/mock-slack.ts'

const GROUP: ThreadRef = { source: 'slack', instance: 'default', channel: 'group', channelId: 'C0GROUP' }
const ELSEWHERE: ThreadRef = { source: 'telegram', instance: 'default', channel: 'group', channelId: '-100123' }

function optionsOf(mock: MockSlack, overrides: Partial<SlackSourceOptions> = {}): SlackSourceOptions {
  return {
    instance: 'default',
    botToken: 'xoxb-secret',
    appToken: 'xapp-secret',
    apiBaseUrl: 'https://slack.test/api',
    reconnectDelayMs: 10,
    requestTimeoutMs: 2000,
    minSendIntervalMs: 0,
    fetch: mock.fetch,
    socketFactory: mock.socketFactory,
    ...overrides,
  }
}

function sourceFor(mock: MockSlack, overrides: Partial<SlackSourceOptions> = {}) {
  const host: SourceHost = { ingest: async () => {}, log: () => {} }
  return new SlackSource(optionsOf(mock, overrides), host)
}

/** One inbound event as this source hands it to the core. */
function inboundOf(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'slack/default/Ev-1',
    receivedAt: 1_700_000_000_000,
    thread: GROUP,
    sender: { id: 'U0PERSON', name: '某甲' },
    text: '这个改成 B 了',
    attachments: [],
    addressed: false,
    origin: 'person',
    ...overrides,
  }
}

describe('SlackSource admits', () => {
  // The gap this closes: a thread reply carries the root's ts and nothing about
  // who wrote it, so before this the bot went silent on anyone answering it
  // inside a thread unless they also typed an @.
  it('counts a thread reply to a message this process posted as calling the bot', async () => {
    const mock = new MockSlack()
    const source = sourceFor(mock)
    const parent = (await source.deliver(GROUP, { text: '做好了' })).messageId
    expect(parent).toBeDefined()
    expect(source.admits(inboundOf({ ...(parent === undefined ? {} : { replyTo: parent }) }))).toBe(true)
  })

  it('stays quiet on a thread reply that answers somebody else', () => {
    const source = sourceFor(new MockSlack())
    expect(source.admits(inboundOf({ replyTo: '1700000000.000001' }))).toBe(false)
  })

  it('counts whatever the platform already called a summons', () => {
    const source = sourceFor(new MockSlack())
    expect(source.admits(inboundOf({ addressed: true }))).toBe(true)
  })
})

describe('SlackSource deliver', () => {
  it('sends text into the channel the thread names, with the bot token', async () => {
    const mock = new MockSlack()
    const receipt = await sourceFor(mock).deliver(GROUP, { text: '做好了' })
    const call = mock.lastCall('chat.postMessage')
    expect(call?.params).toMatchObject({ channel: GROUP.channelId, text: '做好了' })
    expect(call?.token).toBe('xoxb-secret')
    expect(receipt.thread).toEqual(GROUP)
    expect(receipt.messageId).toBeDefined()
  })

  it('refuses a thread another source owns, rather than landing it somewhere surprising', async () => {
    const mock = new MockSlack()
    await expect(sourceFor(mock).deliver(ELSEWHERE, { text: 'hi' })).rejects.toThrow('refusing to deliver')
    expect(mock.calls).toHaveLength(0)
  })

  it('refuses an empty message: a silent send is a bug nobody can see', async () => {
    const mock = new MockSlack()
    await expect(sourceFor(mock).deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
    expect(mock.calls).toHaveLength(0)
  })

  it('throws when the platform says it failed, instead of pretending it worked', async () => {
    const mock = new MockSlack({ postError: { error: 'channel_not_found' } })
    await expect(sourceFor(mock).deliver(GROUP, { text: 'hi' })).rejects.toThrow('channel_not_found')
  })

  it('splits a long answer rather than letting the platform truncate the conclusion', async () => {
    const mock = new MockSlack()
    const body = ('第一段\n'.repeat(300) + '结论在最后').repeat(4)
    await sourceFor(mock).deliver(GROUP, { text: body })
    const calls = mock.allCalls('chat.postMessage')
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.map((call) => String(call.params['text'])).join('')).toContain('结论在最后')
  })

  it('uploads a local file in three steps: ask for an address, POST the bytes, attach it', async () => {
    const mock = new MockSlack()
    const dir = await mkdtemp(join(tmpdir(), 'super110-slack-'))
    const path = join(dir, '报告.txt')
    await writeFile(path, 'contents')
    await sourceFor(mock).deliver(GROUP, { attachments: [{ kind: 'file', path, name: '报告.txt' }] })

    const ticket = mock.lastCall('files.getUploadURLExternal')
    expect(ticket?.params['filename']).toBe('报告.txt')
    expect(ticket?.params['length']).toBe('8')
    // The pre-signed address carries no Authorization: the address is its own permission.
    expect(mock.lastCall('files.upload')?.token).toBe('')
    expect(mock.uploads).toEqual([8])
    expect(mock.lastCall('files.completeUploadExternal')?.params).toMatchObject({
      files: [{ id: 'F0MOCK' }],
      channel_id: GROUP.channelId,
    })
  })

  it('posts a URL attachment as a message and lets Slack unfurl it', async () => {
    const mock = new MockSlack()
    await sourceFor(mock).deliver(GROUP, { attachments: [{ kind: 'image', path: 'https://example.com/a.png' }] })
    expect(mock.lastCall('chat.postMessage')?.params).toMatchObject({
      channel: GROUP.channelId,
      text: 'https://example.com/a.png',
    })
  })
})

describe('SlackSource message / history', () => {
  it('reads one message back by its ts', async () => {
    const mock = new MockSlack()
    const source = sourceFor(mock)
    const parent = mock.pushMessage({ channel: GROUP.channelId, channelType: 'channel', userId: 'U1', text: '页面白屏了' })
    mock.pushMessage({ channel: GROUP.channelId, channelType: 'channel', userId: 'U1', text: '后来的话' })

    const entry = await source.message(GROUP, parent.ts)
    expect(entry?.text).toBe('页面白屏了')
    expect(entry?.id).toBe(parent.ts)
    expect(entry?.sender).toEqual({ id: 'U1', name: 'U1' })
  })

  it('says it cannot read rather than throwing', async () => {
    const mock = new MockSlack()
    const source = sourceFor(mock)
    expect(await source.message(GROUP, '1700009999.000100')).toBeUndefined()
  })

  it('returns history oldest first, and filters out what is not a person speaking', async () => {
    const mock = new MockSlack()
    const source = sourceFor(mock)
    mock.pushMessage({ channel: GROUP.channelId, userId: 'U1', text: '第一句', ts: '1700000001.000100' })
    mock.pushMessage({ channel: GROUP.channelId, userId: 'U1', text: '第二句', ts: '1700000002.000100' })
    mock.pushMessage({ channel: GROUP.channelId, userId: 'U1', text: '', subtype: 'channel_join', ts: '1700000003.000100' })

    const entries = await source.history(GROUP, 10)
    expect(entries.map((entry) => entry.text)).toEqual(['第一句', '第二句'])
  })

  it('does not read a thread it does not own: reads do not cross the line either', async () => {
    const mock = new MockSlack()
    const source = sourceFor(mock)
    expect(await source.history(ELSEWHERE, 10)).toEqual([])
    expect(await source.message(ELSEWHERE, 'x')).toBeUndefined()
  })
})

describe('SlackSource status / lifecycle', () => {
  it('reports no identity before auth.test answers, then reports it without leaking the wss address', async () => {
    const mock = new MockSlack({ userId: 'U0BOT', userName: 'super110' })
    const source = sourceFor(mock)
    expect(source.status().self).toBeUndefined()
    await source.start()
    expect(source.status().self).toEqual({ id: 'U0BOT', name: '@super110' })
    expect(source.status().link).toBe('up')
    // That wss address is a one-shot credential; the panel only ever says socket-mode.
    expect(source.status().endpoint).toBe('socket-mode')
    expect(JSON.stringify(source.status())).not.toContain('ticket')
    await source.stop()
    expect(source.status().link).toBe('down')
  })

  it('keeps the two tokens apart: xapp- to trade for the address, xoxb- to send', async () => {
    const mock = new MockSlack()
    const source = sourceFor(mock)
    await source.start()
    await source.deliver(GROUP, { text: 'hi' })
    expect(mock.lastCall('apps.connections.open')?.token).toBe('xapp-secret')
    expect(mock.lastCall('chat.postMessage')?.token).toBe('xoxb-secret')
    await source.stop()
  })

  it('stop can be called repeatedly', async () => {
    const mock = new MockSlack()
    const source = sourceFor(mock)
    await source.stop()
    await source.start()
    await source.stop()
    await source.stop()
    expect(source.status().link).toBe('down')
  })
})

describe('source contract', () => {
  // The contract suite shipped with the core: a new platform written against it
  // cannot miss the few properties the core actually depends on.
  describeSourceContract(
    { describe, it },
    {
      label: 'adaptor-slack',
      factory: {
        kind: 'slack',
        create: (instance, raw, host) => new SlackSource({ ...(raw as SlackSourceOptions), instance }, host),
      },
      config: optionsOf(new MockSlack()),
      thread: GROUP,
      stepTimeoutMs: 2000,
    },
  )
})

describe('splitText', () => {
  it('leaves a short answer alone', () => {
    expect(splitText('就一句')).toEqual(['就一句'])
  })

  it('sends nothing for an empty string', () => {
    expect(splitText('')).toEqual([])
  })

  it('breaks on a paragraph boundary, and every chunk stays under the cap', () => {
    const paragraph = 'x'.repeat(2000) + '\n'
    const chunks = splitText(paragraph.repeat(5))
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4000)
  })

  it('never loses a character', () => {
    expect(splitText('字'.repeat(9000)).join('')).toHaveLength(9000)
  })
})
