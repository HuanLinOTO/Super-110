import { describe, expect, it } from 'vitest'
import { historyEntryOf, normalizeMessage, type DiscordSelf } from '../src/normalize.ts'
import type { DiscordMessage } from '../src/wire.ts'

const SELF: DiscordSelf = { id: '700000000000000001', name: 'super110_bot' }
const GUILD = 'guild-1'
const CHANNEL = '900000000000000111'
const ALICE = '350994934800000001'

function message(overrides: Partial<DiscordMessage> = {}): DiscordMessage {
  return {
    id: '100000000000000001',
    channel_id: CHANNEL,
    guild_id: GUILD,
    author: { id: ALICE, username: 'alice', global_name: '某甲' },
    timestamp: '2026-01-02T03:04:05.000Z',
    content: 'hi',
    type: 0,
    channel: { id: CHANNEL, type: 0, name: 'general', guild_id: GUILD },
    guild: { id: GUILD, name: 'sharepoint' },
    ...overrides,
  }
}

/** A DM has no guild, so it cannot use the defaults message() provides. */
function directMessage(overrides: Partial<DiscordMessage> = {}): DiscordMessage {
  return {
    id: '200000000000000001',
    channel_id: 'dm-1',
    author: { id: ALICE, username: 'alice', global_name: '某甲' },
    timestamp: '2026-01-02T03:04:05.000Z',
    content: '在吗',
    type: 0,
    channel: { id: 'dm-1', type: 1 },
    ...overrides,
  }
}

function options(extra: { wasSentByUs?: (id: string) => boolean } = {}) {
  return { instance: 'default', self: SELF, ...extra }
}

describe('normalizeMessage', () => {
  it('turns a guild channel message into a group thread on the discord source', () => {
    const event = normalizeMessage(message(), options())
    expect(event?.thread).toEqual({
      source: 'discord',
      instance: 'default',
      channel: 'group',
      channelId: CHANNEL,
      channelName: 'sharepoint / #general',
    })
    expect(event?.sender).toEqual({ id: ALICE, name: '某甲' })
    expect(event?.text).toBe('hi')
  })

  it('counts a DM as private and leaves it without a channel name', () => {
    const event = normalizeMessage(directMessage(), options())
    expect(event?.thread.channel).toBe('private')
    expect(event?.thread.channelId).toBe('dm-1')
    expect('channelName' in (event?.thread ?? {})).toBe(false)
  })

  it('counts a group DM as private too, because it is not a guild channel', () => {
    const event = normalizeMessage(message({ channel: { id: 'gdm-1', type: 3 }, channel_id: 'gdm-1' }), options())
    expect(event?.thread.channel).toBe('private')
  })

  it('counts every DM message as addressed, because there is nobody else there', () => {
    const event = normalizeMessage(directMessage(), options())
    expect(event?.addressed).toBe(true)
  })

  it('does not count ambient group chatter as addressed', () => {
    expect(normalizeMessage(message({ content: '大家早' }), options())?.addressed).toBe(false)
  })

  it('counts an @ of the bot as addressed', () => {
    const event = normalizeMessage(
      message({ content: '<@700000000000000001> 在吗', mentions: [{ id: SELF.id, username: 'super110_bot' }] }),
      options(),
    )
    expect(event?.addressed).toBe(true)
    expect(event?.text).toBe('@super110_bot 在吗')
  })

  it('does not count an @ of somebody else as addressed', () => {
    const event = normalizeMessage(
      message({ content: '<@999> 在吗', mentions: [{ id: '999', username: 'someone' }] }),
      options(),
    )
    expect(event?.addressed).toBe(false)
    expect(event?.text).toBe('@someone 在吗')
  })

  it('counts a reply to the bot as addressed and keeps the quoted id', () => {
    const event = normalizeMessage(
      message({
        content: '这个呢',
        message_reference: { message_id: '555' },
        referenced_message: {
          id: '555',
          channel_id: CHANNEL,
          author: { id: SELF.id, username: 'super110_bot', bot: true },
          timestamp: '2026-01-02T03:00:00.000Z',
          content: '上次的结论',
          type: 0,
        },
      }),
      options(),
    )
    expect(event?.addressed).toBe(true)
    expect(event?.replyTo).toBe('555')
  })

  it('does not count a reply to somebody else as addressed but still records the quote', () => {
    const event = normalizeMessage(
      message({
        content: '你看',
        message_reference: { message_id: '556' },
        referenced_message: {
          id: '556',
          channel_id: CHANNEL,
          author: { id: ALICE, username: 'alice' },
          timestamp: '2026-01-02T03:00:00.000Z',
          content: '别人的话',
          type: 0,
        },
      }),
      options(),
    )
    expect(event?.addressed).toBe(false)
    expect(event?.replyTo).toBe('556')
  })

  it('recognizes a reply to a deleted message from the ids this process sent', () => {
    const deleted = message({ content: '重做一遍', message_reference: { message_id: '777' } })
    expect(normalizeMessage(deleted, options())?.addressed).toBe(false)
    expect(normalizeMessage(deleted, options({ wasSentByUs: (id) => id === '777' }))?.addressed).toBe(true)
  })

  it('marks another bot as bot so the core refuses to answer it', () => {
    const event = normalizeMessage(message({ author: { id: '999', username: 'other', bot: true } }), options())
    expect(event?.origin).toBe('bot')
  })

  it('marks a webhook message as bot, since author.bot is not always set but a machine sent it', () => {
    const event = normalizeMessage(message({ webhook_id: 'webhook-1' }), options())
    expect(event?.origin).toBe('bot')
  })

  it('marks a message from a person as person', () => {
    expect(normalizeMessage(message(), options())?.origin).toBe('person')
  })

  it('keys the event by the message snowflake itself', () => {
    expect(normalizeMessage(message({ id: '1234567890123456789' }), options())?.eventId).toBe('1234567890123456789')
  })

  it('drops a system message, because a join or a pin is nobody speaking', () => {
    expect(normalizeMessage(message({ type: 7, content: '' }), options())).toBeUndefined()
  })

  it('drops a channel it cannot speak in: voice room, category, forum container', () => {
    for (const type of [2, 4, 13, 15]) {
      expect(normalizeMessage(message({ channel: { id: CHANNEL, type } }), options())).toBeUndefined()
    }
  })

  it('drops a message with neither prose nor attachments', () => {
    expect(normalizeMessage(message({ content: '   ' }), options())).toBeUndefined()
  })

  it('counts the first message of a thread as somebody speaking', () => {
    const event = normalizeMessage(message({ type: 21, channel: { id: CHANNEL, type: 11, name: 'bug' } }), options())
    expect(event?.thread.channel).toBe('group')
    expect(event?.thread.channelName).toBe('sharepoint / #bug')
  })
})

describe('attachments and placeholders', () => {
  it('reports a screenshot as [图片] and keeps its CDN address', () => {
    const event = normalizeMessage(
      message({
        content: '这个报错',
        attachments: [
          { id: 'a1', filename: 'shot.png', content_type: 'image/png', size: 40_000, url: 'https://cdn.discordapp.com/a1' },
        ],
      }),
      options(),
    )
    expect(event?.text).toBe('这个报错 [图片]')
    expect(event?.attachments).toEqual([
      { kind: 'image', url: 'https://cdn.discordapp.com/a1', name: 'shot.png', mediaType: 'image/png', bytes: 40_000 },
    ])
  })

  it('names a document, because the request is about that name', () => {
    const event = normalizeMessage(
      message({ content: '', attachments: [{ id: 'a2', filename: '报告.pdf', size: 900, url: 'https://cdn/x' }] }),
      options(),
    )
    expect(event?.text).toBe('[文件: 报告.pdf]')
    expect(event?.attachments[0]?.kind).toBe('file')
  })

  it('names stickers and embeds, whose words would otherwise never appear', () => {
    const event = normalizeMessage(
      message({ content: '看这个', sticker_items: [{ id: 's1', name: '点赞' }], embeds: [{ title: '日报' }] }),
      options(),
    )
    expect(event?.text).toBe('看这个 [贴纸: 点赞] [嵌入: 日报]')
  })
})

describe('historyEntryOf', () => {
  it('flattens a re-read message into the entry the core reads', () => {
    const entry = historyEntryOf(
      message({ id: '42', content: '页面白屏了', author: { id: ALICE, username: 'alice', global_name: '某甲' } }),
      options(),
    )
    expect(entry).toEqual({
      id: '42',
      at: Date.parse('2026-01-02T03:04:05.000Z'),
      sender: { id: ALICE, name: '某甲' },
      text: '页面白屏了',
      attachments: [],
    })
  })
})

describe('the real MESSAGE_CREATE shape, without channel objects', () => {
  it('decides a guild channel from guild_id alone when no channel object came along', () => {
    const bare: DiscordMessage = {
      id: '300000000000000001',
      channel_id: '900000000000000222',
      guild_id: 'guild-1',
      author: { id: ALICE, username: 'alice' },
      timestamp: '2026-01-02T03:04:05.000Z',
      content: '大家早',
      type: 0,
    }
    const event = normalizeMessage(bare, options())
    expect(event?.thread.channel).toBe('group')
    expect(event?.thread.channelId).toBe('900000000000000222')
    // The name arrives only once the source learns it from CHANNEL_CREATE / GUILD_CREATE; absent is honest.
    expect('channelName' in (event?.thread ?? {})).toBe(false)
  })

  it('decides private when there is neither a channel object nor a guild_id', () => {
    const bare: DiscordMessage = {
      id: '300000000000000002',
      channel_id: 'dm-9',
      author: { id: ALICE, username: 'alice' },
      timestamp: '2026-01-02T03:04:05.000Z',
      content: '在吗',
      type: 0,
    }
    expect(normalizeMessage(bare, options())?.thread.channel).toBe('private')
  })
})
