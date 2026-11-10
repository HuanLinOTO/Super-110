import { describe, expect, it } from 'vitest'
import { addressedTo, normalizeCallback, selfOf, type DingtalkSelf } from '../src/normalize.ts'
import type { DingtalkBotMessage } from '../src/wire.ts'

const self: DingtalkSelf = { id: '$:LWCP_v1$robot-1', robotCode: 'ding-robot', name: 'robot:robot-1' }
const GROUP = 'cid-group=='
const PERSON = 'staff-1'

/** One callback body as DingTalk reports a group message. */
function groupMessage(patch: Partial<DingtalkBotMessage> = {}): DingtalkBotMessage {
  return {
    conversationType: '2',
    conversationId: GROUP,
    conversationTitle: '测试群',
    msgId: 'msg-1',
    msgtype: 'text',
    createAt: 1_700_000_000_000,
    senderNick: '某甲',
    senderStaffId: PERSON,
    senderId: '$:LWCP_v1$sender-1',
    chatbotUserId: '$:LWCP_v1$robot-1',
    isInAtList: true,
    robotCode: 'ding-robot',
    text: { content: '在吗' },
    ...patch,
  }
}

const options = { instance: 'default', self }

describe('normalizeCallback', () => {
  it('turns a group callback into a group thread on the dingtalk source', () => {
    const event = normalizeCallback(groupMessage(), options)
    expect(event?.thread).toEqual({
      source: 'dingtalk',
      instance: 'default',
      channel: 'group',
      channelId: GROUP,
      channelName: '测试群',
    })
    expect(event?.text).toBe('在吗')
    expect(event?.sender).toEqual({ id: PERSON, name: '某甲' })
  })

  it('keys the event by conversation and message, because ids are per conversation', () => {
    const first = normalizeCallback(groupMessage({ msgId: 'msg-1' }), options)
    const second = normalizeCallback(groupMessage({ msgId: 'msg-1', conversationId: 'cid-other==' }), options)
    expect(first?.eventId).toBe(GROUP + ':msg-1')
    expect(second?.eventId).not.toBe(first?.eventId)
  })

  it('leaves the event id stable across a replay, which is what idempotency rides on', () => {
    const replayed = normalizeCallback(groupMessage({ msgId: 'msg-9' }), options)
    const again = normalizeCallback(groupMessage({ msgId: 'msg-9' }), options)
    expect(again?.eventId).toBe(replayed?.eventId)
  })

  it('counts a one-to-one message as addressed, because there is nobody else to answer', () => {
    const event = normalizeCallback(
      groupMessage({ conversationType: '1', conversationTitle: undefined, isInAtList: false }),
      options,
    )
    expect(event?.thread.channel).toBe('private')
    // The send API takes a userId for a one-to-one chat, so the thread carries it.
    expect(event?.thread.channelId).toBe(PERSON)
    expect(event?.addressed).toBe(true)
  })

  it('does not count ambient group chatter as addressed', () => {
    const event = normalizeCallback(groupMessage({ isInAtList: false, atUsers: [] }), options)
    expect(event?.addressed).toBe(false)
  })

  it('falls back to the at-list when the flag is missing', () => {
    const body = groupMessage({ isInAtList: undefined, atUsers: [{ dingtalkId: '$:LWCP_v1$robot-1' }] })
    expect(addressedTo(body, self, 'group')).toBe(true)
    expect(addressedTo(groupMessage({ isInAtList: undefined, atUsers: [{ dingtalkId: 'someone' }] }), self, 'group'))
      .toBe(false)
  })

  it('marks the robot\'s own message as a bot, so the core can refuse to answer it', () => {
    const event = normalizeCallback(groupMessage({ senderId: '$:LWCP_v1$robot-1', senderStaffId: 'robot' }), options)
    expect(event?.origin).toBe('bot')
    expect(normalizeCallback(groupMessage(), options)?.origin).toBe('person')
  })

  it('keeps the encrypted sender id when the person is outside the organisation', () => {
    const event = normalizeCallback(groupMessage({ senderStaffId: '', senderId: '$:LWCP_v1$outsider' }), options)
    expect(event?.sender.id).toBe('$:LWCP_v1$outsider')
    expect(event?.thread.channelId).toBe(GROUP)
  })

  it('reports nothing for a one-to-one chat it cannot answer', () => {
    // No staff id means no userId, and the send API addresses people by userId.
    const event = normalizeCallback(
      groupMessage({ conversationType: '1', senderStaffId: '', senderId: '$:LWCP_v1$outsider' }),
      options,
    )
    expect(event).toBeUndefined()
  })

  it('reports nothing without a message id, because there would be no idempotency key', () => {
    expect(normalizeCallback(groupMessage({ msgId: undefined }), options)).toBeUndefined()
    expect(normalizeCallback(groupMessage({ msgId: '' }), options)).toBeUndefined()
  })

  it('reports nothing for a conversation kind it has no way to answer in', () => {
    expect(normalizeCallback(groupMessage({ conversationType: '3' }), options)).toBeUndefined()
    expect(normalizeCallback(groupMessage({ conversationType: undefined }), options)).toBeUndefined()
  })

  it('never sets a quote pointer: a callback carries no quoted message', () => {
    const event = normalizeCallback(groupMessage(), options)
    expect(event?.replyTo).toBeUndefined()
  })
})

describe('flattening message kinds', () => {
  it('trims the padding DingTalk puts in front of text', () => {
    expect(normalizeCallback(groupMessage({ text: { content: ' 测试数据 ' } }), options)?.text).toBe('测试数据')
  })

  it('placeholds a picture and reports it as an attachment with no address', () => {
    const event = normalizeCallback(
      groupMessage({ msgtype: 'picture', text: undefined, content: { downloadCode: 'code-1' } }),
      options,
    )
    expect(event?.text).toBe('[图片]')
    expect(event?.attachments).toEqual([{ kind: 'image' }])
    // The handle is not a URL and is deliberately not carried upward.
    expect(event?.attachments[0]?.url).toBeUndefined()
    expect(event?.attachments[0]?.path).toBeUndefined()
  })

  it('flattens rich text into words plus picture placeholders', () => {
    const event = normalizeCallback(
      groupMessage({
        msgtype: 'richText',
        text: undefined,
        content: { richText: [{ text: '看这个' }, { type: 'picture', downloadCode: 'code-2' }] },
      }),
      options,
    )
    expect(event?.text).toBe('看这个 [图片]')
    expect(event?.attachments).toEqual([{ kind: 'image' }])
  })

  it('names a file, because its name is what the request is about', () => {
    const event = normalizeCallback(
      groupMessage({ msgtype: 'file', text: undefined, content: { downloadCode: 'c', fileName: '报告.pdf' } }),
      options,
    )
    expect(event?.text).toBe('[文件: 报告.pdf]')
    expect(event?.attachments).toEqual([{ kind: 'file', name: '报告.pdf' }])
  })

  it('reports voice and video separately', () => {
    const audio = normalizeCallback(groupMessage({ msgtype: 'audio', text: undefined }), options)
    const video = normalizeCallback(groupMessage({ msgtype: 'video', text: undefined }), options)
    expect(audio?.text).toBe('[语音]')
    expect(audio?.attachments[0]?.kind).toBe('audio')
    expect(video?.text).toBe('[视频]')
    expect(video?.attachments[0]?.kind).toBe('video')
  })

  it('names an unknown kind rather than dropping it silently', () => {
    const event = normalizeCallback(groupMessage({ msgtype: 'markdown', text: undefined }), options)
    expect(event?.text).toBe('[未知: markdown]')
  })
})

describe('selfOf', () => {
  it('learns the robot identity from the traffic', () => {
    expect(selfOf(groupMessage())).toEqual({ id: '$:LWCP_v1$robot-1', robotCode: 'ding-robot' })
  })
})
