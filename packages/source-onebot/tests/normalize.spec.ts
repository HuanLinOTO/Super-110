import { describe, expect, it } from 'vitest'
import { parseMessage } from '../src/cq.ts'
import { forwardEntriesOf, historyEntryOf, normalizeEvent, type OneBotEvent } from '../src/normalize.ts'

const SELF = 2690838570
const GROUP = 747348481

function groupEvent(overrides: Partial<OneBotEvent> = {}): OneBotEvent {
  return {
    post_type: 'message',
    message_type: 'group',
    time: 1_700_000_000,
    self_id: SELF,
    message_id: 9001,
    group_id: GROUP,
    user_id: 10001,
    raw_message: '[CQ:at,qq=' + SELF + '] 这个页面白屏了',
    sender: { user_id: 10001, nickname: '某甲', card: '甲', role: 'member' },
    ...overrides,
  }
}

const options = { instance: 'default', ownMessageIds: new Set<string>() }

describe('merged forwards', () => {
  it('carries the id the model needs to open one', () => {
    // Flattened to a bare "[合并转发]" the element is worth nothing: the model
    // knows a chat record exists and has no handle to ask for it.
    expect(parseMessage([{ type: 'forward', data: { id: '777' } }], String(SELF)).text).toBe('[合并转发 id=777]')
  })

  it('expands a record whose nodes carry content', () => {
    const entries = forwardEntriesOf({
      messages: [
        { sender: { user_id: 1, nickname: '甲' }, content: [{ type: 'text', data: { text: '第一句' } }] },
        { sender: { user_id: 2, nickname: '乙' }, content: [{ type: 'text', data: { text: '第二句' } }] },
      ],
    }, String(SELF))
    expect(entries.map((entry) => entry.text)).toEqual(['第一句', '第二句'])
    expect(entries[1]?.sender).toEqual({ id: '2', name: '乙' })
  })

  it('also reads the shape that hands back whole messages', () => {
    const entries = forwardEntriesOf({
      messages: [{ sender: { user_id: 3, nickname: '丙' }, message: [{ type: 'text', data: { text: '整条消息' } }] }],
    }, String(SELF))
    expect(entries.map((entry) => entry.text)).toEqual(['整条消息'])
  })

  it('skips a node it cannot read instead of failing the whole record', () => {
    const entries = forwardEntriesOf({
      messages: [
        { sender: { user_id: 1, nickname: '甲' }, content: [] },
        { sender: { user_id: 2, nickname: '乙' }, content: [{ type: 'text', data: { text: '有内容' } }] },
      ],
    }, String(SELF))
    expect(entries).toHaveLength(1)
  })

  it('returns nothing for a payload it does not recognize', () => {
    expect(forwardEntriesOf(undefined, String(SELF))).toEqual([])
    expect(forwardEntriesOf({ messages: 'nope' }, String(SELF))).toEqual([])
  })
})

describe('historyEntryOf', () => {
  it('turns a fetched message into the shape the core reads', () => {
    const entry = historyEntryOf({
      message_id: -103120181,
      time: 1_700_000_000,
      group_id: GROUP,
      user_id: 3509949348,
      message: [{ type: 'text', data: { text: 'lumiya-extra-billing.csv' } }],
      sender: { user_id: 3509949348, nickname: '幻灵', card: '多玩幻灵qwq' },
    }, String(SELF))
    expect(entry).toMatchObject({ id: '-103120181', at: 1_700_000_000_000, text: 'lumiya-extra-billing.csv' })
    // The card is what the group sees; the nickname is not.
    expect(entry?.sender).toEqual({ id: '3509949348', name: '多玩幻灵qwq' })
  })

  it('refuses an object with no message id', () => {
    expect(historyEntryOf({ message: [] }, String(SELF))).toBeUndefined()
  })
})

describe('normalizeEvent', () => {
  it('carries the quoted message id instead of trying to read it', () => {
    const event = normalizeEvent(groupEvent({
      raw_message: '[CQ:reply,id=4242] 这个',
    }), options)
    expect(event?.replyTo).toBe('4242')
    // The words belong to the source's read side; this only carries the pointer.
    expect(event?.text).toBe('这个')
  })
  it('ignores anything that is not a message', () => {
    expect(normalizeEvent({ post_type: 'notice', self_id: SELF }, options)).toBeUndefined()
    expect(normalizeEvent({ post_type: 'message', message_type: 'guild' }, options)).toBeUndefined()
  })

  it('turns a group message into a trigger carrying its thread and sender', () => {
    const event = normalizeEvent(groupEvent(), { ...options, groupName: 'sharepoint' })
    expect(event).toBeDefined()
    expect(event?.eventId).toBe('9001')
    expect(event?.thread).toEqual({
      source: 'onebot',
      instance: 'default',
      channel: 'group',
      channelId: String(GROUP),
      channelName: 'sharepoint',
    })
    expect(event?.sender.name).toBe('甲')
    expect(event?.sender.id).toBe('10001')
    expect(event?.sender.roles).toEqual(['member'])
    expect(event?.addressed).toBe(true)
    expect(event?.origin).toBe('person')
  })

  it('omits the group name rather than inventing one from the sender card', () => {
    const event = normalizeEvent(groupEvent(), options)
    expect(event?.thread.channelName).toBeUndefined()
  })

  it('falls back to the nickname when there is no group card', () => {
    const event = normalizeEvent(groupEvent({ sender: { user_id: 10001, nickname: '某甲' } }), options)
    expect(event?.sender.name).toBe('某甲')
  })

  it('treats a reply to one of our own messages as addressing us', () => {
    const event = normalizeEvent(
      groupEvent({ raw_message: '[CQ:reply,id=-4242] 说得对', sender: { user_id: 10001, nickname: '甲' } }),
      { instance: 'default', ownMessageIds: new Set(['-4242']) },
    )
    expect(event?.addressed).toBe(true)
  })

  it('does not treat a reply to someone else as addressing us', () => {
    const event = normalizeEvent(groupEvent({ raw_message: '[CQ:reply,id=-4242] 说得对' }), options)
    expect(event?.addressed).toBe(false)
  })

  it('treats every private message as addressed, because there is nobody else to answer', () => {
    const event = normalizeEvent(
      {
        post_type: 'message',
        message_type: 'private',
        self_id: SELF,
        message_id: 7,
        user_id: 3509949348,
        raw_message: '在吗',
        sender: { user_id: 3509949348, nickname: '幻灵' },
      },
      options,
    )
    expect(event?.thread.channel).toBe('private')
    expect(event?.thread.channelId).toBe('3509949348')
    expect(event?.addressed).toBe(true)
  })

  it('marks the bot\'s own messages as origin bot so the gate can drop them', () => {
    const event = normalizeEvent(
      groupEvent({ user_id: SELF, sender: { user_id: SELF, nickname: '谷谷布' }, raw_message: '我发的' }),
      options,
    )
    expect(event?.origin).toBe('bot')
  })

  it('accepts the segmented message array', () => {
    const event = normalizeEvent(
      groupEvent({
        raw_message: undefined,
        message: [
          { type: 'at', data: { qq: SELF } },
          { type: 'text', data: { text: ' 看下' } },
        ],
      }),
      options,
    )
    expect(event?.addressed).toBe(true)
    expect(event?.text).toContain('看下')
  })

  it('refuses an event with no usable identity instead of fabricating one', () => {
    expect(normalizeEvent(groupEvent({ message_id: undefined }), options)).toBeUndefined()
    expect(normalizeEvent(groupEvent({ self_id: undefined }), options)).toBeUndefined()
  })

  it('falls back to the user id as a display name when the sender has neither card nor nickname', () => {
    const event = normalizeEvent(groupEvent({ sender: {} }), options)
    expect(event?.sender.id).toBe('10001')
    expect(event?.sender.name).toBe('10001')
  })

  it('carries attachments through unchanged', () => {
    const event = normalizeEvent(
      groupEvent({ raw_message: '[CQ:at,qq=' + SELF + '] [CQ:image,file=a.jpg,url=https://x/a.jpg]' }),
      options,
    )
    expect(event?.attachments).toEqual([{ kind: 'image', url: 'https://x/a.jpg', name: 'a.jpg' }])
  })
})
