import { describe, expect, it } from 'vitest'
import { historyEntryOf, normalizeEvent, type FeishuSelf } from '../src/normalize.ts'
import { MockFeishu } from '../src/testing/mock-feishu.ts'

const SELF: FeishuSelf = { openId: 'ou_bot_0001', name: '十一灵' }
const GROUP = 'oc_group_0001'
const ALICE = 'ou_alice'

function norm(payload: ReturnType<MockFeishu['buildMessage']>, extra: { isOwnMessage?: (id: string) => boolean } = {}) {
  return normalizeEvent(payload, { instance: 'default', self: SELF, ...extra })
}

describe('normalizeEvent', () => {
  it('turns a direct message into a private thread on the feishu source', () => {
    const mock = new MockFeishu()
    const event = norm(mock.buildMessage({ chatType: 'p2p', chatId: 'oc_dm_1', text: '在吗' }))
    expect(event).toBeDefined()
    expect(event?.thread).toEqual({ source: 'feishu', instance: 'default', channel: 'private', channelId: 'oc_dm_1' })
    expect(event?.text).toBe('在吗')
    expect(event?.sender).toEqual({ id: ALICE, name: ALICE })
  })

  it('counts a direct message as addressed, because there is nobody else to answer', () => {
    const mock = new MockFeishu()
    expect(norm(mock.buildMessage({ chatType: 'p2p', text: '在吗' }))?.addressed).toBe(true)
  })

  it('does not count ambient group chatter as addressed', () => {
    const mock = new MockFeishu()
    expect(norm(mock.buildMessage({ text: '大家早' }))?.addressed).toBe(false)
  })

  it('recognizes an @ by the bot open_id and puts the real name back in the text', () => {
    const mock = new MockFeishu()
    const event = norm(
      mock.buildMessage({
        text: '@_user_1 这个页面白屏了',
        mentions: [{ key: '@_user_1', id: { open_id: SELF.openId }, name: '十一灵' }],
      }),
    )
    expect(event?.addressed).toBe(true)
    expect(event?.text).toBe('@十一灵 这个页面白屏了')
  })

  it('ignores an @ aimed at somebody else', () => {
    const mock = new MockFeishu()
    const event = norm(
      mock.buildMessage({
        text: '@_user_1 你看下',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone_else' }, name: '别人' }],
      }),
    )
    expect(event?.addressed).toBe(false)
  })

  it('counts quoting one of its own messages as addressing the bot', () => {
    const mock = new MockFeishu()
    const payload = mock.buildMessage({ text: '这个呢', parentId: 'om_sent_1' })
    expect(norm(payload, { isOwnMessage: (id) => id === 'om_sent_1' })?.addressed).toBe(true)
    expect(norm(payload, { isOwnMessage: () => false })?.addressed).toBe(false)
    expect(norm(payload)?.addressed).toBe(false)
  })

  it('keeps the quoted id so the core can resolve it later', () => {
    const mock = new MockFeishu()
    const event = norm(mock.buildMessage({ text: '这个呢', parentId: 'om_earlier' }))
    expect(event?.replyTo).toBe('om_earlier')
  })

  it('marks another app as a bot, so the core can refuse to answer it', () => {
    const mock = new MockFeishu()
    const event = norm(mock.buildMessage({ senderType: 'app', text: 'beep' }))
    expect(event?.origin).toBe('bot')
  })

  it('marks a person as a person', () => {
    const mock = new MockFeishu()
    expect(norm(mock.buildMessage({ text: 'hi' }))?.origin).toBe('person')
  })

  it('keys the event by the platform message id, so a replay repeats the same id', () => {
    const mock = new MockFeishu()
    const payload = mock.buildMessage({ messageId: 'om_fixed', text: '重复投递' })
    expect(norm(payload)?.eventId).toBe('om_fixed')
    expect(norm(payload)?.eventId).toBe(norm(payload)?.eventId)
  })

  it('treats a topic group as a group, because a worker still answers the whole chat', () => {
    const mock = new MockFeishu()
    const event = norm(mock.buildMessage({ chatType: 'topic', chatId: 'oc_topic_1', text: 'hi' }))
    expect(event?.thread.channel).toBe('group')
    expect(event?.thread.channelId).toBe('oc_topic_1')
  })

  it('leaves out an event type that is not a request', () => {
    const mock = new MockFeishu()
    expect(norm(mock.buildOtherEvent('im.chat.updated_v1'))).toBeUndefined()
  })

  it('leaves out a message with no content: waking a model to say nothing costs a turn', () => {
    const mock = new MockFeishu()
    expect(norm(mock.buildMessage({ text: '' }))).toBeUndefined()
    expect(norm(mock.buildMessage({ messageType: 'system', content: {} }))).toBeUndefined()
  })

  it('leaves out a push whose sender carries no id', () => {
    const mock = new MockFeishu()
    const payload = mock.buildMessage({ text: 'hi' })
    if (payload.event !== undefined) {
      ;(payload.event as { sender?: unknown }).sender = { sender_id: {}, sender_type: 'user' }
    }
    expect(norm(payload)).toBeUndefined()
  })
})

describe('flattening attachments', () => {
  it('reports a picture as a placeholder and an attachment with no address', () => {
    const mock = new MockFeishu()
    const event = norm(mock.buildMessage({ messageType: 'image', content: { image_key: 'img_v2_x' } }))
    expect(event?.text).toBe('[图片]')
    expect(event?.attachments).toEqual([{ kind: 'image' }])
    expect(event?.attachments[0]?.url).toBeUndefined()
    expect(event?.attachments[0]?.path).toBeUndefined()
  })

  it('names a document, because its name is what the request is about', () => {
    const mock = new MockFeishu()
    const event = norm(mock.buildMessage({ messageType: 'file', content: { file_key: 'k', file_name: '报告.pdf' } }))
    expect(event?.text).toBe('[文件: 报告.pdf]')
    expect(event?.attachments).toEqual([{ kind: 'file', name: '报告.pdf' }])
  })

  it('reports voice and video separately from a document', () => {
    const mock = new MockFeishu()
    const voice = norm(mock.buildMessage({ messageType: 'audio', content: { file_key: 'a' } }))
    const video = norm(mock.buildMessage({ messageType: 'media', content: { file_key: 'm', file_name: 'clip.mp4' } }))
    expect(voice?.text).toBe('[语音]')
    expect(voice?.attachments.map((entry) => entry.kind)).toEqual(['audio'])
    expect(video?.text).toBe('[视频]')
    expect(video?.attachments.map((entry) => entry.kind)).toEqual(['video'])
  })

  it('expands a rich-text post into readable lines instead of one placeholder', () => {
    const mock = new MockFeishu()
    const event = norm(
      mock.buildMessage({
        messageType: 'post',
        content: {
          title: '报错截图',
          content: [
            [{ tag: 'text', text: '这个报错' }, { tag: 'img', image_key: 'img_v2_y' }],
            [{ tag: 'at', user_id: '@_user_1', user_name: '某甲' }, { tag: 'text', text: ' 你看下' }],
          ],
        },
      }),
    )
    expect(event?.text).toBe(['报错截图', '这个报错[图片]', '@某甲 你看下'].join('\n'))
    expect(event?.attachments.map((entry) => entry.kind)).toEqual(['image'])
  })

  it('names an unknown message type instead of swallowing it', () => {
    const mock = new MockFeishu()
    const event = norm(mock.buildMessage({ messageType: 'voo_doot', content: {} }))
    expect(event?.text).toBe('[未支持的消息类型: voo_doot]')
  })
})

describe('historyEntryOf', () => {
  it('flattens a read-back message into the shape the core reads', () => {
    const entry = historyEntryOf({
      message_id: 'om_42',
      chat_id: GROUP,
      msg_type: 'text',
      create_time: '1700000000000',
      sender: { id: ALICE, id_type: 'open_id', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '页面白屏了' }) },
    })
    expect(entry).toEqual({
      id: 'om_42',
      at: 1_700_000_000_000,
      sender: { id: ALICE, name: ALICE },
      text: '页面白屏了',
      attachments: [],
    })
  })
})
