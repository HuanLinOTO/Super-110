import { describe, expect, it } from 'vitest'
import type { ThreadRef } from '../src/domain/model.ts'
import { CHAT_CHUNK_CHARS, ReplyOrchestrator, splitForChat } from '../src/outbound/reply.ts'
import { SourceRouter, type DeliveryEvent } from '../src/outbound/router.ts'
import type { DeliverReceipt, OutboundMessage, SourceHost } from '../src/source/contract.ts'

const thread: ThreadRef = {
  source: 'onebot',
  instance: 'default',
  channel: 'group',
  channelId: '747348481',
  channelName: 'sharepoint',
}

function wire(source = 'onebot'): {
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
  router.bind(source, 'default', host)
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

  it('reports a delivery the source accepted, naming where it actually landed', async () => {
    const w = wire()
    const seen: DeliveryEvent[] = []
    w.router.observe((event) => { seen.push(event) })
    // A source may redirect — the receipt's thread is the truth, not the request.
    const redirect: ThreadRef = { ...thread, channel: 'private', channelId: '3509949348' }
    w.router.bind('onebot', 'redirect', {
      ingest: async () => {},
      deliver: async () => ({ thread: redirect, messageId: 'm-9' }),
      log: () => {},
    })
    await w.router.deliver({ ...thread, instance: 'redirect' }, { text: '去私聊说' })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.ok).toBe(true)
    expect(seen[0]?.messageId).toBe('m-9')
    expect(seen[0]?.thread.channelId).toBe('3509949348')
  })

  it('reports a delivery that never left, and still refuses it', async () => {
    const w = wire()
    const seen: DeliveryEvent[] = []
    w.router.observe((event) => { seen.push(event) })
    await expect(w.router.deliver({ ...thread, instance: 'gone' }, { text: '在' })).rejects.toThrow(/no live source/)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.ok).toBe(false)
    expect(seen[0]?.error).toMatch(/no live source/)
  })

  it('survives an observer that throws', async () => {
    const w = wire()
    w.router.observe(() => { throw new Error('observer boom') })
    const receipt = await w.router.deliver(thread, { text: '在' })
    expect(receipt.messageId).toBe('m-1')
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

  // The ceiling that used to live here is gone: refusing a long answer made a
  // whole channel unreachable. What happens to one now depends on the channel —
  // a review keeps it whole, a chat delivers it as several messages — and no
  // channel loses a word.
  it('sends a long body as text, whatever the channel', async () => {
    const w = wire()
    const body = '这次改动把票据的出口补上了。'.repeat(20)
    const result = await w.reply.send({ thread, kind: 'conclusion', text: body })
    expect(result.ok).toBe(true)
    expect(w.sent.map((sent) => sent.message.text).join('')).toBe(body)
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
    const long = '好'.repeat(400)
    const result = await w.reply.send({ thread, kind: 'conclusion', text: long })
    expect(result.ok).toBe(true)
    expect(w.sent.length).toBeGreaterThan(1)
    expect(w.sent.map((sent) => sent.message.text).join('')).toBe(long)
  })

  it('sends a long chat answer as several messages, in order', async () => {
    const w = wire()
    // 线上真发出去过的那一条：120 字，靠空格断句，通篇没有一个标点。
    const long =
      '离职是真的 昨天董事会公告加 8-K 他辞了 CEO 但原因不是跑路 是纽约时报先扒他密友 Alice Huang 被情报界认定中方人员 11号又爆他和下属的婚外情 董事会才逼他走 联合国施压是瞎编的 施压的是国会两党'
    const result = await w.reply.send({ thread, kind: 'conclusion', text: long })
    expect(result.ok).toBe(true)
    expect(w.sent.length).toBeGreaterThan(1)
    for (const sent of w.sent) {
      expect([...(sent.message.text ?? '')].length).toBeLessThanOrEqual(CHAT_CHUNK_CHARS)
    }
    expect(w.sent.map((sent) => sent.message.text).join(' ').replace(/\s+/g, '')).toBe(long.replace(/\s+/g, ''))
  })

  it('preserves a correlated reply as one message and marks progress', async () => {
    const w = wire()
    const correlated = { ...thread, replyToMessageId: 'one' }
    const text = '一句话。'.repeat(40)
    await w.reply.send({ thread: correlated, kind: 'conclusion', text })
    await w.reply.send({ thread: correlated, kind: 'progress', text: 'working' })
    expect(w.sent).toEqual([
      { thread: correlated, message: { text } },
      { thread: correlated, message: { text: 'working', progress: true } },
    ])
  })

  it('does not split a code review, where the paragraphs are the point', async () => {
    const w = wire('github')
    const body = '这次改动把票据的出口补上了。'.repeat(20)
    const review = { ...thread, source: 'github', channel: 'issue', channelId: 'HuanLinOTO/BotTest#1' }
    const result = await w.reply.send({ thread: review, kind: 'conclusion', text: body })
    expect(result.ok).toBe(true)
    expect(w.sent.length).toBe(1)
    expect(w.sent[0]?.message.text).toBe(body)
  })

  it('keeps attachments on the last message, after the words', async () => {
    const w = wire()
    await w.reply.send({ thread, kind: 'conclusion', text: '好'.repeat(400), attachments: ['/tmp/card.png'] })
    expect(w.sent.at(-1)?.message.attachments).toEqual(['/tmp/card.png'])
    expect(w.sent.slice(0, -1).every((sent) => sent.message.attachments === undefined)).toBe(true)
  })
})

describe('splitForChat', () => {
  const wall =
    '离职是真的 昨天董事会公告加 8-K 他辞了 CEO 但原因不是跑路 是纽约时报先扒他密友 Alice Huang 被情报界认定中方人员 11号又爆他和下属的婚外情 董事会才逼他走 联合国施压是瞎编的 施压的是国会两党'

  it('leaves a message that was already short exactly as it was', () => {
    expect(splitForChat('在')).toEqual(['在'])
  })

  it('returns nothing for text that is only whitespace', () => {
    expect(splitForChat('   ')).toEqual([])
  })

  it('breaks the unpunctuated wall into messages under the limit', () => {
    const chunks = splitForChat(wall)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect([...chunk].length).toBeLessThanOrEqual(CHAT_CHUNK_CHARS)
  })

  it('moves the breaks without losing a word', () => {
    const strip = (text: string): string => text.replace(/\s+/g, '')
    expect(strip(splitForChat(wall).join(''))).toBe(strip(wall))
  })

  it('prefers a sentence-ending mark over cutting mid-clause', () => {
    const chunks = splitForChat('第一句在这里结束了。第二句也在这里结束了。第三句补一点把它顶过去', 20)
    expect(chunks[0]).toBe('第一句在这里结束了。')
  })

  it('leaves a long sentence whole rather than cutting through a word', () => {
    // 线上出现过的形状：五十多个字一口气说完，通篇只有逗号甚至没有标点。
    // 这条以前被切成 50 字 + 3 字，「哪个」当场变成「哪」「个」。
    const whole = '查到八家公司在做这个方向其中两家已经拿了B轮一家是阿里的还有一家不太确定要看工商信息才能确认具体是哪个主体'
    expect(splitForChat(whole)).toEqual([whole])
  })

  it('breaks on a comma, and never opens a message with one', () => {
    const run =
      '这个我查了一下，情况大概是这样的，先说结论吧，他们确实在做这件事，但是规模比传闻小很多，两三个人那种，而且还没上线，后面还有几句要说'
    const chunks = splitForChat(run, 30)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.startsWith('，')).toBe(false)
    // 每条都收在一个真正的断点上，而不是数到第三十个字就落刀。
    for (const chunk of chunks.slice(0, -1)) expect(chunk.endsWith('，')).toBe(true)
  })

  it('does not tear a path or an English word in two', () => {
    const run = '我看了下那个报错，是 .nuxt 缓存坏了，删掉 .nuxt 和 node_modules/.cache 重新 build 就行'
    expect(splitForChat(run)).toEqual([run])
  })

  it('cuts a run that has neither punctuation nor a space to break on', () => {
    const chunks = splitForChat('好'.repeat(120), 50)
    expect(chunks).toEqual(['好'.repeat(50), '好'.repeat(50), '好'.repeat(20)])
  })
})
