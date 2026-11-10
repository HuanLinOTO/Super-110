import { describe, expect, it } from 'vitest'
import { FileType, QqbotApi, QqbotError, TOKEN_URL } from '../src/api.ts'
import { MockQqbot } from '../src/testing/mock-qqbot.ts'

function apiWith(mock: MockQqbot, overrides: { now?: () => number; requestTimeoutMs?: number; fetch?: typeof globalThis.fetch } = {}) {
  return new QqbotApi({
    appId: mock.expectedAppId,
    clientSecret: mock.secret,
    apiBaseUrl: 'https://api.sgroup.qq.com',
    requestTimeoutMs: overrides.requestTimeoutMs ?? 2000,
    fetch: overrides.fetch ?? mock.fetch,
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
  })
}

describe('access token', () => {
  it('posts the AppID and the secret to the token endpoint and nothing to the API host', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    await api.accessToken()
    const call = mock.lastCall('/app/getAppAccessToken')
    expect(call?.params).toEqual({ appId: mock.expectedAppId, clientSecret: mock.secret })
    expect(TOKEN_URL).toContain('bots.qq.com')
  })

  it('reuses the token across calls instead of asking once per send', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    await api.sendText({ kind: 'group', id: 'GROUP_1' }, '一')
    await api.sendText({ kind: 'group', id: 'GROUP_1' }, '二')
    expect(mock.calls.filter((call) => call.op === 'token')).toHaveLength(1)
    expect(mock.calls.filter((call) => call.op === 'send')).toHaveLength(2)
  })

  it('refreshes a token that is inside the refresh margin', async () => {
    // 30 seconds of life is less than the 60 second margin, so the token is stale
    // the moment it arrives — exactly the condition a real refresh runs under.
    const mock = new MockQqbot({ expiresIn: 30 })
    const api = apiWith(mock)
    await api.accessToken()
    await api.accessToken()
    expect(mock.calls.filter((call) => call.op === 'token')).toHaveLength(2)
  })

  it('raises the platform\'s own code and sentence when the credentials are refused', async () => {
    const mock = new MockQqbot({ tokenError: { status: 401, code: 100007, message: 'appid or secret invalid' } })
    const api = apiWith(mock)
    const error = await api.accessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(QqbotError)
    expect((error as QqbotError).status).toBe(401)
    expect((error as QqbotError).code).toBe(100007)
    expect((error as Error).message).toContain('appid or secret invalid')
  })
})

describe('sending', () => {
  it('sends group text to the group endpoint with a passive reply context', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    const id = await api.sendText({ kind: 'group', id: 'GROUP_1' }, '做好了', { msgId: 'MSG_1', seq: 2 })
    const call = mock.lastCall('/v2/groups/GROUP_1/messages')
    expect(call?.params).toEqual({ content: '做好了', msg_type: 0, msg_id: 'MSG_1', msg_seq: 2 })
    expect(id).toMatch(/^MSG_/)
  })

  it('sends single-chat text to the user endpoint', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    await api.sendText({ kind: 'private', id: 'USER_1' }, '在')
    expect(mock.lastCall('/v2/users/USER_1/messages')?.params).toEqual({ content: '在', msg_type: 0 })
  })

  it('sends a guild channel message to the channel endpoint, which is a different id space', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    await api.sendText({ kind: 'channel', id: 'CHANNEL_1' }, '在')
    expect(mock.lastCall('/channels/CHANNEL_1/messages')?.params).toEqual({ content: '在', msg_type: 0 })
  })

  it('puts the token in the Authorization header and never in the URL', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    await api.sendText({ kind: 'group', id: 'GROUP_1' }, '在')
    const call = mock.lastCall('/v2/groups/GROUP_1/messages')
    expect(call?.authorization).toBe('QQBot ' + mock.token)
    expect(call?.path).not.toContain(mock.token)
  })

  it('raises a rate-limit code rather than a bare HTTP status', async () => {
    const mock = new MockQqbot({ sendError: { status: 429, code: 22009, message: '发送消息频率限制' } })
    const api = apiWith(mock)
    const error = await api.sendText({ kind: 'group', id: 'GROUP_1' }, '在').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(QqbotError)
    expect((error as QqbotError).code).toBe(22009)
    expect((error as Error).message).toContain('频率限制')
  })

  it('treats a non-JSON answer as a failure instead of a crash', async () => {
    const api = new QqbotApi({
      appId: '1',
      clientSecret: 'secret-value',
      apiBaseUrl: 'https://api.sgroup.qq.com',
      requestTimeoutMs: 2000,
      // A proxy in front of the API answers 200 in HTML; the token endpoint is not
      // always reached directly.
      fetch: (() => Promise.resolve(new Response('<html>blocked</html>', { status: 200 }))) as typeof globalThis.fetch,
    })
    const error = await api.accessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(QqbotError)
    expect((error as QqbotError).detail).toContain('not JSON')
  })

  it('gives up on a request that never answers', async () => {
    const api = new QqbotApi({
      appId: '1',
      clientSecret: 'secret-value',
      apiBaseUrl: 'https://api.sgroup.qq.com',
      requestTimeoutMs: 10,
      fetch: ((_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })) as unknown as typeof globalThis.fetch,
    })
    const error = await api.accessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(QqbotError)
    expect((error as QqbotError).detail).toContain('timed out')
  })

  it('never puts the secret or the token in an error, because that error ends up in a log', async () => {
    const api = new QqbotApi({
      appId: '1',
      clientSecret: 'very-secret-value',
      apiBaseUrl: 'https://api.sgroup.qq.com',
      requestTimeoutMs: 2000,
      fetch: (() => Promise.reject(new Error('getaddrinfo ENOTFOUND api.sgroup.qq.com'))) as typeof globalThis.fetch,
    })
    const error = await api.accessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(QqbotError)
    expect((error as QqbotError).status).toBe(0)
    expect(String((error as Error).message)).not.toContain('very-secret-value')
  })
})

describe('media', () => {
  it('uploads the bytes as base64 and sends the file_info back verbatim', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    const fileInfo = await api.upload({ kind: 'group', id: 'GROUP_1' }, {
      fileType: FileType.IMAGE,
      name: 'card.png',
      data: new Uint8Array([1, 2, 3]),
    })
    const upload = mock.lastCall('/v2/groups/GROUP_1/files')
    expect(upload?.params).toEqual({ file_type: FileType.IMAGE, srv_send_msg: false, file_name: 'card.png', file_data: 'AQID' })
    await api.sendMedia({ kind: 'group', id: 'GROUP_1' }, fileInfo, { msgId: 'MSG_1', seq: 1 })
    expect(mock.lastCall('/v2/groups/GROUP_1/messages')?.params).toEqual({
      msg_type: 7,
      media: { file_info: fileInfo },
      msg_id: 'MSG_1',
      msg_seq: 1,
    })
  })

  it('lets the platform fetch an http address instead of posting the bytes', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    await api.upload({ kind: 'private', id: 'USER_1' }, {
      fileType: FileType.FILE,
      name: '报告.pdf',
      url: 'https://example.com/report.pdf',
    })
    expect(mock.lastCall('/v2/users/USER_1/files')?.params).toEqual({
      file_type: FileType.FILE,
      srv_send_msg: false,
      url: 'https://example.com/report.pdf',
    })
  })

  it('refuses to invent a media endpoint for a guild channel', async () => {
    const mock = new MockQqbot()
    const api = apiWith(mock)
    await expect(
      api.upload({ kind: 'channel', id: 'CHANNEL_1' }, { fileType: FileType.IMAGE, name: 'card.png', data: new Uint8Array([1]) }),
    ).rejects.toThrow(/does not upload media into a guild channel/)
  })
})
