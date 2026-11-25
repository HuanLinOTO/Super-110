import { describe, expect, it } from 'vitest'
import { FeishuApi, FeishuError, nameOfUrl, type FeishuApiOptions } from '../src/api.ts'
import { MockFeishu } from '../src/testing/mock-feishu.ts'

function apiWith(mock: MockFeishu, extra: Partial<FeishuApiOptions> = {}): FeishuApi {
  return new FeishuApi({
    appId: 'cli_test',
    appSecret: 'secret',
    baseUrl: 'https://open.feishu.cn',
    requestTimeoutMs: 2000,
    fetch: mock.fetch,
    ...extra,
  })
}

describe('FeishuApi', () => {
  it('exchanges the app credentials for a tenant token and reuses it', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    expect(await api.accessToken()).toBe('t-1')
    expect(await api.accessToken()).toBe('t-1')
    expect(mock.issued).toBe(1)
    const call = mock.lastCall('/open-apis/auth/v3/tenant_access_token/internal')
    expect(call?.params).toEqual({ app_id: 'cli_test', app_secret: 'secret' })
  })

  it('shares one token request between callers that ask at the same time', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    const tokens = await Promise.all([api.accessToken(), api.accessToken(), api.accessToken()])
    expect(tokens).toEqual(['t-1', 't-1', 't-1'])
    expect(mock.issued).toBe(1)
  })

  it('renews the token before the platform expires it', async () => {
    const mock = new MockFeishu()
    let clock = 0
    const api = apiWith(mock, { now: () => clock })
    await api.accessToken()
    // The fake issues a 7200 s token; 7100 s later the safety margin is gone.
    clock = 7_200_000
    expect(await api.accessToken()).toBe('t-2')
    expect(mock.issued).toBe(2)
  })

  it('sends the bearer token in a header, never in the path', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    await api.sendMessage('oc_1', 'text', { text: 'hi' })
    const call = mock.lastCall('/open-apis/im/v1/messages')
    expect(call?.method).toBe('POST')
    expect(call?.authorization).toBe('Bearer t-1')
    expect(call?.path).not.toContain('secret')
    expect(call?.path).not.toContain('t-1')
  })

  it('quotes the content and names the receive-id type the platform expects', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    const messageId = await api.sendMessage('oc_1', 'text', { text: '做好了' })
    const call = mock.lastCall('/open-apis/im/v1/messages')
    expect(call?.path).toContain('receive_id_type=chat_id')
    expect(call?.params).toEqual({ receive_id: 'oc_1', msg_type: 'text', content: JSON.stringify({ text: '做好了' }) })
    expect(messageId).toBeDefined()
  })

  it('raises the platform sentence rather than an HTTP status', async () => {
    const mock = new MockFeishu({ sendError: { code: 230002, msg: 'bot is not in the chat' } })
    const api = apiWith(mock)
    await expect(api.sendMessage('oc_1', 'text', { text: 'hi' })).rejects.toThrow('bot is not in the chat')
  })

  it('reports the platform code so a caller can branch on it', async () => {
    const mock = new MockFeishu({ sendError: { code: 99991400, msg: 'rate limited' } })
    const api = apiWith(mock)
    const error = await api.sendMessage('oc_1', 'text', { text: 'hi' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(FeishuError)
    expect((error as FeishuError).code).toBe(99991400)
  })

  it('refuses to pretend a rejected credential worked', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock, { appSecret: 'wrong' })
    const error = await api.accessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(FeishuError)
    expect((error as FeishuError).code).toBe(10014)
  })

  it('never puts the app secret or the token into an error, because that error ends up in a log', async () => {
    const api = new FeishuApi({
      appId: 'cli_test',
      appSecret: 'secret',
      baseUrl: 'https://open.feishu.cn',
      requestTimeoutMs: 2000,
      fetch: (() => Promise.reject(new Error('getaddrinfo ENOTFOUND open.feishu.cn'))) as typeof globalThis.fetch,
    })
    const error = await api.accessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(FeishuError)
    expect((error as FeishuError).code).toBe(0)
    expect(String((error as Error).message)).not.toContain('secret')
    expect(String((error as Error).message)).not.toContain('cli_test')
  })

  it('treats a non-JSON answer as a failure instead of a crash', async () => {
    const api = new FeishuApi({
      appId: 'cli_test',
      appSecret: 'secret',
      baseUrl: 'https://open.feishu.cn',
      requestTimeoutMs: 2000,
      fetch: (() => Promise.resolve(new Response('<html>blocked</html>', { status: 403 }))) as typeof globalThis.fetch,
    })
    const error = await api.accessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(FeishuError)
    expect((error as FeishuError).description).toContain('not JSON')
  })

  it('uploads a picture on the field the platform expects and returns its key', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    const key = await api.uploadImage({ name: 'a.png', bytes: new Uint8Array([1, 2, 3]) })
    const call = mock.lastCall('/open-apis/im/v1/images')
    expect(call?.params['image_type']).toBe('message')
    expect(call?.params['image']).toEqual({ filename: 'a.png', size: 3 })
    expect(key).toBe('img_v2_mock')
  })

  it('uploads a document with its recipient-facing name', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    const key = await api.uploadFile({ name: '报告.pdf', bytes: new Uint8Array([9]) })
    const call = mock.lastCall('/open-apis/im/v1/files')
    expect(call?.params['file_type']).toBe('stream')
    expect(call?.params['file_name']).toBe('报告.pdf')
    expect(key).toBe('file_v3_mock')
  })

  it('reads one message back by id', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    mock.buildMessage({ messageId: 'om_known', text: '被引用的那句' })
    expect((await api.readMessage('om_known'))?.message_id).toBe('om_known')
  })

  it('raises the platform verdict for a message it will not give up', async () => {
    // The platform answers "not found" as a code, not an empty list; a caller
    // that treated it as success would report an empty message as a message.
    const mock = new MockFeishu()
    const api = apiWith(mock)
    await expect(api.readMessage('om_unknown')).rejects.toThrow('message not found')
  })

  it('asks for history of one chat, newest first', async () => {
    const mock = new MockFeishu()
    const api = apiWith(mock)
    mock.buildMessage({ chatId: 'oc_1', text: '一' })
    mock.buildMessage({ chatId: 'oc_1', text: '二' })
    mock.buildMessage({ chatId: 'oc_2', text: '别的会话' })
    const items = await api.readHistory('oc_1', 10)
    expect(items).toHaveLength(2)
    const call = mock.lastCall('/open-apis/im/v1/messages?')
    expect(call?.path).toContain('container_id_type=chat')
    expect(call?.path).toContain('container_id=oc_1')
  })
})

describe('nameOfUrl', () => {
  it('takes the last path segment', () => {
    expect(nameOfUrl('https://example.com/a/b/报告.pdf')).toBe('报告.pdf')
  })

  it('reads a bare name as a path, not as a URL', () => {
    expect(nameOfUrl('nonsense')).toBe('nonsense')
  })

  it('takes the basename of paths with forward or mixed separators', () => {
    expect(nameOfUrl('/tmp/图.png')).toBe('图.png')
    expect(nameOfUrl('C:/tmp\\nested/图.png')).toBe('图.png')
  })

  it('takes the basename of a Windows path instead of handing back the whole path', () => {
    // `new URL('C:\\tmp\\x.png')` does not throw: it reads `C:` as a scheme and
    // calls `\\tmp\\x.png` the pathname, which is how a whole path once became a
    // file name on the platform.
    expect(nameOfUrl('C:\\tmp\\图.png')).toBe('图.png')
  })
})
