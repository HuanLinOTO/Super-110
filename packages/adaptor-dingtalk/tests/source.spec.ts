import { describe, expect, it } from 'vitest'
import type { SourceHost, ThreadRef } from '@super110/core'
import { DingtalkSource, splitText } from '../src/source.ts'
import { MockDingtalk } from '../src/testing/mock-dingtalk.ts'

const GROUP: ThreadRef = { source: 'dingtalk', instance: 'default', channel: 'group', channelId: 'cid-group==' }
const PRIVATE: ThreadRef = { source: 'dingtalk', instance: 'default', channel: 'private', channelId: 'staff-1' }
const ELSEWHERE: ThreadRef = { source: 'telegram', instance: 'default', channel: 'group', channelId: '-100' }

/** Let the fake socket's open timer and any reconnect timer fire. */
const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Harness {
  readonly source: DingtalkSource
  readonly ingested: { thread: ThreadRef; text: string; addressed: boolean; origin: string }[]
  readonly logs: string[]
}

function sourceFor(mock: MockDingtalk, minSendIntervalMs = 0): Harness {
  const ingested: Harness['ingested'] = []
  const logs: string[] = []
  const host: SourceHost = {
    ingest: async (event) => {
      ingested.push({ thread: event.thread, text: event.text, addressed: event.addressed, origin: event.origin })
    },
    log: (_level, message) => {
      logs.push(message)
    },
  }
  const source = new DingtalkSource(
    {
      instance: 'default',
      clientId: 'client-id',
      clientSecret: 'client-secret-value',
      robotCode: 'ding-robot',
      apiBaseUrl: 'https://api.dingtalk.com',
      reconnectDelayMs: 5,
      requestTimeoutMs: 2000,
      minSendIntervalMs,
      fetch: mock.fetch,
      socketFactory: mock.socketFactory,
    },
    host,
  )
  return { source, ingested, logs }
}

describe('DingtalkSource deliver', () => {
  it('sends group text through the group API, keyed by the conversation thread', async () => {
    const mock = new MockDingtalk()
    const receipt = await sourceFor(mock).source.deliver(GROUP, { text: '做好了' })
    const call = mock.lastCall('/v1.0/robot/groupMessages/send')
    expect(call?.body['openConversationId']).toBe(GROUP.channelId)
    expect(call?.body['msgParam']).toBe(JSON.stringify({ content: '做好了' }))
    expect(receipt.thread).toEqual(GROUP)
  })

  it('sends one-to-one text through the batch API, addressed by the thread id', async () => {
    const mock = new MockDingtalk()
    await sourceFor(mock).source.deliver(PRIVATE, { text: '私聊回复' })
    const call = mock.lastCall('/v1.0/robot/oToMessages/batchSend')
    expect(call?.body['userIds']).toEqual([PRIVATE.channelId])
    expect(mock.allCalls('/v1.0/robot/groupMessages/send')).toHaveLength(0)
  })

  it('refuses a thread another source owns, rather than landing it somewhere surprising', async () => {
    const mock = new MockDingtalk()
    const failure = sourceFor(mock).source.deliver(ELSEWHERE, { text: 'hi' })
    await expect(failure).rejects.toThrow('refusing to deliver')
    expect(mock.calls).toHaveLength(0)
  })

  it('refuses an empty message: a silent send is a bug nobody can see', async () => {
    const mock = new MockDingtalk()
    await expect(sourceFor(mock).source.deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
  })

  it('splits a long answer rather than letting the platform truncate the conclusion', async () => {
    const mock = new MockDingtalk()
    const body = ('第一段\n'.repeat(200) + '结论在最后').repeat(10)
    await sourceFor(mock).source.deliver(GROUP, { text: body })
    const calls = mock.allCalls('/v1.0/robot/groupMessages/send')
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.map((call) => String(call.body['msgParam'])).join('')).toContain('结论在最后')
  })

  it('posts a picture that is already a URL', async () => {
    const mock = new MockDingtalk()
    await sourceFor(mock).source.deliver(GROUP, { attachments: [{ kind: 'image', path: 'https://example.com/a.png' }] })
    const call = mock.lastCall('/v1.0/robot/groupMessages/send')
    expect(call?.body['msgKey']).toBe('sampleImageMsg')
  })

  it('refuses a local picture instead of uploading half of it', async () => {
    const mock = new MockDingtalk()
    const failure = sourceFor(mock).source.deliver(GROUP, { attachments: [{ kind: 'image', path: '/tmp/a.png' }] })
    await expect(failure).rejects.toThrow('media upload')
  })

  it('refuses a document, which the robot API addresses by media id', async () => {
    const mock = new MockDingtalk()
    const failure = sourceFor(mock).source.deliver(GROUP, { attachments: [{ kind: 'file', path: 'https://example.com/a.pdf' }] })
    await expect(failure).rejects.toThrow('only pictures')
  })
})

describe('DingtalkSource receiving', () => {
  it('reports a callback upward as a trigger on its own thread', async () => {
    const mock = new MockDingtalk()
    const harness = sourceFor(mock)
    await harness.source.start()
    await tick()
    mock.pushBotMessage({ msgId: 'msg-1', text: { content: ' 帮我看看 ' } })
    await tick(5)
    expect(harness.ingested).toHaveLength(1)
    expect(harness.ingested[0]?.thread.channel).toBe('group')
    expect(harness.ingested[0]?.thread.channelId).toBe('cid-test==')
    expect(harness.ingested[0]?.text).toBe('帮我看看')
    expect(harness.ingested[0]?.addressed).toBe(true)
    await harness.source.stop()
  })

  it('reports a message from another bot as a bot, so the core can drop it', async () => {
    const mock = new MockDingtalk()
    const harness = sourceFor(mock)
    await harness.source.start()
    await tick()
    mock.pushBotMessage({ msgId: 'msg-2', senderId: '$:LWCP_v1$robot-1', senderStaffId: 'robot' })
    await tick(5)
    expect(harness.ingested[0]?.origin).toBe('bot')
    await harness.source.stop()
  })

  it('ignores a payload with no readable body, without dropping the connection', async () => {
    const mock = new MockDingtalk()
    const harness = sourceFor(mock)
    await harness.source.start()
    await tick()
    mock.pushRaw({
      type: 'CALLBACK',
      headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'frame-x' },
      data: 'not json',
    })
    await tick(5)
    expect(harness.ingested).toHaveLength(0)
    expect(harness.logs.some((line) => line.includes('no readable body'))).toBe(true)
    await harness.source.stop()
  })

  it('ignores a topic that is not a robot message', async () => {
    const mock = new MockDingtalk()
    const harness = sourceFor(mock)
    await harness.source.start()
    await tick()
    mock.pushRaw({
      type: 'EVENT',
      headers: { topic: '*', messageId: 'frame-y' },
      data: JSON.stringify({ eventType: 'user_add_org' }),
    })
    await tick(5)
    expect(harness.ingested).toHaveLength(0)
    await harness.source.stop()
  })
})

describe('DingtalkSource status', () => {
  it('reports who the robot is only after a callback said so', async () => {
    const mock = new MockDingtalk()
    const harness = sourceFor(mock)
    expect(harness.source.status().self).toBeUndefined()
    await harness.source.start()
    await tick()
    expect(harness.source.status().link).toBe('up')
    mock.pushBotMessage({ msgId: 'msg-3' })
    await tick(5)
    expect(harness.source.status().self?.id).toBe('$:LWCP_v1$robot-1')
    expect(harness.source.status().inboundPerMinute).toBe(1)
    await harness.source.stop()
    expect(harness.source.status().link).toBe('down')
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

  it('breaks on a paragraph boundary when one is near', () => {
    const paragraph = 'x'.repeat(2000) + '\n'
    const chunks = splitText(paragraph.repeat(5))
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4000)
  })
})
