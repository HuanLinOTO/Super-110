import { describe, expect, it } from 'vitest'
import { TelegramApi, TelegramError } from '../src/api.ts'
import { MockTelegram } from '../src/testing/mock-telegram.ts'

function apiWith(mock: MockTelegram): TelegramApi {
  return new TelegramApi({ token: 'secret-token', baseUrl: 'https://api.telegram.org', requestTimeoutMs: 2000, fetch: mock.fetch })
}

describe('TelegramApi', () => {
  it('unwraps the result of a successful call', async () => {
    const mock = new MockTelegram({ id: 42, username: 'bot' })
    const api = apiWith(mock)
    const me = await api.call<{ id: number; username: string }>('getMe')
    expect(me).toEqual({ id: 42, is_bot: true, first_name: 'Super', username: 'bot' })
  })

  it('posts the parameters as a JSON body and puts the token in the path', async () => {
    const mock = new MockTelegram()
    const api = apiWith(mock)
    await api.call('getUpdates', { offset: 5, timeout: 0 })
    const call = mock.lastCall('getUpdates')
    expect(call?.token).toBe('secret-token')
    expect(call?.params).toEqual({ offset: 5, timeout: 0 })
  })

  it('raises Telegram\'s own sentence rather than an HTTP status', async () => {
    const mock = new MockTelegram({ sendError: { code: 403, description: 'Forbidden: bot was blocked by the user' } })
    const api = apiWith(mock)
    await expect(api.call('sendMessage', { chat_id: 1, text: 'hi' })).rejects.toThrow('bot was blocked by the user')
  })

  it('reports how long a rate limit wants us to wait', async () => {
    const mock = new MockTelegram({ sendError: { code: 429, description: 'Too Many Requests', retryAfter: 7 } })
    const api = apiWith(mock)
    const error = await api.call('sendMessage', { chat_id: 1, text: 'hi' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(TelegramError)
    expect((error as TelegramError).code).toBe(429)
    expect((error as TelegramError).retryAfterMs).toBe(7000)
  })

  it('never puts the token in an error, because that error ends up in a log', async () => {
    const api = new TelegramApi({
      token: 'secret-token',
      baseUrl: 'https://api.telegram.org',
      requestTimeoutMs: 2000,
      fetch: (() => Promise.reject(new Error('getaddrinfo ENOTFOUND api.telegram.org'))) as typeof globalThis.fetch,
    })
    const error = await api.call('getMe').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(TelegramError)
    expect((error as TelegramError).code).toBe(0)
    expect(String((error as Error).message)).not.toContain('secret-token')
  })

  it('treats a non-JSON answer as a failure instead of a crash', async () => {
    const api = new TelegramApi({
      token: 't',
      baseUrl: 'https://api.telegram.org',
      requestTimeoutMs: 2000,
      fetch: (() => Promise.resolve(new Response('<html>blocked</html>', { status: 403 }))) as typeof globalThis.fetch,
    })
    const error = await api.call('getMe').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(TelegramError)
    expect((error as TelegramError).description).toContain('not JSON')
  })
})
