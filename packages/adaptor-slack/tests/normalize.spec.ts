import { describe, expect, it } from 'vitest'
import {
  addressedTo,
  atOf,
  channelKindOf,
  flattenText,
  historyEntryOf,
  isBotMessage,
  normalizeEvent,
  type SlackSelf,
} from '../src/normalize.ts'
import type { SlackMessageEvent } from '../src/wire.ts'

const self: SlackSelf = { id: 'U0BOT', botId: 'B0BOT', name: '@super110' }
const GROUP = 'C0GROUP'
const ALICE = 'U0ALICE'
const DM = 'D0ALICE'

/** An ordinary message, overriding only the part a variant really changes. */
function event(over: Partial<SlackMessageEvent> = {}): SlackMessageEvent {
  return {
    type: 'message',
    channel: GROUP,
    channel_type: 'channel',
    user: ALICE,
    ts: '1700000000.000100',
    text: '大家好',
    ...over,
  }
}

describe('normalizeEvent', () => {
  it('turns a channel message into a slack group thread', () => {
    const normalized = normalizeEvent(event(), { instance: 'default', self })
    expect(normalized?.thread).toEqual({
      source: 'slack',
      instance: 'default',
      channel: 'group',
      channelId: GROUP,
    })
    expect(normalized?.text).toBe('大家好')
    expect(normalized?.sender).toEqual({ id: ALICE, name: ALICE })
    expect(normalized?.origin).toBe('person')
    expect(normalized?.addressed).toBe(false)
  })

  it('a DM is a private thread, and counts as addressed by nature', () => {
    const normalized = normalizeEvent(
      event({ channel: DM, channel_type: 'im', text: '在吗' }),
      { instance: 'default', self },
    )
    expect(normalized?.thread.channel).toBe('private')
    expect(normalized?.addressed).toBe(true)
  })

  it('falls back to the id prefix when channel_type is absent, and guesses conservatively', () => {
    expect(channelKindOf(event({ channel: DM, channel_type: undefined }))).toBe('private')
    expect(channelKindOf(event({ channel: GROUP, channel_type: undefined }))).toBe('group')
    // A private channel and a group DM both count as a group: better to demand an @
    // than to let a group message through as if it were a DM.
    expect(channelKindOf(event({ channel: 'G0PRIVATE' }))).toBe('group')
    expect(channelKindOf(event({ channel: 'G0MPIM', channel_type: 'mpim' }))).toBe('group')
  })

  it('recognizes an @ in a channel by its <@U…> mention', () => {
    const normalized = normalizeEvent(event({ text: '<@U0BOT> 这个页面白屏了' }), { instance: 'default', self })
    expect(normalized?.addressed).toBe(true)
    expect(normalized?.text).toBe('@U0BOT 这个页面白屏了')
  })

  it('an app_mention event counts as addressed even without angle brackets in the text', () => {
    const normalized = normalizeEvent(event({ type: 'app_mention', text: '在吗' }), { instance: 'default', self })
    expect(normalized?.addressed).toBe(true)
  })

  it('marks a bot message as bot: answering it is two bots talking to each other', () => {
    expect(normalizeEvent(event({ user: undefined, bot_id: 'B0OTHER' }), { instance: 'default', self })?.origin).toBe('bot')
    expect(normalizeEvent(event({ user: self.id }), { instance: 'default', self })?.origin).toBe('bot')
    expect(normalizeEvent(event({ subtype: 'bot_message', user: undefined, bot_id: 'B0X' }), { instance: 'default', self })?.origin).toBe('bot')
    expect(isBotMessage(event({ app_id: 'A0X' }), self)).toBe(true)
    expect(isBotMessage(event(), self)).toBe(false)
  })

  it('subtypes like edited, deleted and joined do not produce a wake-up', () => {
    for (const subtype of ['message_changed', 'message_deleted', 'channel_join', 'channel_leave']) {
      expect(normalizeEvent(event({ subtype }), { instance: 'default', self })).toBeUndefined()
    }
    // Really sending a file, or posting the same sentence into both a thread and the
    // channel, is still a sentence.
    expect(normalizeEvent(event({ subtype: 'file_share' }), { instance: 'default', self })).toBeDefined()
    expect(normalizeEvent(event({ subtype: 'thread_broadcast' }), { instance: 'default', self })).toBeDefined()
  })

  it('an empty message has nothing to answer, so it is not reported', () => {
    expect(normalizeEvent(event({ text: '' }), { instance: 'default', self })).toBeUndefined()
    expect(normalizeEvent(event({ text: '   ' }), { instance: 'default', self })).toBeUndefined()
    // A message that is only a file still carries something.
    expect(normalizeEvent(event({ text: '', files: [{ name: 'a.png', mimetype: 'image/png', size: 10 }] }), {
      instance: 'default',
      self,
    })).toBeDefined()
  })

  it('flattens files into placeholders and attachments, with no address that spends a token', () => {
    const normalized = normalizeEvent(
      event({
        text: '<@U0BOT> 看这个',
        files: [
          { name: '白屏.png', mimetype: 'image/png', size: 2048 },
          { name: '日志.txt', mimetype: 'text/plain', size: 99 },
        ],
      }),
      { instance: 'default', self },
    )
    expect(normalized?.text).toBe('@U0BOT 看这个 [图片: 白屏.png] [文件: 日志.txt]')
    expect(normalized?.attachments).toEqual([
      { kind: 'image', name: '白屏.png', mediaType: 'image/png', bytes: 2048 },
      { kind: 'file', name: '日志.txt', mediaType: 'text/plain', bytes: 99 },
    ])
    for (const attachment of normalized?.attachments ?? []) expect(attachment.url).toBeUndefined()
  })

  it('records the thread root as the quote, and a root message has none', () => {
    const reply = normalizeEvent(
      event({ ts: '1700000002.000200', thread_ts: '1700000000.000100', text: '这个呢' }),
      { instance: 'default', self },
    )
    expect(reply?.replyTo).toBe('1700000000.000100')
    const root = normalizeEvent(event({ ts: '1700000000.000100', thread_ts: '1700000000.000100' }), {
      instance: 'default',
      self,
    })
    expect(root?.replyTo).toBeUndefined()
  })

  it('the idempotency key is channel plus ts: two event types for one message must agree', () => {
    const asMessage = normalizeEvent(event({ text: '<@U0BOT> 在吗' }), { instance: 'default', self })
    const asMention = normalizeEvent(event({ type: 'app_mention', text: '<@U0BOT> 在吗' }), {
      instance: 'default',
      self,
    })
    expect(asMessage?.eventId).toBe(GROUP + ':1700000000.000100')
    expect(asMention?.eventId).toBe(asMessage?.eventId)
  })
})

describe('flattenText', () => {
  it('flattens Slack control strings into plain words', () => {
    expect(flattenText('<@U0ALICE> 你看')).toBe('@U0ALICE 你看')
    expect(flattenText('<@U0ALICE|alice> 你看')).toBe('@alice 你看')
    expect(flattenText('去 <#C0GROUP|general> 说')).toBe('去 #general 说')
    expect(flattenText('<!here> 开会')).toBe('@here 开会')
    expect(flattenText('看 <https://example.com|这个>')).toBe('看 这个')
    expect(flattenText('a &amp; b &lt;c&gt;')).toBe('a & b <c>')
  })
})

describe('historyEntryOf', () => {
  it('converts ts from seconds.micro to millis, keeping text and attachments', () => {
    const entry = historyEntryOf(
      event({ ts: '1700000000.000100', text: '前一句', files: [{ name: '图.png', mimetype: 'image/png' }] }),
    )
    expect(entry.id).toBe('1700000000.000100')
    // Slack's ts is microsecond-precise; this converts to millis, so those digits are dropped.
    expect(entry.at).toBe(1_700_000_000_000)
    expect(entry.sender).toEqual({ id: ALICE, name: ALICE })
    expect(entry.text).toBe('前一句 [图片: 图.png]')
    expect(entry.attachments).toHaveLength(1)
  })

  it('an unparseable ts becomes 0 rather than NaN', () => {
    expect(atOf('nonsense')).toBe(0)
    expect(atOf(undefined)).toBe(0)
  })
})

describe('addressedTo', () => {
  it('when the bot has no id, nothing counts as calling it', () => {
    expect(addressedTo(event({ text: '<@U0BOT> hi' }), { id: '', botId: '', name: '' })).toBe(false)
  })
})
