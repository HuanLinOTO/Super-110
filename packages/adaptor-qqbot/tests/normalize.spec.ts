import { describe, expect, it } from 'vitest'
import { normalizeDispatch, senderIdOf, type QqbotSelf } from '../src/normalize.ts'
import type { QqbotMessage } from '../src/wire.ts'

const self: QqbotSelf = { id: '6158788878435714165', name: 'super110' }
const GROUP = 'GROUP_OPENID_1'
const MEMBER = 'MEMBER_OPENID_9'
const USER = 'USER_OPENID_7'

function options(instance = 'default') {
  return { instance, self }
}

function message(fields: Partial<QqbotMessage> = {}): QqbotMessage {
  return { id: 'MSG_1', content: '在吗', timestamp: '2026-05-01T10:00:00.000Z', ...fields }
}

describe('group @-messages', () => {
  it('becomes a group thread keyed by the group OpenID, already addressed', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({ group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER, username: '某甲' } }),
      options(),
    )
    expect(event?.thread).toEqual({ source: 'qqbot', instance: 'default', channel: 'group', channelId: GROUP })
    expect(event?.addressed).toBe(true)
    expect(event?.text).toBe('在吗')
  })

  it('names the sender by display name but identifies them by member OpenID', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({ group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER, username: '某甲' } }),
      options(),
    )
    expect(event?.sender).toEqual({ id: MEMBER, name: '某甲' })
  })

  it('keeps a group member and a private correspondent apart even when the author id matches', () => {
    const group = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({ group_openid: GROUP, author: { id: 'SHARED', member_openid: MEMBER } }),
      options(),
    )
    const c2c = normalizeDispatch('C2C_MESSAGE_CREATE', message({ author: { id: 'SHARED', user_openid: USER } }), options())
    expect(group?.sender.id).toBe(MEMBER)
    expect(c2c?.sender.id).toBe(USER)
  })

  it('reports the group id as the thread name, because the platform sends no group name', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({ group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER } }),
      options(),
    )
    expect(event?.thread.channelName).toBeUndefined()
  })
})

describe('single-chat messages', () => {
  it('becomes a private thread keyed by the user OpenID, addressed without an @', () => {
    const event = normalizeDispatch('C2C_MESSAGE_CREATE', message({ author: { id: USER, user_openid: USER } }), options('work'))
    expect(event?.thread).toEqual({ source: 'qqbot', instance: 'work', channel: 'private', channelId: USER })
    expect(event?.addressed).toBe(true)
  })
})

describe('guild channel messages', () => {
  it('becomes a group thread keyed by the channel id, and is addressed by definition', () => {
    const event = normalizeDispatch(
      'AT_MESSAGE_CREATE',
      message({ channel_id: 'CHANNEL_1', author: { id: 'AUTHOR_1', username: '某乙' } }),
      options(),
    )
    expect(event?.thread).toEqual({ source: 'qqbot', instance: 'default', channel: 'group', channelId: 'CHANNEL_1' })
    expect(event?.addressed).toBe(true)
  })

  it('treats a full-message-mode event as ambient, because nothing addressed the bot', () => {
    const group = normalizeDispatch(
      'GROUP_MESSAGE_CREATE',
      message({ group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER } }),
      options(),
    )
    const channel = normalizeDispatch(
      'MESSAGE_CREATE',
      message({ channel_id: 'CHANNEL_1', author: { id: 'AUTHOR_1' } }),
      options(),
    )
    expect(group?.addressed).toBe(false)
    expect(channel?.addressed).toBe(false)
  })
})

describe('identity and provenance', () => {
  it('marks another bot as a bot, so the core can refuse to answer it', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({ group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER, bot: true } }),
      options(),
    )
    expect(event?.origin).toBe('bot')
  })

  it('marks a person as a person', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({ group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER } }),
      options(),
    )
    expect(event?.origin).toBe('person')
  })

  it('falls back through user OpenID, then author id, when the scene specific one is missing', () => {
    expect(senderIdOf({ user_openid: USER, id: 'SHARED' })).toBe(USER)
    expect(senderIdOf({ id: 'SHARED' })).toBe('SHARED')
    expect(senderIdOf(undefined)).toBe('')
  })
})

describe('idempotency', () => {
  it('keys the event by the platform message id, so a redelivery after a resume is the same event', () => {
    const data = message({ group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER } })
    const first = normalizeDispatch('GROUP_AT_MESSAGE_CREATE', data, options())
    const replay = normalizeDispatch('GROUP_AT_MESSAGE_CREATE', data, options())
    expect(first?.eventId).toBe('MSG_1')
    expect(replay?.eventId).toBe(first?.eventId)
  })

  it('refuses a message with no id, because there would be no way to be idempotent', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({ id: undefined, group_openid: GROUP, author: { id: MEMBER, member_openid: MEMBER } }),
      options(),
    )
    expect(event).toBeUndefined()
  })
})

describe('events this adapter does not turn into triggers', () => {
  it('ignores everything that is not a message', () => {
    expect(normalizeDispatch('GROUP_ADD_ROBOT', { group_openid: GROUP }, options())).toBeUndefined()
    expect(normalizeDispatch('READY', { session_id: 's' }, options())).toBeUndefined()
    expect(normalizeDispatch('GROUP_AT_MESSAGE_CREATE', 'not an object', options())).toBeUndefined()
  })

  it('ignores a message with no conversation id', () => {
    expect(normalizeDispatch('GROUP_AT_MESSAGE_CREATE', message({ author: { id: MEMBER } }), options())).toBeUndefined()
  })
})

describe('attachments', () => {
  it('reports a picture as a placeholder plus name, type and size, never the expiring CDN link', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({
        content: '',
        group_openid: GROUP,
        author: { id: MEMBER, member_openid: MEMBER },
        attachments: [{ url: 'https://multimedia.nt.qq.com.cn/1', filename: 'shot.png', content_type: 'image/png', size: 4242 }],
      }),
      options(),
    )
    expect(event?.text).toBe('[图片]')
    expect(event?.attachments).toEqual([{ kind: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 4242 }])
    expect(event?.attachments[0]?.url).toBeUndefined()
  })

  it('keeps speech-to-text the platform already ran on a voice message', () => {
    const event = normalizeDispatch(
      'C2C_MESSAGE_CREATE',
      message({
        content: '',
        author: { id: USER, user_openid: USER },
        attachments: [{ filename: 'voice.silk', content_type: 'voice', asr_refer_text: '这个页面白屏了' }],
      }),
      options(),
    )
    expect(event?.text).toBe('[语音: 这个页面白屏了]')
    expect(event?.attachments[0]?.kind).toBe('audio')
  })

  it('names a document, because its name is what the request is about', () => {
    const event = normalizeDispatch(
      'GROUP_AT_MESSAGE_CREATE',
      message({
        content: '',
        group_openid: GROUP,
        author: { id: MEMBER, member_openid: MEMBER },
        attachments: [{ filename: '报告.pdf', content_type: 'file', size: 900 }],
      }),
      options(),
    )
    expect(event?.text).toBe('[文件: 报告.pdf]')
    expect(event?.attachments[0]).toEqual({ kind: 'file', name: '报告.pdf', mediaType: 'file', bytes: 900 })
  })
})
