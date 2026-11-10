import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SourceHost, ThreadRef } from '@super110/core'
import { QqbotSource } from '../src/source.ts'
import { MockQqbot } from '../src/testing/mock-qqbot.ts'
import { Intent } from '../src/wire.ts'

const GROUP_OPENID = 'GROUP_OPENID_1'
const USER_OPENID = 'USER_OPENID_7'
const GROUP: ThreadRef = { source: 'qqbot', instance: 'default', channel: 'group', channelId: GROUP_OPENID }
const PRIVATE: ThreadRef = { source: 'qqbot', instance: 'default', channel: 'private', channelId: USER_OPENID }
const ELSEWHERE: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sourceFor(mock: MockQqbot, overrides: { now?: () => number } = {}): QqbotSource {
  const host: SourceHost = { ingest: async () => {}, log: () => {} }
  return new QqbotSource(
    {
      instance: 'default',
      appId: mock.expectedAppId,
      clientSecret: mock.secret,
      apiBaseUrl: 'https://api.sgroup.qq.com',
      gatewayUrl: 'wss://api.sgroup.qq.com/websocket/',
      intents: Intent.GROUP_AND_C2C_EVENT,
      reconnectDelayMs: 10,
      requestTimeoutMs: 2000,
      minSendIntervalMs: 0,
      fetch: mock.fetch,
      socketFactory: mock.socketFactory,
      ...(overrides.now === undefined ? {} : { now: overrides.now }),
    },
    host,
  )
}

describe('delivering text', () => {
  it('answers the message that woke the bot, on the group endpoint', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    await sleep(5)
    const inbound = mock.injectGroupMessage({ memberOpenid: 'MEMBER_1', text: '在吗' })
    await sleep(5)
    const receipt = await source.deliver(GROUP, { text: '做好了' })
    const call = mock.lastCall('/v2/groups/' + GROUP_OPENID + '/messages')
    expect(call?.params).toEqual({ content: '做好了', msg_type: 0, msg_id: inbound.id, msg_seq: 1 })
    expect(receipt.thread).toEqual(GROUP)
    expect(receipt.messageId).toMatch(/^MSG_/)
    await source.stop()
  })

  it('answers a single chat on the user endpoint', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    await sleep(5)
    mock.injectC2CMessage({ openid: USER_OPENID, text: '在吗' })
    await sleep(5)
    await source.deliver(PRIVATE, { text: '在' })
    expect(mock.lastCall('/v2/users/' + USER_OPENID + '/messages')?.params).toMatchObject({ content: '在', msg_type: 0 })
    await source.stop()
  })

  it('sends without a passive context when nobody has spoken in that conversation yet', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    await source.deliver(GROUP, { text: '主动消息' })
    const params = mock.lastCall('/v2/groups/' + GROUP_OPENID + '/messages')?.params
    expect(params).toEqual({ content: '主动消息', msg_type: 0 })
    await source.stop()
  })

  it('stops answering passively once the five-minute window has passed', async () => {
    let clock = 1_000
    const mock = new MockQqbot()
    const source = sourceFor(mock, { now: () => clock })
    await source.start()
    await sleep(5)
    mock.injectGroupMessage({ memberOpenid: 'MEMBER_1', text: '在吗' })
    await sleep(5)
    // Six minutes later the platform no longer accepts a passive reply.
    clock += 6 * 60_000
    await source.deliver(GROUP, { text: '迟到的回答' })
    const params = mock.lastCall('/v2/groups/' + GROUP_OPENID + '/messages')?.params
    expect(params).toEqual({ content: '迟到的回答', msg_type: 0 })
    await source.stop()
  })

  it('falls back to an active message after the five allowed passive replies', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    await sleep(5)
    mock.injectGroupMessage({ memberOpenid: 'MEMBER_1', text: '在吗' })
    await sleep(5)
    for (let i = 0; i < 6; i++) await source.deliver(GROUP, { text: '第' + String(i) + '条' })
    const sends = mock.allCalls('/v2/groups/' + GROUP_OPENID + '/messages')
    expect(sends).toHaveLength(6)
    expect(sends.slice(0, 5).map((call) => call.params['msg_seq'])).toEqual([1, 2, 3, 4, 5])
    expect(sends[5]?.params['msg_id']).toBeUndefined()
    await source.stop()
  })

  it('refuses a thread another source owns, rather than landing it somewhere surprising', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await expect(source.deliver(ELSEWHERE, { text: 'hi' })).rejects.toThrow('refusing to deliver')
    expect(mock.calls).toHaveLength(0)
  })

  it('refuses an empty message: a silent send is a bug nobody can see', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await expect(source.deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
    expect(mock.calls).toHaveLength(0)
  })

  it('surfaces a rate-limit code instead of reporting a phantom success', async () => {
    const mock = new MockQqbot({ sendError: { status: 429, code: 22009, message: '发送消息频率限制' } })
    const source = sourceFor(mock)
    await source.start()
    await expect(source.deliver(GROUP, { text: '在' })).rejects.toThrow(/22009/)
    await source.stop()
  })
})

describe('delivering attachments', () => {
  it('uploads a local picture and then sends the media message that refers to it', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    const dir = await mkdtemp(join(tmpdir(), 'super110-qqbot-'))
    const path = join(dir, 'card.png')
    await writeFile(path, 'bytes')
    await source.deliver(GROUP, { attachments: [{ kind: 'image', path, name: 'card.png' }] })
    expect(mock.lastCall('/v2/groups/' + GROUP_OPENID + '/files')?.params).toMatchObject({ file_type: 1, file_name: 'card.png' })
    const sent = mock.lastCall('/v2/groups/' + GROUP_OPENID + '/messages')
    expect(sent?.params['msg_type']).toBe(7)
    expect(sent?.params['media']).toEqual({ file_info: expect.stringMatching(/^FILE_INFO_/) })
    await source.stop()
  })

  it('sends a document as a file upload, keeping the name a reader sees', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    const dir = await mkdtemp(join(tmpdir(), 'super110-qqbot-'))
    const path = join(dir, 'report.pdf')
    await writeFile(path, 'contents')
    await source.deliver(PRIVATE, { attachments: [{ kind: 'file', path, name: '报告.pdf' }] })
    expect(mock.lastCall('/v2/users/' + USER_OPENID + '/files')?.params).toMatchObject({ file_type: 4, file_name: '报告.pdf' })
    await source.stop()
  })

  it('lets the platform fetch an http attachment instead of posting the bytes', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    await source.deliver(GROUP, { attachments: [{ kind: 'image', path: 'https://example.com/a.png' }] })
    expect(mock.lastCall('/v2/groups/' + GROUP_OPENID + '/files')?.params).toMatchObject({
      file_type: 1,
      url: 'https://example.com/a.png',
    })
    await source.stop()
  })

  it('refuses a file too large to post inline rather than uploading half of it', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    const dir = await mkdtemp(join(tmpdir(), 'super110-qqbot-'))
    const path = join(dir, 'huge.bin')
    await writeFile(path, new Uint8Array(5 * 1024 * 1024 + 1))
    await expect(source.deliver(GROUP, { attachments: [{ kind: 'file', path }] })).rejects.toThrow(/at most/)
    expect(mock.allCalls('/files')).toHaveLength(0)
    await source.stop()
  })
})

describe('guild channels', () => {
  it('routes a reply to the channel endpoint once that id has been seen as a channel', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    await sleep(5)
    mock.injectChannelMessage({ channelId: 'CHANNEL_1', authorId: 'AUTHOR_1', text: '在吗' })
    await sleep(5)
    const channel: ThreadRef = { source: 'qqbot', instance: 'default', channel: 'group', channelId: 'CHANNEL_1' }
    await source.deliver(channel, { text: '在' })
    // A channel id in a group thread must not be sent to the group endpoint: the two
    // are different id spaces, and the platform would answer with a not-found.
    expect(mock.lastCall('/channels/CHANNEL_1/messages')?.params).toMatchObject({ content: '在' })
    expect(mock.allCalls('/v2/groups/')).toHaveLength(0)
    await source.stop()
  })
})

describe('status', () => {
  it('reports who the bot is only after READY said so', async () => {
    const mock = new MockQqbot({ botId: '4242', botName: 'super110' })
    const source = sourceFor(mock)
    expect(source.status().self).toBeUndefined()
    await source.start()
    await sleep(5)
    expect(source.status().self).toEqual({ id: '4242', name: 'super110' })
    await source.stop()
    expect(source.status().link).toBe('down')
  })

  it('counts what moved through the link', async () => {
    const mock = new MockQqbot()
    const source = sourceFor(mock)
    await source.start()
    await sleep(5)
    mock.injectC2CMessage({ openid: USER_OPENID, text: '在吗' })
    await sleep(5)
    await source.deliver(PRIVATE, { text: '在' })
    expect(source.status().inboundPerMinute).toBe(1)
    expect(source.status().outboundPerMinute).toBe(1)
    await source.stop()
  })
})
