import { describe, expect, it } from 'vitest'
import type { InboundEvent, SourceHost, ThreadRef } from '@super110/core'
import { FeishuSource, splitText } from '../src/source.ts'
import { FakeListener, MockFeishu } from '../src/testing/mock-feishu.ts'

const GROUP: ThreadRef = { source: 'feishu', instance: 'default', channel: 'group', channelId: 'oc_group_0001' }
const ELSEWHERE: ThreadRef = { source: 'telegram', instance: 'default', channel: 'group', channelId: '-1001234567890' }

function sourceFor(mock: MockFeishu, options: { minSendIntervalMs?: number; verificationToken?: string } = {}) {
  const listener = new FakeListener()
  const events: InboundEvent[] = []
  const logs: string[] = []
  const host: SourceHost = {
    ingest: async (event) => { events.push(event) },
    log: (level, message) => { logs.push(level + ': ' + message) },
  }
  const source = new FeishuSource(
    {
      instance: 'default',
      // Stated, not defaulted: this file exercises the callback end, and a
      // source that fell back to the other transport would be testing neither.
      mode: 'callback',
      appId: 'cli_test',
      appSecret: 'secret',
      apiBaseUrl: 'https://open.feishu.cn',
      listenHost: '127.0.0.1',
      listenPort: 0,
      callbackPath: '/feishu/events',
      requestTimeoutMs: 2000,
      minSendIntervalMs: options.minSendIntervalMs ?? 0,
      fetch: mock.fetch,
      listener,
      ...(options.verificationToken === undefined ? {} : { verificationToken: options.verificationToken }),
    },
    host,
  )
  return { source, listener, events, logs }
}

/** Let the listener's follow-up work run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('FeishuSource deliver', () => {
  it('sends text into the chat the thread names', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    const receipt = await source.deliver(GROUP, { text: '做好了' })
    const call = mock.lastCall('/open-apis/im/v1/messages')
    expect(call?.path).toContain('receive_id_type=chat_id')
    expect(call?.params).toEqual({ receive_id: GROUP.channelId, msg_type: 'text', content: JSON.stringify({ text: '做好了' }) })
    expect(receipt.thread).toEqual(GROUP)
    expect(receipt.messageId).toBeDefined()
  })

  it('refuses a thread another source owns, rather than landing it somewhere surprising', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    await expect(source.deliver(ELSEWHERE, { text: 'hi' })).rejects.toThrow('refusing to deliver')
    expect(mock.calls).toHaveLength(0)
  })

  it('refuses an empty message: a silent send is a bug nobody can see', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    await expect(source.deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
    expect(mock.calls).toHaveLength(0)
  })

  it('splits a long answer rather than letting the platform truncate the conclusion', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    const body = ('第一段\n'.repeat(200) + '结论在最后').repeat(10)
    const receipt = await source.deliver(GROUP, { text: body })
    const calls = mock.allCalls('/open-apis/im/v1/messages')
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.map((call) => String(call.params['content'])).join('')).toContain('结论在最后')
    expect(receipt.messageId).toBeDefined()
  })

  it('uploads a local picture first, because the platform will not fetch a path', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    const { writeFile, mkdtemp } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'super110-feishu-'))
    const path = join(dir, '图.png')
    await writeFile(path, 'png-bytes')
    await source.deliver(GROUP, { attachments: [{ kind: 'image', path }] })
    expect(mock.lastCall('/open-apis/im/v1/images')?.params['image']).toEqual({ filename: '图.png', size: 9 })
    const sent = mock.lastCall('/open-apis/im/v1/messages')
    expect(sent?.params['msg_type']).toBe('image')
    expect(sent?.params['content']).toBe(JSON.stringify({ image_key: 'img_v2_mock' }))
  })

  it('sends a document through the file upload, then by its key', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    const { writeFile, mkdtemp } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'super110-feishu-'))
    const path = join(dir, '报告.txt')
    await writeFile(path, 'contents')
    await source.deliver(GROUP, { attachments: [{ kind: 'file', path, name: '报告.txt' }] })
    expect(mock.lastCall('/open-apis/im/v1/files')?.params['file_name']).toBe('报告.txt')
    const sent = mock.lastCall('/open-apis/im/v1/messages')
    expect(sent?.params['msg_type']).toBe('file')
    expect(sent?.params['content']).toBe(JSON.stringify({ file_key: 'file_v3_mock' }))
  })

  it('downloads a URL attachment, because Feishu only accepts bytes it stores', async () => {
    const mock = new MockFeishu()
    const downloaded: string[] = []
    // One stub answers both: the download from example.com and every open-platform
    // call, so no request leaves the process.
    const source = new FeishuSource(
      {
        instance: 'default',
        mode: 'callback',
        appId: 'cli_test',
        appSecret: 'secret',
        apiBaseUrl: 'https://open.feishu.cn',
        listenHost: '127.0.0.1',
        listenPort: 0,
        callbackPath: '/feishu/events',
        requestTimeoutMs: 2000,
        minSendIntervalMs: 0,
        listener: new FakeListener(),
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          if (url.startsWith('https://example.com/')) {
            downloaded.push(url)
            return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })
          }
          return mock.fetch(input as never, init)
        }) as typeof globalThis.fetch,
      },
      { ingest: async () => {}, log: () => {} },
    )
    await source.deliver(GROUP, { attachments: [{ kind: 'image', path: 'https://example.com/a.png' }] })
    expect(downloaded).toEqual(['https://example.com/a.png'])
    expect(mock.lastCall('/open-apis/im/v1/images')?.params['image']).toEqual({ filename: 'a.png', size: 4 })
  })
})

describe('FeishuSource start and stop', () => {
  it('opens the endpoint only after the platform has named the bot', async () => {
    const mock = new MockFeishu()
    const { source, listener } = sourceFor(mock)
    expect(source.status().self).toBeUndefined()
    await source.start()
    expect(listener.listening).toBe(true)
    expect(source.status().self).toEqual({ id: mock.selfOpenId, name: mock.selfName })
    expect(source.status().link).toBe('up')
    await source.stop()
    expect(listener.listening).toBe(false)
    expect(source.status().link).toBe('down')
  })

  it('warns when no verification token is configured, because then anyone who finds the address is heard', async () => {
    const mock = new MockFeishu()
    const { source, logs } = sourceFor(mock)
    await source.start()
    expect(logs.join('\n')).toContain('verificationToken')
    await source.stop()
  })

  it('reports a port it could not take, and leaves nothing listening', async () => {
    const mock = new MockFeishu()
    const { source, listener } = sourceFor(mock)
    listener.failWith = new Error('listen EADDRINUSE: address already in use')
    await expect(source.start()).rejects.toThrow('EADDRINUSE')
    expect(listener.listening).toBe(false)
    // A half-open source would keep claiming to be coming up forever.
    expect(source.status().link).toBe('down')
    expect(source.status().detail).toContain('EADDRINUSE')
  })

  it('stays quiet about the token when one is configured', async () => {
    const mock = new MockFeishu()
    const { source, logs } = sourceFor(mock, { verificationToken: 'verification-token' })
    await source.start()
    expect(logs.join('\n')).not.toContain('no verificationToken')
    await source.stop()
  })

  it('still speaks when the platform will not name the bot', async () => {
    const { source, listener, logs } = sourceFor(new MockFeishu({ tokenError: { code: 10014, msg: 'app secret invalid' } }))
    await source.start()
    // A rejected credential must not stop the endpoint: the bot can still answer
    // a direct chat, and a warned operator can fix the secret without a restart loop.
    expect(listener.listening).toBe(true)
    expect(logs.join('\n')).toContain('bot info failed')
    expect(logs.join('\n')).not.toContain('app_secret')
    await source.stop()
  })
})

describe('FeishuSource ingest path', () => {
  it('carries a pushed message through to the core as one inbound event', async () => {
    const mock = new MockFeishu()
    const { source, listener, events } = sourceFor(mock)
    await source.start()
    const payload = mock.buildMessage({
      chatType: 'group',
      chatId: GROUP.channelId,
      text: '@_user_1 这个页面白屏了',
      mentions: [{ key: '@_user_1', id: { open_id: mock.selfOpenId }, name: '十一灵' }],
    })
    const reply = await listener.deliverJson(payload)
    expect(reply.status).toBe(200)
    await flush()
    expect(events).toHaveLength(1)
    expect(events[0]?.thread).toEqual(GROUP)
    expect(events[0]?.addressed).toBe(true)
    expect(events[0]?.origin).toBe('person')
    expect(events[0]?.text).toBe('@十一灵 这个页面白屏了')
    await source.stop()
  })

  it('gives a redelivered message the same eventId, so the core can refuse a second wake', async () => {
    const mock = new MockFeishu()
    const { source, listener, events } = sourceFor(mock)
    await source.start()
    const payload = mock.buildMessage({ messageId: 'om_same', text: '再说一次' })
    await listener.deliverJson(payload)
    await listener.deliverJson(payload)
    await flush()
    expect(events).toHaveLength(2)
    expect(events[0]?.eventId).toBe('om_same')
    expect(events[1]?.eventId).toBe(events[0]?.eventId)
    await source.stop()
  })

  it('drops another app before the core can answer it', async () => {
    const mock = new MockFeishu()
    const { source, listener, events } = sourceFor(mock)
    await source.start()
    await listener.deliverJson(mock.buildMessage({ senderType: 'app', text: 'beep' }))
    await flush()
    // The source reports what it saw; refusing a bot is the core's gate, and the
    // event carries that fact instead of hiding it.
    expect(events[0]?.origin).toBe('bot')
    await source.stop()
  })

  it('recognizes a reply to a message this source itself sent', async () => {
    const mock = new MockFeishu()
    const { source, listener, events } = sourceFor(mock)
    await source.start()
    const receipt = await source.deliver(GROUP, { text: '我去看看' })
    await listener.deliverJson(mock.buildMessage({ text: '那个呢', parentId: receipt.messageId ?? '' }))
    await flush()
    expect(events[0]?.addressed).toBe(true)
    await source.stop()
  })
})

describe('FeishuSource message and history', () => {
  it('reads a quoted message back from what it saw arrive, without a round trip', async () => {
    const mock = new MockFeishu()
    const { source, listener } = sourceFor(mock)
    await source.start()
    await listener.deliverJson(mock.buildMessage({ messageId: 'om_quoted', text: '页面白屏了' }))
    await flush()
    const before = mock.allCalls('/open-apis/im/v1/messages/').length
    const entry = await source.message(GROUP, 'om_quoted')
    expect(entry?.text).toBe('页面白屏了')
    expect(mock.allCalls('/open-apis/im/v1/messages/')).toHaveLength(before)
    await source.stop()
  })

  it('asks the platform for a message older than this process', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    mock.buildMessage({ messageId: 'om_old', text: '很早以前说的' })
    const entry = await source.message(GROUP, 'om_old')
    expect(entry?.text).toBe('很早以前说的')
    expect(mock.calls.some((call) => call.path.includes('/messages/om_old'))).toBe(true)
  })

  it('says nothing rather than inventing words for a message nobody can read', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    expect(await source.message(GROUP, 'om_nowhere')).toBeUndefined()
  })

  it('returns history oldest first, the way a transcript is read', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    mock.buildMessage({ chatId: GROUP.channelId, text: '一' })
    mock.buildMessage({ chatId: GROUP.channelId, text: '二' })
    const entries = await source.history(GROUP, 10)
    expect(entries.map((entry) => entry.text)).toEqual(['一', '二'])
  })

  it('refuses to read another source\'s thread', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    expect(await source.history(ELSEWHERE, 10)).toEqual([])
    expect(await source.message(ELSEWHERE, 'om_x')).toBeUndefined()
  })

  it('has no forward: an unopenable merged record is reported as one', async () => {
    const mock = new MockFeishu()
    const { source } = sourceFor(mock)
    expect(source.forward).toBeUndefined()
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
    for (const chunk of splitText(body)) expect(chunk.length).toBeLessThanOrEqual(4000)
  })
})
