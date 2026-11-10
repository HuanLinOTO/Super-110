import { describe, expect, it } from 'vitest'
import type { InboundEvent, SourceHost, ThreadRef } from '@super110/core'
import { splitText, WecomSource, type WecomSourceOptions } from '../src/source.ts'
import { MockWecom } from '../src/testing/mock-wecom.ts'

const GROUP: ThreadRef = { source: 'wecom', instance: 'default', channel: 'group', channelId: 'chat-group-1' }
const PRIVATE: ThreadRef = { source: 'wecom', instance: 'default', channel: 'private', channelId: 'chat-dm' }
const ELSEWHERE: ThreadRef = { source: 'telegram', instance: 'default', channel: 'group', channelId: '-1001234567890' }

/** Poll until the condition holds, so a test never depends on a fixed sleep. */
async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function sourceFor(mock: MockWecom, overrides: Partial<WecomSourceOptions> = {}) {
  const events: InboundEvent[] = []
  const logs: string[] = []
  const host: SourceHost = {
    ingest: async (event) => {
      events.push(event)
    },
    log: (level, message) => {
      logs.push(level + ': ' + message)
    },
  }
  const source = new WecomSource(
    {
      instance: 'default',
      botId: mock.selfBotId,
      botSecret: 'bot-secret',
      botName: '十一灵',
      wsEndpoint: 'wss://openws.example/connect',
      reconnectDelayMs: 20,
      pingIntervalMs: 60_000,
      ackTimeoutMs: 200,
      minSendIntervalMs: 0,
      socketFactory: mock.socketFactory,
      ...overrides,
    },
    host,
  )
  return { source, events, logs }
}

/** Start a source and wait for the subscribe round trip to land. */
async function started(mock: MockWecom, overrides: Partial<WecomSourceOptions> = {}) {
  const built = sourceFor(mock, overrides)
  await built.source.start()
  await until(() => built.source.status().link === 'up')
  return built
}

describe('delivering', () => {
  it('sends the reply as markdown on the send frame the platform accepts', async () => {
    const mock = new MockWecom()
    const { source } = await started(mock)
    const receipt = await source.deliver(GROUP, { text: '做好了' })
    const frame = mock.framesOf('aibot_send_msg')[0]
    expect(frame?.body).toEqual({
      chatid: GROUP.channelId,
      chat_type: 2,
      msgtype: 'markdown',
      markdown: { content: '做好了' },
    })
    expect(receipt.thread).toEqual(GROUP)
    await source.stop()
  })

  it('declares a direct chat as a single receiver, which the platform spells 1', async () => {
    const mock = new MockWecom()
    const { source } = await started(mock)
    await source.deliver(PRIVATE, { text: '在' })
    expect(mock.framesOf('aibot_send_msg')[0]?.body).toMatchObject({ chatid: 'chat-dm', chat_type: 1 })
    await source.stop()
  })

  it('refuses a thread another source owns, rather than landing it somewhere surprising', async () => {
    const mock = new MockWecom()
    const { source } = await started(mock)
    await expect(source.deliver(ELSEWHERE, { text: 'hi' })).rejects.toThrow('refusing to deliver')
    expect(mock.framesOf('aibot_send_msg')).toHaveLength(0)
    await source.stop()
  })

  it('refuses an empty message: a silent send is a bug nobody can see', async () => {
    const mock = new MockWecom()
    const { source } = await started(mock)
    await expect(source.deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
    expect(mock.framesOf('aibot_send_msg')).toHaveLength(0)
    await source.stop()
  })

  it('refuses an attachment before sending the text half of the same message', async () => {
    const mock = new MockWecom()
    const { source } = await started(mock)
    await expect(
      source.deliver(GROUP, { text: '图在下面', attachments: [{ kind: 'image', path: '/tmp/a.png' }] }),
    ).rejects.toThrow('attachments need an upload')
    // Nothing went out: a message that arrives without the picture it talks about
    // reads as a mistake, so the refusal has to be whole.
    expect(mock.framesOf('aibot_send_msg')).toHaveLength(0)
    await source.stop()
  })

  it('splits a long answer rather than letting the platform refuse the whole frame', async () => {
    const mock = new MockWecom()
    const { source } = await started(mock)
    const body = ('第一段\n'.repeat(200) + '结论在最后').repeat(10)
    await source.deliver(GROUP, { text: body })
    const frames = mock.framesOf('aibot_send_msg')
    expect(frames.length).toBeGreaterThan(1)
    expect(frames.map((frame) => String((frame.body as { markdown: { content: string } }).markdown.content)).join(''))
      .toContain('结论在最后')
    await source.stop()
  })

  it('reports a refused send to its caller instead of swallowing it', async () => {
    const mock = new MockWecom({ sendError: { code: 93000, message: 'bot is not in this chat' } })
    const { source } = await started(mock)
    await expect(source.deliver(GROUP, { text: '在' })).rejects.toThrow('bot is not in this chat')
    await source.stop()
  })
})

describe('health', () => {
  it('reports who the bot is from configuration, because that is what the subscribe proved', async () => {
    const mock = new MockWecom()
    const { source } = await started(mock)
    expect(source.status().self).toEqual({ id: 'bot-1', name: '十一灵' })
    expect(source.status().link).toBe('up')
    expect(source.status().endpoint).toBe('wss://openws.example/connect')
    await source.stop()
    expect(source.status().link).toBe('down')
  })

  it('says so at construction when no display name is configured', () => {
    const mock = new MockWecom()
    const { logs } = sourceFor(mock, { botName: '' })
    expect(logs.join('\n')).toContain('botName is empty')
  })
})

describe('what the transport cannot do', () => {
  it('has no history reads, because the long connection only pushes', async () => {
    const mock = new MockWecom()
    const { source } = sourceFor(mock)
    expect(source.message).toBeUndefined()
    expect(source.history).toBeUndefined()
    expect(source.forward).toBeUndefined()
  })
})

describe('messages arriving', () => {
  it('carries a pushed message through to the core as one inbound event', async () => {
    const mock = new MockWecom()
    const { source, events } = await started(mock)
    mock.pushMessage({
      chatid: 'chat-group-1',
      chattype: 'group',
      msgid: 'msg-1',
      from: { userid: 'zhangsan' },
      text: { content: '@十一灵 这个页面白屏了' },
    })
    await until(() => events.length === 1)
    expect(events[0]?.thread).toEqual(GROUP)
    expect(events[0]?.text).toBe('这个页面白屏了')
    expect(events[0]?.addressed).toBe(true)
    expect(events[0]?.origin).toBe('person')
    await source.stop()
  })

  it('gives a redelivered message the same event id, so the core can refuse a second wake', async () => {
    const mock = new MockWecom()
    const { source, events } = await started(mock)
    mock.pushMessage({ chatid: 'chat-a', msgid: 'msg-same' })
    mock.pushMessage({ chatid: 'chat-a', msgid: 'msg-same' })
    await until(() => events.length === 2)
    expect(events[0]?.eventId).toBe('chat-a:msg-same')
    expect(events[1]?.eventId).toBe(events[0]?.eventId)
    await source.stop()
  })

  it('keeps group chatter out of the core when nobody addressed the bot', async () => {
    const mock = new MockWecom()
    const { source, events } = await started(mock)
    mock.pushMessage({ chattype: 'group', text: { content: '大家早' } })
    await until(() => events.length === 1)
    // Reported, not answered: which messages may wake the model is the core's
    // decision, and this field is how it is told.
    expect(events[0]?.addressed).toBe(false)
    await source.stop()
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
