import { describe, expect, it } from 'vitest'
import { MatrixApi, MatrixError } from '../src/api.ts'
import { MockMatrix } from '../src/testing/mock-matrix.ts'

function apiWith(mock: MockMatrix, overrides: { accessToken?: string; requestTimeoutMs?: number; fetch?: typeof globalThis.fetch } = {}) {
  return new MatrixApi({
    homeserverUrl: 'http://mock.server',
    accessToken: overrides.accessToken ?? mock.token,
    requestTimeoutMs: overrides.requestTimeoutMs ?? 2000,
    fetch: overrides.fetch ?? mock.fetch,
  })
}

describe('MatrixApi', () => {
  it('puts the token in the Authorization header and never in the URL', async () => {
    const mock = new MockMatrix()
    const api = apiWith(mock)
    await api.whoami()
    const call = mock.lastCall('whoami')
    expect(call?.token).toBe('Bearer ' + mock.token)
    expect(call?.path).not.toContain(mock.token)
  })

  it('carries the stream position and the hold time on a sync', async () => {
    const mock = new MockMatrix()
    const api = apiWith(mock)
    await api.sync('s7', 1234)
    const call = mock.lastCall('sync')
    expect(call?.path).toContain('since=s7')
    expect(call?.path).toContain('timeout=1234')
  })

  it('sends a room message with a transaction id the homeserver can de-duplicate', async () => {
    const mock = new MockMatrix()
    const api = apiWith(mock)
    const eventId = await api.sendMessage({ roomId: '!abc:mock.server', txnId: 'txn-1' }, { msgtype: 'm.text', body: '在' })
    const call = mock.lastCall('send')
    expect(call?.path).toContain('/rooms/!abc%3Amock.server/send/m.room.message/txn-1')
    expect(call?.body).toEqual({ msgtype: 'm.text', body: '在' })
    expect(eventId).toMatch(/^\$sent/)
  })

  it('uploads bytes and returns the mxc uri, which is credential-free', async () => {
    const mock = new MockMatrix()
    const api = apiWith(mock)
    const uri = await api.upload(new Uint8Array([1, 2, 3]), '报告.pdf')
    expect(uri).toMatch(/^mxc:\/\//)
    expect(mock.lastCall('upload')?.path).toContain('filename=')
    expect(mock.lastCall('upload')?.body).toEqual({ size: 3 })
  })

  it('raises the homeserver\'s own errcode rather than a bare HTTP status', async () => {
    const mock = new MockMatrix({ accessToken: 'right-token' })
    const api = apiWith(mock, { accessToken: 'wrong-token' })
    const error = await api.whoami().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MatrixError)
    expect((error as MatrixError).status).toBe(401)
    expect((error as MatrixError).errcode).toBe('M_UNKNOWN_TOKEN')
    expect((error as Error).message).toContain('M_UNKNOWN_TOKEN')
  })

  it('reports how long a rate limit wants us to wait', async () => {
    const mock = new MockMatrix({ sendError: { status: 429, errcode: 'M_LIMIT_EXCEEDED', error: 'Too Many Requests', retryAfterMs: 2500 } })
    const api = apiWith(mock)
    const error = await api.sendMessage({ roomId: '!a:b', txnId: 't' }, { msgtype: 'm.text', body: 'x' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MatrixError)
    expect((error as MatrixError).retryAfterMs).toBe(2500)
  })

  it('never puts the token in an error, because that error ends up in a log', async () => {
    const token = 'very-secret-token'
    const api = new MatrixApi({
      homeserverUrl: 'http://mock.server',
      accessToken: token,
      requestTimeoutMs: 2000,
      fetch: (() => Promise.reject(new Error('getaddrinfo ENOTFOUND mock.server'))) as typeof globalThis.fetch,
    })
    const error = await api.whoami().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MatrixError)
    expect((error as MatrixError).status).toBe(0)
    expect(String((error as Error).message)).not.toContain(token)
  })

  it('treats a non-JSON answer as a failure instead of a crash', async () => {
    const api = new MatrixApi({
      homeserverUrl: 'http://mock.server',
      accessToken: 't',
      requestTimeoutMs: 2000,
      fetch: (() => Promise.resolve(new Response('<html>blocked</html>', { status: 502 }))) as typeof globalThis.fetch,
    })
    const error = await api.whoami().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MatrixError)
    expect((error as MatrixError).detail).toContain('not JSON')
  })

  it('gives up on a request that never answers', async () => {
    const api = new MatrixApi({
      homeserverUrl: 'http://mock.server',
      accessToken: 't',
      requestTimeoutMs: 10,
      // A request that never answers, abort signal and all: the adapter's own
      // timer is the only thing that can end it.
      fetch: ((_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })) as unknown as typeof globalThis.fetch,
    })
    const error = await api.whoami().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MatrixError)
    expect((error as MatrixError).detail).toContain('timed out')
  })

  it('logs in with a password and keeps the token it got', async () => {
    const mock = new MockMatrix({ password: 'pw' })
    const api = new MatrixApi({ homeserverUrl: 'http://mock.server', accessToken: '', requestTimeoutMs: 2000, fetch: mock.fetch })
    expect(await api.login('@super110:mock.server', 'pw')).toBe(mock.selfId)
    expect(api.accessToken).toBe(mock.token)
    // The login response's token is what later calls carry.
    await api.whoami()
    expect(mock.lastCall('whoami')?.token).toBe('Bearer ' + mock.token)
  })
})
