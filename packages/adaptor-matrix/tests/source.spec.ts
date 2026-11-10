import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SourceHost, ThreadRef } from '@super110/core'
import { MatrixSource, splitText } from '../src/source.ts'
import { MockMatrix, type MockMatrixOptions } from '../src/testing/mock-matrix.ts'

const ROOM = '!abc:mock.server'
const DM = '!dm:mock.server'
const GROUP: ThreadRef = { source: 'matrix', instance: 'default', channel: 'group', channelId: ROOM }
const ELSEWHERE: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function sourceFor(mock: MockMatrix, options: { minSendIntervalMs?: number } = {}): MatrixSource {
  const host: SourceHost = { ingest: async () => {}, log: () => {} }
  return new MatrixSource(
    {
      instance: 'default',
      homeserverUrl: 'http://mock.server',
      accessToken: mock.token,
      userId: '',
      password: '',
      pollTimeoutMs: 120,
      reconnectDelayMs: 20,
      requestTimeoutMs: 2000,
      minSendIntervalMs: options.minSendIntervalMs ?? 0,
      fetch: mock.fetch,
    },
    host,
  )
}

function options(overrides: MockMatrixOptions = {}): MockMatrix {
  return new MockMatrix({ roomNames: { [ROOM]: 'sharepoint' }, ...overrides })
}

describe('MatrixSource deliver', () => {
  it('sends text into the room the thread names', async () => {
    const mock = options()
    const receipt = await sourceFor(mock).deliver(GROUP, { text: '做好了' })
    const call = mock.lastCall('send')
    expect(call?.path).toContain('/rooms/' + encodeURIComponent(ROOM) + '/send/m.room.message/')
    expect(call?.body).toEqual({ msgtype: 'm.text', body: '做好了' })
    expect(receipt.thread).toEqual(GROUP)
    expect(receipt.messageId).toMatch(/^\$sent/)
  })

  it('refuses a thread another source owns, rather than landing it somewhere surprising', async () => {
    const mock = options()
    await expect(sourceFor(mock).deliver(ELSEWHERE, { text: 'hi' })).rejects.toThrow('refusing to deliver')
    expect(mock.calls).toHaveLength(0)
  })

  it('refuses an empty message: a silent send is a bug nobody can see', async () => {
    const mock = options()
    await expect(sourceFor(mock).deliver(GROUP, { text: '   ' })).rejects.toThrow('empty message')
    expect(mock.calls).toHaveLength(0)
  })

  it('splits a long answer rather than letting the homeserver refuse the event', async () => {
    const mock = options()
    const body = ('第一段\n'.repeat(200) + '结论在最后').repeat(10)
    await sourceFor(mock).deliver(GROUP, { text: body })
    const calls = mock.allCalls('send')
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.map((call) => String(call.body['body'])).join('')).toContain('结论在最后')
  })

  it('uploads a local picture and then sends the media event that refers to it', async () => {
    const mock = options()
    const dir = await mkdtemp(join(tmpdir(), 'super110-matrix-'))
    const path = join(dir, 'card.png')
    await writeFile(path, 'bytes')
    const receipt = await sourceFor(mock).deliver(GROUP, { attachments: [{ kind: 'image', path, name: 'card.png' }] })
    expect(mock.lastCall('upload')?.path).toContain('filename=card.png')
    const sent = mock.lastCall('send')
    expect(sent?.body['msgtype']).toBe('m.image')
    expect(sent?.body['filename']).toBe('card.png')
    expect(String(sent?.body['url'])).toMatch(/^mxc:\/\//)
    expect(receipt.messageId).toBeDefined()
  })

  it('sends a document as m.file with the name a reader sees', async () => {
    const mock = options()
    const dir = await mkdtemp(join(tmpdir(), 'super110-matrix-'))
    const path = join(dir, '报告.txt')
    await writeFile(path, 'contents')
    await sourceFor(mock).deliver(GROUP, { attachments: [{ kind: 'file', path, name: '报告.txt' }] })
    const sent = mock.lastCall('send')
    expect(sent?.body['msgtype']).toBe('m.file')
    expect(sent?.body['body']).toBe('报告.txt')
    expect(sent?.body).toMatchObject({ info: { size: 8 } })
  })

  it('fetches an http attachment itself, because a homeserver will not', async () => {
    const mock = options()
    await sourceFor(mock).deliver(GROUP, { attachments: [{ kind: 'image', path: 'https://files.example/a.png' }] })
    expect(mock.lastCall('download')?.path).toBe('/a.png')
    expect(mock.lastCall('upload')).toBeDefined()
    expect(mock.lastCall('send')?.body['msgtype']).toBe('m.image')
  })

  it('keeps the token out of every URL it builds and out of a failure message', async () => {
    const mock = options({ sendError: { status: 500, errcode: 'M_UNKNOWN', error: 'Internal server error' } })
    const source = sourceFor(mock)
    const error = await source.deliver(GROUP, { text: '在' }).catch((caught: unknown) => caught)
    expect(String((error as Error).message)).toContain('M_UNKNOWN')
    expect(String((error as Error).message)).not.toContain(mock.token)
    for (const call of mock.calls) expect(call.path).not.toContain(mock.token)
  })
})

describe('MatrixSource message and history', () => {
  it('reads a quoted event back by id', async () => {
    const mock = options()
    const source = sourceFor(mock)
    const quoted = mock.injectMessage({ roomId: ROOM, sender: '@alice:mock.server', body: '页面白屏了' })
    const entry = await source.message(GROUP, quoted.event_id ?? '')
    expect(entry?.text).toBe('页面白屏了')
    expect(entry?.sender.id).toBe('@alice:mock.server')
  })

  it('says so when the homeserver will not give an event up', async () => {
    const mock = options()
    expect(await sourceFor(mock).message(GROUP, '$missing')).toBeUndefined()
  })

  it('reads a conversation lead-up oldest first, without the non-messages', async () => {
    const mock = options()
    mock.injectMessage({ roomId: ROOM, sender: '@alice:mock.server', body: '一' })
    mock.injectMessage({ roomId: ROOM, sender: '@alice:mock.server', body: '二' })
    mock.injectMessage({ roomId: ROOM, sender: '@alice:mock.server', body: '三' })
    mock.injectState({ roomId: ROOM, type: 'm.room.topic', content: { topic: '无关' } })
    const entries = await sourceFor(mock).history(GROUP, 3)
    expect(entries.map((entry) => entry.text)).toEqual(['一', '二', '三'])
  })
})

describe('MatrixSource status', () => {
  it('reports who the bot is only after the homeserver said so', async () => {
    const mock = options({ userId: '@super110:mock.server', displayName: 'Super' })
    const source = sourceFor(mock)
    expect(source.status().self).toBeUndefined()
    await source.start()
    expect(source.status().self).toEqual({ id: '@super110:mock.server', name: 'Super', avatar: 'mxc://mock.server/avatar' })
    await source.stop()
    expect(source.status().link).toBe('down')
  })

  it('counts what moved through the link', async () => {
    const mock = options()
    const source = sourceFor(mock)
    await source.start()
    await source.deliver(GROUP, { text: '在' })
    expect(source.status().outboundPerMinute).toBe(1)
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
    const body = '字'.repeat(20_000)
    expect(splitText(body).join('')).toHaveLength(20_000)
    for (const chunk of splitText(body)) expect(chunk.length).toBeLessThanOrEqual(8000)
  })
})
