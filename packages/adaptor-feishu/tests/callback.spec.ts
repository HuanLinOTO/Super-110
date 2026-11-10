import { describe, expect, it } from 'vitest'
import { createCallbackHandler, decryptEnvelope } from '../src/callback.ts'
import type { FeishuEventPayload } from '../src/wire.ts'
import { MockFeishu } from '../src/testing/mock-feishu.ts'

function handlerFor(options: {
  verificationToken?: string
  encryptKey?: string
  onEvent: (payload: FeishuEventPayload) => Promise<void>
  onError?: (error: unknown) => void
}) {
  return createCallbackHandler(options)
}

/** Let the acknowledgement's follow-up work run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('createCallbackHandler', () => {
  it('answers the console\'s address check with the same challenge', async () => {
    const mock = new MockFeishu()
    const events: FeishuEventPayload[] = []
    const handler = handlerFor({ onEvent: async (payload) => { events.push(payload) } })
    const reply = await handler({ body: JSON.stringify(mock.buildVerification('chal-123')) })
    expect(reply.status).toBe(200)
    expect(JSON.parse(reply.body)).toEqual({ challenge: 'chal-123' })
    // The check is not an event: nothing was ingested.
    expect(events).toHaveLength(0)
  })

  it('refuses a push whose verification token does not match', async () => {
    const mock = new MockFeishu()
    let called = 0
    const handler = handlerFor({ verificationToken: 'the-real-token', onEvent: async () => { called += 1 } })
    const reply = await handler({ body: JSON.stringify(mock.buildMessage({ text: 'hi' })) })
    expect(reply.status).toBe(403)
    await flush()
    expect(called).toBe(0)
  })

  it('accepts a push that carries the configured token', async () => {
    const mock = new MockFeishu()
    const seen: FeishuEventPayload[] = []
    const handler = handlerFor({ verificationToken: 'verification-token', onEvent: async (payload) => { seen.push(payload) } })
    const reply = await handler({ body: JSON.stringify(mock.buildMessage({ text: 'hi' })) })
    expect(reply.status).toBe(200)
    await flush()
    expect(seen).toHaveLength(1)
  })

  it('acknowledges before it works, so the platform does not retry a message it already sent', async () => {
    const mock = new MockFeishu()
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started = false
    const handler = handlerFor({ onEvent: async () => { started = true; await gate } })
    // If the handler awaited its work, this await would never come back.
    const reply = await handler({ body: JSON.stringify(mock.buildMessage({ text: '慢活' })) })
    expect(reply.status).toBe(200)
    await flush()
    expect(started).toBe(true)
    release()
    await flush()
  })

  it('runs events one at a time, in arrival order', async () => {
    const mock = new MockFeishu()
    const order: string[] = []
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const handler = handlerFor({
      onEvent: async (payload) => {
        const id = payload.event?.message?.message_id ?? '?'
        order.push('start ' + id)
        if (id === 'om_first') await gate
        order.push('end ' + id)
      },
    })
    await handler({ body: JSON.stringify(mock.buildMessage({ messageId: 'om_first', text: '一' })) })
    await handler({ body: JSON.stringify(mock.buildMessage({ messageId: 'om_second', text: '二' })) })
    await flush()
    // The second must not start while the first is still running.
    expect(order).toEqual(['start om_first'])
    release()
    await flush()
    expect(order).toEqual(['start om_first', 'end om_first', 'start om_second', 'end om_second'])
  })

  it('rejects a body that is not JSON instead of crashing', async () => {
    const handler = handlerFor({ onEvent: async () => {} })
    expect((await handler({ body: '<html>' })).status).toBe(400)
    expect((await handler({ body: '"a string"' })).status).toBe(400)
  })

  it('refuses a push with no event header', async () => {
    const handler = handlerFor({ onEvent: async () => {} })
    expect((await handler({ body: JSON.stringify({ schema: '2.0' }) })).status).toBe(400)
  })

  it('answers 200 for an event type this adapter has no use for, so the platform stops retrying', async () => {
    const mock = new MockFeishu()
    const handler = handlerFor({ onEvent: async () => {} })
    const reply = await handler({ body: JSON.stringify(mock.buildOtherEvent('im.chat.updated_v1')) })
    expect(reply.status).toBe(200)
  })

  it('reports a failure to handle an event once the platform has been acknowledged', async () => {
    const mock = new MockFeishu()
    const errors: unknown[] = []
    const handler = handlerFor({
      onEvent: async () => { throw new Error('store is down') },
      onError: (error) => { errors.push(error) },
    })
    expect((await handler({ body: JSON.stringify(mock.buildMessage({ text: 'hi' })) })).status).toBe(200)
    await flush()
    expect(errors).toHaveLength(1)
  })

  it('unwraps an encrypted push when an Encrypt Key is configured', async () => {
    const mock = new MockFeishu()
    const seen: FeishuEventPayload[] = []
    const handler = handlerFor({ encryptKey: 'enc-key-1', onEvent: async (payload) => { seen.push(payload) } })
    const body = mock.encrypt(mock.buildMessage({ text: '加密的' }), 'enc-key-1')
    expect((await handler({ body })).status).toBe(200)
    await flush()
    expect(seen[0]?.event?.message?.message_id).toBeDefined()
  })

  it('refuses an encrypted push when no Encrypt Key is configured', async () => {
    const mock = new MockFeishu()
    const handler = handlerFor({ onEvent: async () => {} })
    const body = mock.encrypt(mock.buildMessage({ text: '加密的' }), 'enc-key-1')
    const reply = await handler({ body })
    expect(reply.status).toBe(400)
    expect(reply.body).toContain('encrypted')
  })

  it('refuses a push it cannot decrypt, without saying anything about the key', async () => {
    const mock = new MockFeishu()
    const handler = handlerFor({ encryptKey: 'the-right-key', onEvent: async () => {} })
    const body = mock.encrypt(mock.buildMessage({ text: 'x' }), 'a-different-key')
    const reply = await handler({ body })
    expect(reply.status).toBe(400)
    expect(reply.body).not.toContain('the-right-key')
    expect(reply.body).not.toContain('a-different-key')
  })
})

describe('decryptEnvelope', () => {
  it('round-trips what the fake console encrypted', () => {
    const mock = new MockFeishu()
    const payload = { hello: '世界' }
    const encrypted = JSON.parse(mock.encrypt(payload, 'k1')) as { encrypt: string }
    expect(JSON.parse(decryptEnvelope(encrypted.encrypt, 'k1'))).toEqual(payload)
  })

  it('throws on bytes that are not a ciphertext', () => {
    expect(() => decryptEnvelope('AAAA', 'k1')).toThrow()
  })
})
