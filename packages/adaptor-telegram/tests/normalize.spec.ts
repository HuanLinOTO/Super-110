import { describe, expect, it } from 'vitest'
import { historyEntryOf, normalizeUpdate, type TelegramSelf } from '../src/normalize.ts'
import type { TelegramEntity, TelegramUpdate } from '../src/wire.ts'

const self: TelegramSelf = { id: '7000000001', username: 'super110_bot', name: '@super110_bot' }
const GROUP = -1001234567890
const ALICE = 3509949348

function update(message: Record<string, unknown>): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 11,
      chat: { id: GROUP, type: 'supergroup', title: 'sharepoint' },
      date: 1_700_000_000,
      from: { id: ALICE, is_bot: false, first_name: '某甲' },
      ...message,
    },
  } as TelegramUpdate
}

/** An entity covering a slice of the text, the way the API reports one. */
function entityOf(text: string, needle: string, extra: Partial<TelegramEntity> = {}): TelegramEntity {
  return { offset: text.indexOf(needle), length: needle.length, type: 'mention', ...extra }
}

describe('normalizeUpdate', () => {
  it('turns a private message into a private thread on the telegram source', () => {
    const event = normalizeUpdate(
      update({ chat: { id: ALICE, type: 'private' }, text: '在吗' }),
      { instance: 'default', self },
    )
    expect(event).toBeDefined()
    expect(event?.thread).toEqual({ source: 'telegram', instance: 'default', channel: 'private', channelId: String(ALICE) })
    expect(event?.text).toBe('在吗')
    expect(event?.sender).toEqual({ id: String(ALICE), name: '某甲' })
  })

  it('names the group so a worker can say where it is working', () => {
    const event = normalizeUpdate(update({ text: 'hi' }), { instance: 'default', self })
    expect(event?.thread.channel).toBe('group')
    expect(event?.thread.channelName).toBe('sharepoint')
  })

  it('counts a private message as addressed, because there is nobody else to answer', () => {
    const event = normalizeUpdate(update({ chat: { id: ALICE, type: 'private' } }), { instance: 'default', self })
    expect(event?.addressed).toBe(true)
  })

  it('does not count ambient group chatter as addressed', () => {
    const event = normalizeUpdate(update({ text: '大家早' }), { instance: 'default', self })
    expect(event?.addressed).toBe(false)
  })

  it('recognizes an @ by username', () => {
    const text = '@super110_bot 在吗'
    const event = normalizeUpdate(update({ text, entities: [entityOf(text, '@super110_bot')] }), { instance: 'default', self })
    expect(event?.addressed).toBe(true)
  })

  it('ignores an @ aimed at somebody else', () => {
    const text = '@someone_else 在吗'
    const event = normalizeUpdate(update({ text, entities: [entityOf(text, '@someone_else')] }), { instance: 'default', self })
    expect(event?.addressed).toBe(false)
  })

  it('recognizes a mention of a user who has no username', () => {
    const text = '你来说说'
    const entities: TelegramEntity[] = [
      { type: 'text_mention', offset: 0, length: 3, user: { id: 7000000001, is_bot: true, first_name: 'Super' } },
    ]
    const event = normalizeUpdate(update({ text, entities }), { instance: 'default', self })
    expect(event?.addressed).toBe(true)
  })

  it('recognizes a command aimed at this bot but not a bare one', () => {
    const aimed = '/start@super110_bot'
    const bare = '/start'
    expect(
      normalizeUpdate(update({ text: aimed, entities: [entityOf(aimed, aimed, { type: 'bot_command' })] }), { instance: 'default', self })?.addressed,
    ).toBe(true)
    expect(
      normalizeUpdate(update({ text: bare, entities: [entityOf(bare, bare, { type: 'bot_command' })] }), { instance: 'default', self })?.addressed,
    ).toBe(false)
  })

  it('counts quoting one of the bot\'s own messages as addressing it', () => {
    const event = normalizeUpdate(
      update({ text: '这个呢', reply_to_message: { message_id: 9, from: { id: 7000000001, is_bot: true, first_name: 'Super' }, chat: { id: GROUP, type: 'supergroup' }, date: 1 } }),
      { instance: 'default', self },
    )
    expect(event?.addressed).toBe(true)
    expect(event?.replyTo).toBe('9')
  })

  it('does not count quoting somebody else as addressing the bot', () => {
    const event = normalizeUpdate(
      update({ text: '你看', reply_to_message: { message_id: 9, from: { id: ALICE, is_bot: false, first_name: '某甲' }, chat: { id: GROUP, type: 'supergroup' }, date: 1 } }),
      { instance: 'default', self },
    )
    expect(event?.addressed).toBe(false)
    expect(event?.replyTo).toBe('9')
  })

  it('marks another bot as a bot, so the core can refuse to answer it', () => {
    const event = normalizeUpdate(
      update({ from: { id: 999, is_bot: true, first_name: 'Other' }, text: 'beep' }),
      { instance: 'default', self },
    )
    expect(event?.origin).toBe('bot')
  })

  it('keys the event by chat and message, because message ids are per chat', () => {
    const first = normalizeUpdate(update({ message_id: 11 }), { instance: 'default', self })
    const second = normalizeUpdate(
      update({ message_id: 11, chat: { id: -1009999, type: 'supergroup', title: '别的群' } }),
      { instance: 'default', self },
    )
    expect(first?.eventId).toBe(String(GROUP) + ':11')
    expect(second?.eventId).not.toBe(first?.eventId)
  })

  it('leaves out a channel post: nobody asked anything there', () => {
    const channel: TelegramUpdate = {
      update_id: 3,
      message: {
        message_id: 1,
        chat: { id: -1007777, type: 'channel', title: '公告' },
        date: 1_700_000_000,
        text: '版本发布',
      },
    }
    expect(normalizeUpdate(channel, { instance: 'default', self })).toBeUndefined()
  })

  it('leaves out an edited message: it is the same words said again', () => {
    const edited = update({ text: '改过的' })
    expect(normalizeUpdate({ update_id: 4, edited_message: edited.message }, { instance: 'default', self })).toBeUndefined()
  })
})

describe('flattening attachments', () => {
  it('reports a picture as a placeholder and a size, never a token-bearing url', () => {
    const event = normalizeUpdate(
      update({ photo: [{ file_id: 'small', width: 90, height: 90 }, { file_id: 'big', width: 800, height: 600, file_size: 40_000 }] }),
      { instance: 'default', self },
    )
    expect(event?.text).toContain('[图片]')
    expect(event?.attachments).toEqual([{ kind: 'image', bytes: 40_000 }])
    expect(event?.attachments[0]?.url).toBeUndefined()
  })

  it('keeps the caption as text and still reports the picture', () => {
    const event = normalizeUpdate(
      update({ caption: '这个报错', photo: [{ file_id: 'p', width: 10, height: 10 }] }),
      { instance: 'default', self },
    )
    expect(event?.text).toBe('这个报错 [图片]')
    expect(event?.attachments).toHaveLength(1)
  })

  it('names a document, because its name is what the request is about', () => {
    const event = normalizeUpdate(
      update({ document: { file_id: 'd', file_name: '报告.pdf', mime_type: 'application/pdf', file_size: 900 } }),
      { instance: 'default', self },
    )
    expect(event?.text).toBe('[文件: 报告.pdf]')
    expect(event?.attachments).toEqual([{ kind: 'file', name: '报告.pdf', mediaType: 'application/pdf', bytes: 900 }])
  })

  it('reports voice and video separately from a document', () => {
    const event = normalizeUpdate(
      update({ voice: { file_id: 'v', duration: 3 }, video: { file_id: 'm', file_name: 'clip.mp4' } }),
      { instance: 'default', self },
    )
    expect(event?.text).toBe('[语音] [视频]')
    expect(event?.attachments.map((entry) => entry.kind)).toEqual(['audio', 'video'])
  })
})

describe('historyEntryOf', () => {
  it('flattens a quoted message into the shape the core reads', () => {
    const entry = historyEntryOf({
      message_id: 42,
      from: { id: ALICE, is_bot: false, first_name: '某甲', last_name: '甲' },
      chat: { id: GROUP, type: 'supergroup' },
      date: 1_700_000_000,
      text: '页面白屏了',
    })
    expect(entry).toEqual({
      id: '42',
      at: 1_700_000_000_000,
      sender: { id: String(ALICE), name: '某甲 甲' },
      text: '页面白屏了',
      attachments: [],
    })
  })
})
