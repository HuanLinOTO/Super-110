import { describe, expect, it } from 'vitest'
import { DingtalkApi, DingtalkError } from '../src/api.ts'
import { MockDingtalk } from '../src/testing/mock-dingtalk.ts'

const SECRET = 'client-secret-value'

function apiFor(mock: MockDingtalk): DingtalkApi {
  return new DingtalkApi({
    clientId: 'client-id',
    clientSecret: SECRET,
    robotCode: 'ding-robot',
    baseUrl: 'https://api.dingtalk.com',
    requestTimeoutMs: 2000,
    fetch: mock.fetch,
  })
}

describe('access token', () => {
  it('is fetched once and reused, because the platform counts token requests', async () => {
    const mock = new MockDingtalk()
    const api = apiFor(mock)
    await api.sendGroupText('cid-1', '第一条')
    await api.sendGroupText('cid-1', '第二条')
    expect(mock.allCalls('/v1.0/oauth2/accessToken')).toHaveLength(1)
    const send = mock.lastCall('/v1.0/robot/groupMessages/send')
    expect(send?.token).toBe(mock.token)
  })

  it('is fetched again once it has expired', async () => {
    const mock = new MockDingtalk({ expireIn: 0 })
    const api = apiFor(mock)
    await api.sendGroupText('cid-1', '第一条')
    await api.sendGroupText('cid-1', '第二条')
    expect(mock.allCalls('/v1.0/oauth2/accessToken').length).toBeGreaterThan(1)
  })

  it('asks with the application credentials, not with a bearer header', async () => {
    const mock = new MockDingtalk()
    await apiFor(mock).accessToken()
    const call = mock.lastCall('/v1.0/oauth2/accessToken')
    expect(call?.body).toEqual({ appKey: 'client-id', appSecret: SECRET })
    expect(call?.token).toBeUndefined()
  })
})

describe('stream credentials', () => {
  it('subscribes to robot callbacks only, so the socket is not filled with events', async () => {
    const mock = new MockDingtalk()
    const credentials = await apiFor(mock).openStream('super110-test/1.0')
    expect(credentials).toEqual({ endpoint: 'wss://wss-open-connection.example/connect', ticket: 'mock-ticket' })
    const call = mock.lastCall('/v1.0/gateway/connections/open')
    expect(call?.body['subscriptions']).toEqual([{ topic: '/v1.0/im/bot/messages/get', type: 'CALLBACK' }])
    expect(call?.body['clientId']).toBe('client-id')
    expect(call?.body['ua']).toBe('super110-test/1.0')
  })
})

describe('sending', () => {
  it('sends group text through the group API with the conversation id it was given', async () => {
    const mock = new MockDingtalk()
    await apiFor(mock).sendGroupText('cid-abc==', '做好了')
    const call = mock.lastCall('/v1.0/robot/groupMessages/send')
    expect(call?.body).toEqual({
      openConversationId: 'cid-abc==',
      robotCode: 'ding-robot',
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: '做好了' }),
    })
  })

  it('sends one-to-one text through the batch API, addressed by userId', async () => {
    const mock = new MockDingtalk()
    await apiFor(mock).sendPrivateText('staff-1', '私聊回复')
    const call = mock.lastCall('/v1.0/robot/oToMessages/batchSend')
    expect(call?.body['userIds']).toEqual(['staff-1'])
    expect(call?.body['msgKey']).toBe('sampleText')
    expect(call?.body['msgParam']).toBe(JSON.stringify({ content: '私聊回复' }))
    expect(call?.body['robotCode']).toBe('ding-robot')
  })

  it('posts a picture by URL through the image template', async () => {
    const mock = new MockDingtalk()
    await apiFor(mock).sendGroupImage('cid-abc==', 'https://example.com/a.png')
    const call = mock.lastCall('/v1.0/robot/groupMessages/send')
    expect(call?.body['msgKey']).toBe('sampleImageMsg')
    expect(call?.body['msgParam']).toBe(JSON.stringify({ photoURL: 'https://example.com/a.png' }))
  })

  it('throws with the platform\'s own code and status instead of pretending it worked', async () => {
    const mock = new MockDingtalk({
      sendFailure: { status: 400, code: 'invalidRobotCode', message: 'robot not found' },
    })
    const failure = apiFor(mock).sendGroupText('cid-1', 'hi')
    await expect(failure).rejects.toBeInstanceOf(DingtalkError)
    await expect(failure).rejects.toThrow('invalidRobotCode: robot not found')
  })
})

describe('keeping credentials out of errors', () => {
  it('scrubs the client secret when a proxy quotes the request back', async () => {
    const mock = new MockDingtalk({ echoSecretOnGateway: true })
    const failure = apiFor(mock).openStream('super110-test/1.0')
    await expect(failure).rejects.toThrow('***')
    const message = await failure.catch((error: unknown) => (error as Error).message)
    expect(String(message)).not.toContain(SECRET)
  })

  it('scrubs the live access token when the platform echoes it back', async () => {
    const mock = new MockDingtalk({
      sendFailure: { status: 401, code: 'invalidToken', message: 'token mock-access-token was rejected' },
    })
    const api = apiFor(mock)
    const message = await api.sendGroupText('cid-1', 'hi').catch((error: unknown) => (error as Error).message)
    expect(String(message)).toContain('invalidToken')
    expect(String(message)).not.toContain('mock-access-token')
  })
})
