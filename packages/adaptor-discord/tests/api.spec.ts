import { describe, expect, it } from 'vitest'
import { DiscordApi, DiscordError } from '../src/api.ts'
import { MockDiscord } from '../src/testing/mock-discord.ts'

const CHANNEL = '900000000000000111'

function apiWith(mock: MockDiscord): DiscordApi {
  return new DiscordApi({
    token: 'secret-token',
    baseUrl: 'https://discord.com/api/v10',
    requestTimeoutMs: 2000,
    fetch: mock.fetch,
  })
}

describe('DiscordApi', () => {
  it('posts to the channel messages endpoint with the bot token in the Authorization header', async () => {
    const mock = new MockDiscord()
    await apiWith(mock).sendMessage(CHANNEL, { content: '做好了' })
    const call = mock.lastCall('POST', '/messages')
    expect(call?.path).toBe('/api/v10/channels/' + CHANNEL + '/messages')
    expect(call?.authorization).toBe('Bot secret-token')
    expect(call?.params).toEqual({ content: '做好了' })
  })

  it('hands back the message object Discord answered with, id and all', async () => {
    const mock = new MockDiscord()
    const sent = await apiWith(mock).sendMessage<{ id: string }>(CHANNEL, { content: 'hi' })
    expect(sent.id).toBe('sent-1')
  })

  it('raises Discord own code and sentence rather than the HTTP status', async () => {
    const mock = new MockDiscord({ sendError: { status: 403, code: 50001, message: 'Missing Access' } })
    const error = await apiWith(mock).sendMessage(CHANNEL, { content: 'hi' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DiscordError)
    expect((error as DiscordError).code).toBe(50001)
    expect((error as DiscordError).description).toBe('Missing Access')
  })

  it('reports how long a rate limit wants us to wait, from Discord fractional seconds', async () => {
    const mock = new MockDiscord({
      sendError: { status: 429, code: 0, message: 'You are being rate limited.', retryAfter: 0.25 },
    })
    const error = await apiWith(mock).sendMessage(CHANNEL, { content: 'hi' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DiscordError)
    expect((error as DiscordError).retryAfterMs).toBe(250)
  })

  it('scrubs the token out of a transport failure, because that text reaches a log', async () => {
    const api = new DiscordApi({
      token: 'secret-token',
      baseUrl: 'https://discord.com/api/v10',
      requestTimeoutMs: 2000,
      // A third-party fetch implementation may well write the request headers into its own error.
      fetch: (() => Promise.reject(new Error('connect failed (authorization: Bot secret-token)'))) as typeof globalThis.fetch,
    })
    const error = await api.sendMessage(CHANNEL, { content: 'hi' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DiscordError)
    expect((error as DiscordError).code).toBe(0)
    expect(String((error as Error).message)).not.toContain('secret-token')
    expect(String((error as Error).message)).toContain('[redacted]')
  })

  it('treats a non-JSON answer as a failure instead of crashing on the parse', async () => {
    const api = new DiscordApi({
      token: 't',
      baseUrl: 'https://discord.com/api/v10',
      requestTimeoutMs: 2000,
      fetch: (() => Promise.resolve(new Response('<html>blocked</html>', { status: 403 }))) as typeof globalThis.fetch,
    })
    const error = await api.sendMessage(CHANNEL, { content: 'hi' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DiscordError)
    expect((error as DiscordError).description).toContain('not JSON')
  })

  it('reports an unknown message as undefined instead of throwing', async () => {
    const mock = new MockDiscord()
    const api = apiWith(mock)
    expect(await api.getMessage(CHANNEL, 'nope')).toBeUndefined()
    const message = mock.injectMessage({ authorId: '42', text: '在吗' })
    expect(await api.getMessage<{ id: string }>(CHANNEL, message.id)).toEqual(message)
  })

  it('converts only an unreadable message into undefined and still throws every other failure', async () => {
    const fetchImpl = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ code: 50_001, message: 'Missing Access' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      )) as typeof globalThis.fetch
    const api = new DiscordApi({
      token: 'secret-token',
      baseUrl: 'https://discord.com/api/v10',
      requestTimeoutMs: 2000,
      fetch: fetchImpl,
    })
    const error = await api.getMessage(CHANNEL, '1').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DiscordError)
    expect((error as DiscordError).status).toBe(403)
    expect((error as DiscordError).code).toBe(50_001)
  })

  it('flips Discord newest-first history into oldest-first', async () => {
    const mock = new MockDiscord()
    const older = mock.injectMessage({ authorId: '42', text: '第一句', messageId: '1' })
    const newer = mock.injectMessage({ authorId: '42', text: '第二句', messageId: '2' })
    mock.historyByChannel.set(CHANNEL, [newer, older])
    const listed = await apiWith(mock).listMessages<{ id: string }>(CHANNEL, 10)
    expect(listed.map((entry) => entry.id)).toEqual(['1', '2'])
    expect(mock.lastCall('GET')?.path).toBe('/api/v10/channels/' + CHANNEL + '/messages?limit=10')
  })

  it('sends files as multipart, with the prose in payload_json and the bytes in files[0]', async () => {
    const mock = new MockDiscord()
    const { writeFile, mkdtemp } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'super110-discord-'))
    const path = join(dir, '报告.txt')
    await writeFile(path, 'contents')
    await apiWith(mock).sendMessageWithFiles(CHANNEL, { content: '给你' }, [{ kind: 'path', path, name: '报告.txt' }])
    const call = mock.lastCall('POST', '/messages')
    expect(call?.params['payload_json']).toBe(JSON.stringify({ content: '给你' }))
    expect(call?.params['files[0]']).toEqual({ filename: '报告.txt', size: 8 })
  })

  it('fetches a URL attachment before uploading, because Discord will not fetch the address itself', async () => {
    const mock = new MockDiscord()
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('https://cdn.example.com/')) {
        return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
      }
      return mock.fetch(input, init)
    }) as typeof globalThis.fetch
    const api = new DiscordApi({
      token: 'secret-token',
      baseUrl: 'https://discord.com/api/v10',
      requestTimeoutMs: 2000,
      fetch: fetchImpl,
    })
    await api.sendMessageWithFiles(CHANNEL, {}, [{ kind: 'url', url: 'https://cdn.example.com/a.png', name: 'a.png' }])
    expect(mock.lastCall('POST', '/messages')?.params['files[0]']).toEqual({ filename: 'a.png', size: 3 })
  })
})
