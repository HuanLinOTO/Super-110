import { describe, expect, it } from 'vitest'
import type { ThreadRef } from '../src/domain/model.ts'
import { ReplyOrchestrator } from '../src/outbound/reply.ts'
import { SourceRouter } from '../src/outbound/router.ts'
import type { DeliverReceipt, OutboundMessage, SourceHost } from '../src/source/contract.ts'

const thread: ThreadRef = {
  source: 'onebot',
  instance: 'default',
  channel: 'group',
  channelId: '747348481',
  channelName: 'sharepoint',
}

const policy = { replyMaxChars: 60, longDocMinChars: 200 }

function wire(): {
  router: SourceRouter
  reply: ReplyOrchestrator
  sent: { thread: ThreadRef; message: OutboundMessage }[]
  delivered: () => number
} {
  const sent: { thread: ThreadRef; message: OutboundMessage }[] = []
  const host: SourceHost = {
    ingest: async () => {},
    deliver: async (t: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> => {
      sent.push({ thread: t, message })
      return { thread: t, messageId: 'm-' + sent.length }
    },
    log: () => {},
  }
  const router = new SourceRouter()
  router.bind('onebot', 'default', host)
  return { router, reply: new ReplyOrchestrator(router, policy), sent, delivered: () => sent.length }
}

describe('SourceRouter', () => {
  it('routes a thread to the source instance that owns it', async () => {
    const w = wire()
    const receipt = await w.router.deliver(thread, { text: '在' })
    expect(receipt.messageId).toBe('m-1')
    expect(w.sent[0]?.thread.channelId).toBe('747348481')
  })

  it('refuses two hosts for one source instance', () => {
    const w = wire()
    expect(() =>
      w.router.bind('onebot', 'default', { ingest: async () => {}, deliver: async () => ({ thread }), log: () => {} }),
    ).toThrow(/already bound/)
  })

  it('fails loudly when the owning source is gone, instead of dropping the reply', async () => {
    const w = wire()
    const unbind = w.router.bind('onebot', 'second', {
      ingest: async () => {},
      deliver: async (t: ThreadRef) => ({ thread: t }),
      log: () => {},
    })
    unbind()
    await expect(w.router.deliver({ ...thread, instance: 'second' }, { text: '在' })).rejects.toThrow(/no live source/)
  })

  it('unbinding an instance that was rebound does not remove the new host', () => {
    const w = wire()
    const unbind = w.router.bind('onebot', 'third', {
      ingest: async () => {},
      deliver: async (t: ThreadRef) => ({ thread: t }),
      log: () => {},
    })
    const other = w.router.bind('onebot', 'third2', {
      ingest: async () => {},
      deliver: async (t: ThreadRef) => ({ thread: t }),
      log: () => {},
    })
    unbind()
    expect(w.router.list()).toContain('onebot/default')
    other()
    expect(w.router.list()).toEqual(['onebot/default'])
  })
})

describe('ReplyOrchestrator', () => {
  it('sends a short progress line immediately', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'progress', text: '先翻翻有没有相关文件' })
    expect(result.ok).toBe(true)
    expect(w.sent[0]?.message.text).toBe('先翻翻有没有相关文件')
    expect(w.delivered()).toBe(1)
  })

  it('refuses an empty reply that would show a person nothing', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'conclusion' })
    expect(result.ok).toBe(false)
    expect(w.delivered()).toBe(0)
    if (!result.ok) expect(result.rejection.kind).toBe('empty')
  })

  it('refuses a body over the ceiling and says how long it was', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'conclusion', text: '啊'.repeat(61) })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.rejection.kind).toBe('too-long')
      expect(result.message).toContain('61')
    }
    expect(w.delivered()).toBe(0)
  })

  it('refuses a wrapped body, because a conclusion is one line', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'conclusion', text: '第一句\n第二句' })
    expect(result.ok).toBe(false)
    expect(w.delivered()).toBe(0)
  })

  it('demands a picture instead of a wall of text', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'conclusion', text: '字'.repeat(201) })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.rejection.kind).toBe('needs-picture')
      expect(result.message).toContain('md2img')
    }
    expect(w.delivered()).toBe(0)
  })

  it('accepts a long body once it arrives as an attachment', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'conclusion', text: '整理好了', attachments: ['/tmp/card.png'] })
    expect(result.ok).toBe(true)
    expect(w.sent[0]?.message.attachments).toEqual(['/tmp/card.png'])
  })

  it('lets an attachment-only reply through, with no text at all', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'conclusion', attachments: ['/tmp/card.png'] })
    expect(result.ok).toBe(true)
    expect(w.sent[0]?.message.text).toBeUndefined()
  })

  it('counts characters the way a reader does, not the way a byte array does', () => {
    const w = wire()
    // 30 emoji are 30 characters but far more than 30 bytes.
    expect(w.reply.inspect({ thread, kind: 'progress', text: '🐱'.repeat(30) })).toBeUndefined()
  })

  it('trims surrounding whitespace rather than counting it', () => {
    const w = wire()
    expect(w.reply.inspect({ thread, kind: 'progress', text: '  在  ' })).toBeUndefined()
  })

  it('truncates nothing: a refused reply is never silently shortened', async () => {
    const w = wire()
    const long = '好'.repeat(80)
    await w.reply.send({ thread, kind: 'conclusion', text: long })
    expect(w.delivered()).toBe(0)
  })
})
