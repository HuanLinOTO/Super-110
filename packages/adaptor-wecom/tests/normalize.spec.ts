import { describe, expect, it } from 'vitest'
import { addressedTo, normalizeCallback, stripBotMention, type WecomSelf } from '../src/normalize.ts'
import type { WecomMsgCallbackBody } from '../src/wire.ts'

const SELF: WecomSelf = { botId: 'bot-1', name: '十一灵' }
const BOT_NAME = '十一灵'

/** One callback body with the fields a test is not about already filled in. */
function norm(body: Partial<WecomMsgCallbackBody>, botName = BOT_NAME) {
  return normalizeCallback(
    {
      msgid: 'msg-1',
      chattype: 'single',
      msgtype: 'text',
      text: { content: '在吗' },
      from: { userid: 'zhangsan' },
      ...body,
    } as WecomMsgCallbackBody,
    { instance: 'default', self: SELF, botName },
  )
}

describe('a direct chat', () => {
  it('becomes a private thread on the wecom source', () => {
    const event = norm({ chattype: 'single', chatid: 'chat-dm', text: { content: '在吗' } })
    expect(event?.thread).toEqual({
      source: 'wecom',
      instance: 'default',
      channel: 'private',
      channelId: 'chat-dm',
    })
    expect(event?.text).toBe('在吗')
  })

  it('counts as addressed without any mention, because there is nobody else in it', () => {
    expect(norm({ chattype: 'single', text: { content: '在吗' } })?.addressed).toBe(true)
  })

  it('falls back to the sender when the payload carries no chat id', () => {
    const event = norm({ chattype: 'single', chatid: '', from: { userid: 'zhangsan' } })
    expect(event?.thread.channelId).toBe('zhangsan')
  })
})

describe('a group message', () => {
  it('counts as addressed when it names the bot', () => {
    expect(norm({ chattype: 'group', text: { content: '@十一灵 帮我看下' } })?.addressed).toBe(true)
  })

  it('does not count as addressed when it only mentions somebody else', () => {
    expect(norm({ chattype: 'group', text: { content: '@张三 帮我看下' } })?.addressed).toBe(false)
  })

  it('does not count as addressed while no display name is configured', () => {
    // Without the name nothing in a group can be told apart from chatter, and
    // guessing would turn "somebody named a bot" into "somebody talked to this one".
    expect(norm({ chattype: 'group', text: { content: '@十一灵 帮我看下' } }, '')?.addressed).toBe(false)
  })

  it('keeps the group chat id as the thread, because that is what a send addresses', () => {
    const event = norm({ chattype: 'group', chatid: 'chat-group-1' })
    expect(event?.thread.channel).toBe('group')
    expect(event?.thread.channelId).toBe('chat-group-1')
  })

  it('reads a mention inside a mixed run as addressing the bot', () => {
    const event = norm({
      chattype: 'group',
      msgtype: 'mixed',
      text: undefined,
      mixed: { msg_item: [{ msgtype: 'text', text: { content: '@十一灵 看这个' } }] },
    })
    expect(event?.addressed).toBe(true)
  })
})

describe('the text handed to the core', () => {
  it('has the bot own name taken out, because the @ is addressed to it by definition', () => {
    expect(norm({ chattype: 'group', text: { content: '@十一灵 帮我看下这个' } })?.text).toBe('帮我看下这个')
  })

  it('leaves somebody else mention alone, because that is content', () => {
    expect(stripBotMention('@张三 @十一灵 你俩看下', BOT_NAME)).toBe('@张三 你俩看下')
  })

  it('removes nothing when no name is configured', () => {
    expect(stripBotMention('@十一灵 在吗', '')).toBe('@十一灵 在吗')
  })
})

describe('identity', () => {
  it('keys the event by chat and message id, because message ids are per chat', () => {
    const event = norm({ chatid: 'chat-a', msgid: 'msg-1' })
    expect(event?.eventId).toBe('chat-a:msg-1')
    expect(norm({ chatid: 'chat-b', msgid: 'msg-1' })?.eventId).not.toBe(event?.eventId)
  })

  it('gives a redelivered message the same event id, so the core can refuse a second wake', () => {
    const body: Partial<WecomMsgCallbackBody> = { chatid: 'chat-a', msgid: 'msg-1', text: { content: '再来一次' } }
    expect(norm(body)?.eventId).toBe(norm(body)?.eventId)
  })

  it('uses the sender id as the display name, because the protocol carries none', () => {
    expect(norm({ from: { userid: 'zhangsan' } })?.sender).toEqual({ id: 'zhangsan', name: 'zhangsan' })
  })

  it('reports everything as a person, since a callback carries no sender-kind flag', () => {
    expect(norm({ chattype: 'single' })?.origin).toBe('person')
  })
})

describe('attachments', () => {
  it('names a picture and drops the expiring address, which no consumer could open', () => {
    const event = norm({ msgtype: 'image', image: { url: 'https://cos.example/x', aeskey: 'k' } })
    expect(event?.text).toBe('[图片]')
    expect(event?.attachments).toEqual([{ kind: 'image' }])
    expect(event?.attachments[0]?.url).toBeUndefined()
  })

  it('names a file without a name, because the payload carries none', () => {
    const event = norm({ msgtype: 'file', file: { url: 'https://cos.example/y', aeskey: 'k' } })
    expect(event?.text).toBe('[文件]')
    expect(event?.attachments).toEqual([{ kind: 'file' }])
  })

  it('names a video separately from a file', () => {
    const event = norm({ msgtype: 'video', video: { url: 'https://cos.example/z', aeskey: 'k' } })
    expect(event?.text).toBe('[视频]')
    expect(event?.attachments.map((entry) => entry.kind)).toEqual(['video'])
  })

  it('reads a voice note as its transcript, not as audio to fetch', () => {
    const event = norm({ msgtype: 'voice', voice: { content: '把这个页面修一下' } })
    expect(event?.text).toBe('把这个页面修一下')
    expect(event?.attachments).toEqual([])
  })

  it('renders a mixed message in the order it was composed', () => {
    const event = norm({
      msgtype: 'mixed',
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '这个报错' } },
          { msgtype: 'image', image: { url: 'https://cos.example/a', aeskey: 'k' } },
          { msgtype: 'voice', voice: { content: '你能看看吗' } },
        ],
      },
    })
    expect(event?.text).toBe('这个报错 [图片] 你能看看吗')
    expect(event?.attachments.map((entry) => entry.kind)).toEqual(['image'])
  })

  it('names an unknown message kind instead of swallowing it', () => {
    expect(norm({ msgtype: 'voo_doot' })?.text).toBe('[未知: voo_doot]')
  })
})

describe('refusals', () => {
  it('leaves out a message with nothing to answer', () => {
    expect(norm({ msgtype: 'text', text: { content: '   ' } })).toBeUndefined()
  })

  it('leaves out a conversation kind this adapter cannot answer in', () => {
    expect(norm({ chattype: 'chatroom' })).toBeUndefined()
  })

  it('leaves out a message with no platform message id, which has no idempotency key', () => {
    expect(norm({ msgid: '' })).toBeUndefined()
  })

  it('leaves out a message with no sender', () => {
    expect(norm({ from: {} })).toBeUndefined()
  })
})

describe('addressedTo', () => {
  it('reads a group mention from the plain text, the only place it appears', () => {
    expect(addressedTo({ text: { content: '@十一灵 帮忙' } }, BOT_NAME, 'group')).toBe(true)
    expect(addressedTo({ text: { content: '帮忙' } }, BOT_NAME, 'group')).toBe(false)
  })
})
