import { describe, expect, it } from 'vitest'
import { SlackApi, SlackApiError } from '../src/api.ts'
import { MockSlack } from '../src/testing/mock-slack.ts'

const BOT = 'xoxb-secret-bot-token'
const APP = 'xapp-secret-app-token'

function apiWith(fetchImpl: typeof globalThis.fetch, overrides: { requestTimeoutMs?: number } = {}) {
  return new SlackApi({
    token: BOT,
    baseUrl: 'https://slack.test/api',
    requestTimeoutMs: overrides.requestTimeoutMs ?? 2000,
    fetch: fetchImpl,
  })
}

describe('SlackApi', () => {
  it('calls a method with a form body, and the token rides in the Authorization header, not the URL', async () => {
    const mock = new MockSlack()
    const api = new SlackApi({
      token: BOT,
      baseUrl: 'https://slack.test/api',
      requestTimeoutMs: 2000,
      fetch: mock.fetch,
    })
    await api.postMessage({ channel: 'C1', text: '在吗', undefined_param: undefined })
    const call = mock.lastCall('chat.postMessage')
    expect(call?.token).toBe(BOT)
    expect(call?.params['channel']).toBe('C1')
    expect(call?.params['text']).toBe('在吗')
    // An undefined parameter must not travel as the string "undefined".
    expect('undefined_param' in (call?.params ?? {})).toBe(false)
  })

  it('sends nested structures as a JSON body', async () => {
    const mock = new MockSlack()
    const api = new SlackApi({
      token: BOT,
      baseUrl: 'https://slack.test/api',
      requestTimeoutMs: 2000,
      fetch: mock.fetch,
    })
    await api.completeUpload('F1', 'C1', '收好了')
    const call = mock.lastCall('files.completeUploadExternal')
    expect(call?.params['files']).toEqual([{ id: 'F1' }])
    expect(call?.params['channel_id']).toBe('C1')
    expect(call?.params['initial_comment']).toBe('收好了')
  })

  it('turns ok:false into an exception, and the exception carries no token', async () => {
    const mock = new MockSlack({ postError: { error: 'channel_not_found' } })
    const api = new SlackApi({
      token: BOT,
      baseUrl: 'https://slack.test/api',
      requestTimeoutMs: 2000,
      fetch: mock.fetch,
    })
    await expect(api.postMessage({ channel: 'C1', text: 'x' })).rejects.toThrow('channel_not_found')
    const error = await api.postMessage({ channel: 'C1', text: 'x' }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(SlackApiError)
    expect(String((error as Error).message)).not.toContain(BOT)
  })

  it('lets a caller branch on a credential problem', async () => {
    const api = apiWith(
      (async () => new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }), { status: 200 })) as typeof fetch,
    )
    const error = await api.identity().catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(SlackApiError)
    expect((error as SlackApiError).isAuthProblem).toBe(true)
  })

  it('says something readable when the answer is not JSON, instead of echoing the body', async () => {
    const api = apiWith((async () => new Response('<html>502</html>', { status: 502 })) as typeof fetch)
    const error = await api.identity().catch((thrown: unknown) => thrown)
    expect((error as Error).message).toBe('slack auth.test failed: the response was not JSON')
  })

  it('turns a timeout into a sentence of its own', async () => {
    const api = apiWith(
      ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })) as typeof fetch,
      { requestTimeoutMs: 10 },
    )
    const error = await api.identity().catch((thrown: unknown) => thrown)
    expect((error as Error).message).toBe('slack auth.test failed: timed out after 10ms')
  })

  it('a transport error quoting an address still leaks nothing: that address may be a one-shot credential', async () => {
    const leaky = new Error('connect ECONNREFUSED wss://slack.test/link/?ticket=one-time-ticket')
    const api = apiWith((async () => { throw leaky }) as typeof fetch)
    const error = await api.connectionsOpen().catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(SlackApiError)
    const message = (error as Error).message
    expect(message).toBe('slack apps.connections.open failed: request failed')
    expect(message).not.toContain('ticket')
    expect(message).not.toContain(APP)
    expect(message).not.toContain(BOT)
    // No cause either: attaching it would just copy the original text along.
    expect((error as { cause?: unknown }).cause).toBeUndefined()
  })
})
