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
  return { router, reply: new ReplyOrchestrator(router), sent, delivered: () => sent.length }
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
    if (!result.ok) expect(result.reason).toBe('empty')
  })

  // The ceiling that used to live here is gone: how much to say belongs to the
  // conversation. A pull-request review is paragraphs, and refusing it because a
  // chat window likes one-liners made a whole channel unreachable.
  it('sends a long body as text, whatever the channel', async () => {
    const w = wire()
    const body = '这次改动把票据的出口补上了。'.repeat(20)
    const result = await w.reply.send({ thread, kind: 'conclusion', text: body })
    expect(result.ok).toBe(true)
    expect(w.sent[0]?.message.text).toBe(body)
  })

  it('keeps the line breaks the writer put there', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'conclusion', text: '第一句\n第二句' })
    expect(result.ok).toBe(true)
    expect(w.sent[0]?.message.text).toBe('第一句\n第二句')
  })

  it('accepts a long body that arrives as an attachment too', async () => {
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

  it('trims surrounding whitespace rather than sending it', async () => {
    const w = wire()
    const result = await w.reply.send({ thread, kind: 'progress', text: '  在  ' })
    expect(result.ok).toBe(true)
    expect(w.sent[0]?.message.text).toBe('在')
  })

  it('truncates nothing: what was said is what goes out', async () => {
    const w = wire()
    const long = '好'.repeat(80)
    const result = await w.reply.send({ thread, kind: 'conclusion', text: long })
    expect(result.ok).toBe(true)
    expect(w.sent[0]?.message.text).toBe(long)
  })
})
