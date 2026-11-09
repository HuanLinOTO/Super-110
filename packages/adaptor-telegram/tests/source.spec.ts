import { describe, expect, it } from 'vitest'
import { splitText, TelegramSource } from '../src/source.ts'
import { MockTelegram } from '../src/testing/mock-telegram.ts'
import type { SourceHost, ThreadRef } from '@super110/core'

const GROUP: ThreadRef = { source: 'telegram', instance: 'default', channel: 'group', channelId: '-1001234567890' }
const ELSEWHERE: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function sourceFor(mock: MockTelegram, options: { minSendIntervalMs?: number } = {}) {
  const host: SourceHost = { ingest: async () => {}, log: () => {} }
  return new TelegramSource(
    {
      instance: 'default',
      token: 'secret-token',
      apiBaseUrl: 'https://api.telegram.org',
      pollTimeoutSec: 1,
      reconnectDelayMs: 20,
      requestTimeoutMs: 2000,
      minSendIntervalMs: options.minSendIntervalMs ?? 0,
      fetch: mock.fetch,
    },
    host,
  )
}

describe('TelegramSource deliver', () => {
  it('sends text into the chat the thread names', async () => {
    const mock = new MockTelegram()
    const receipt = await sourceFor(mock).deliver(GROUP, { text: '做好了' })
    const call = mock.lastCall('sendMessage')
    expect(call?.params).toEqual({ chat_id: GROUP.channelId, text: '做好了' })
    expect(receipt.thread).toEqual(GROUP)
    expect(receipt.messageId).toBeDefined()
  })

  it('refuses a thread another source owns, rather than landing it somewhere surprising', async () => {
    const mock = new MockTelegram()
    await expect(sourceFor(mock).deliver(ELSEWHERE, { text: 'hi' })).rejects.toThrow('refusing to deliver')
    expect(mock.calls).toHaveLength(0)
  })

  it('refuses an empty message: a silent send is a bug nobody can see', async () => {
    const mock = new MockTelegram()
    await expect(sourceFor(mock).deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
  })

  it('splits a long answer rather than letting the platform truncate the conclusion', async () => {
    const mock = new MockTelegram()
    const body = ('第一段\n'.repeat(200) + '结论在最后').repeat(10)
    const receipt = await sourceFor(mock).deliver(GROUP, { text: body })
    const calls = mock.allCalls('sendMessage')
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.map((call) => String(call.params['text'])).join('')).toContain('结论在最后')
    // The receipt names the first message, because that is the one a reader sees.
    expect(receipt.messageId).toBeDefined()
  })

  it('uploads a local file as bytes, on the field the method expects', async () => {
    const mock = new MockTelegram()
    const { writeFile, mkdtemp } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'super110-tg-'))
    const path = join(dir, '报告.txt')
    await writeFile(path, 'contents')
    await sourceFor(mock).deliver(GROUP, { attachments: [{ kind: 'file', path, name: '报告.txt' }] })
    const call = mock.lastCall('sendDocument')
    expect(call?.params['chat_id']).toBe(GROUP.channelId)
    expect(call?.params['document']).toEqual({ filename: '报告.txt', size: 8 })
  })

  it('sends an image through sendPhoto', async () => {
    const mock = new MockTelegram()
    await sourceFor(mock).deliver(GROUP, { attachments: [{ kind: 'image', path: 'https://example.com/a.png' }] })
    expect(mock.lastCall('sendPhoto')?.params).toEqual({ chat_id: GROUP.channelId, photo: 'https://example.com/a.png' })
  })
})

describe('TelegramSource message', () => {
  it('reads back a quoted message it saw arrive', async () => {
    const mock = new MockTelegram()
    const source = sourceFor(mock)
    const events: unknown[] = []
    // A reply carries the quoted message with it; there is no other way to get it.
    const replying = new TelegramSource(
      {
        instance: 'default',
        token: 'secret-token',
        apiBaseUrl: 'https://api.telegram.org',
        pollTimeoutSec: 1,
        reconnectDelayMs: 20,
        requestTimeoutMs: 2000,
        minSendIntervalMs: 0,
        fetch: mock.fetch,
      },
      { ingest: async (event) => { events.push(event) }, log: () => {} },
    )
    await replying.start()
    mock.injectMessage({
      chatId: GROUP.channelId,
      chatType: 'supergroup',
      fromId: 42,
      text: '这个呢',
      replyTo: { messageId: 900, fromId: 7, text: '页面白屏了' },
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const quoted = await replying.message(GROUP, '900')
    expect(quoted?.text).toBe('页面白屏了')
    expect(quoted?.sender.id).toBe('7')
    await replying.stop()
    // A message nobody quoted is unreadable, and saying so beats inventing words.
    expect(await source.message(GROUP, '1')).toBeUndefined()
  })
})

describe('TelegramSource status', () => {
  it('reports who the bot is only after the platform said so', async () => {
    const mock = new MockTelegram({ id: 4242, username: 'super110_bot' })
    const source = sourceFor(mock)
    expect(source.status().self).toBeUndefined()
    await source.start()
    expect(source.status().self).toEqual({ id: '4242', name: '@super110_bot' })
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

  it('breaks on a paragraph boundary when one is near', () => {
    const paragraph = 'x'.repeat(2000) + '\n'
    const chunks = splitText(paragraph.repeat(5))
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4000)
  })

  it('never loses a character', () => {
    const body = '字'.repeat(9000)
    expect(splitText(body).join('')).toHaveLength(9000)
  })
})
