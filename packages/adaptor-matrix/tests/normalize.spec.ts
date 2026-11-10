import { describe, expect, it } from 'vitest'
import { historyEntryOf, normalizeEvent, quotedEventIdOf, type MatrixSelf } from '../src/normalize.ts'
import type { MatrixEvent } from '../src/wire.ts'

const self: MatrixSelf = { id: '@super110:mock.server', name: 'Super' }
const ROOM = '!abc:mock.server'
const DM = '!dm:mock.server'
const ALICE = '@alice:mock.server'

function message(content: Record<string, unknown>, overrides: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    type: 'm.room.message',
    event_id: '$evt1',
    room_id: ROOM,
    sender: ALICE,
    origin_server_ts: 1_700_000_000_000,
    content: { msgtype: 'm.text', body: '在吗', ...content },
    ...overrides,
  }
}

const group = { instance: 'default', self, direct: false }

describe('normalizeEvent', () => {
  it('turns a room message into a group thread on the matrix source', () => {
    const event = normalizeEvent(message({}), group)
    expect(event?.thread).toEqual({ source: 'matrix', instance: 'default', channel: 'group', channelId: ROOM })
    expect(event?.text).toBe('在吗')
    expect(event?.sender).toEqual({ id: ALICE, name: 'alice' })
  })

  it('names the room so a worker can say where it is working', () => {
    const event = normalizeEvent(message({}), { ...group, roomName: 'sharepoint' })
    expect(event?.thread.channelName).toBe('sharepoint')
  })

  it('uses the display name the room state reported, not the raw id', () => {
    const event = normalizeEvent(message({}), { ...group, senderName: '某甲' })
    expect(event?.sender).toEqual({ id: ALICE, name: '某甲' })
  })

  it('counts a direct room as private and addressed, because there is nobody else there', () => {
    const event = normalizeEvent(message({}, { room_id: DM }), { instance: 'default', self, direct: true })
    expect(event?.thread.channel).toBe('private')
    expect(event?.thread.channelId).toBe(DM)
    expect(event?.addressed).toBe(true)
  })

  it('does not count ambient room chatter as addressed', () => {
    expect(normalizeEvent(message({ body: '大家早' }), group)?.addressed).toBe(false)
  })

  it('recognizes an explicit mention of the bot user id', () => {
    const event = normalizeEvent(message({ body: '看看这个', 'm.mentions': { user_ids: [self.id] } }), group)
    expect(event?.addressed).toBe(true)
  })

  it('ignores a mention aimed at somebody else', () => {
    const event = normalizeEvent(message({ body: '@bob 看看', 'm.mentions': { user_ids: ['@bob:mock.server'] } }), group)
    expect(event?.addressed).toBe(false)
  })

  it('does not treat an @room as a summons', () => {
    const event = normalizeEvent(message({ body: '@room 开会', 'm.mentions': { room: true } }), group)
    expect(event?.addressed).toBe(false)
  })

  it('recognizes the id a client pasted into the body', () => {
    const event = normalizeEvent(message({ body: self.id + ' 在吗' }), group)
    expect(event?.addressed).toBe(true)
  })

  it('counts quoting one of the bot\'s own events as addressing it', () => {
    const event = normalizeEvent(message({ 'm.relates_to': { 'm.in_reply_to': { event_id: '$mine' } } }), {
      ...group,
      quotedFromSelf: true,
    })
    expect(event?.addressed).toBe(true)
    expect(event?.replyTo).toBe('$mine')
  })

  it('keeps the quote of somebody else as a pointer without treating it as addressed', () => {
    const event = normalizeEvent(message({ 'm.relates_to': { 'm.in_reply_to': { event_id: '$theirs' } } }), {
      ...group,
      quotedFromSelf: false,
    })
    expect(event?.addressed).toBe(false)
    expect(event?.replyTo).toBe('$theirs')
  })

  it('marks the bot itself as a bot, so the core can refuse to answer itself', () => {
    const event = normalizeEvent(message({}, { sender: self.id }), group)
    expect(event?.origin).toBe('bot')
  })

  it('marks a person as a person', () => {
    expect(normalizeEvent(message({}), group)?.origin).toBe('person')
  })

  it('keys the event by the homeserver\'s own event id, so a replay is idempotent', () => {
    const first = normalizeEvent(message({}), group)
    const replay = normalizeEvent(message({}), group)
    expect(first?.eventId).toBe('$evt1')
    expect(replay?.eventId).toBe(first?.eventId)
    expect(normalizeEvent(message({}, { event_id: '$evt2' }), group)?.eventId).not.toBe(first?.eventId)
  })

  it('leaves out an edit: it is the same words said again', () => {
    expect(normalizeEvent(message({ 'm.relates_to': { rel_type: 'm.replace', event_id: '$old' } }), group)).toBeUndefined()
  })

  it('leaves out anything that is not a room message', () => {
    expect(normalizeEvent({ type: 'm.reaction', event_id: '$r', room_id: ROOM, sender: ALICE }, group)).toBeUndefined()
    expect(normalizeEvent({ ...message({}), event_id: undefined }, group)).toBeUndefined()
    expect(normalizeEvent({ ...message({}), sender: undefined }, group)).toBeUndefined()
  })
})

describe('flattening attachments', () => {
  it('reports a picture as a placeholder plus a name and a size', () => {
    const event = normalizeEvent(
      message({ msgtype: 'm.image', body: 'shot.png', filename: 'shot.png', info: { mimetype: 'image/png', size: 4242 } }),
      group,
    )
    expect(event?.text).toBe('[图片]')
    expect(event?.attachments).toEqual([{ kind: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 4242 }])
  })

  it('keeps a caption that says something other than the file name', () => {
    const event = normalizeEvent(
      message({ msgtype: 'm.image', body: '这个报错', filename: 'shot.png' }),
      group,
    )
    expect(event?.text).toBe('这个报错 [图片]')
  })

  it('names a document, because its name is what the request is about', () => {
    const event = normalizeEvent(
      message({ msgtype: 'm.file', body: '报告.pdf', filename: '报告.pdf', info: { mimetype: 'application/pdf', size: 900 } }),
      group,
    )
    expect(event?.text).toBe('[文件: 报告.pdf]')
    expect(event?.attachments).toEqual([{ kind: 'file', name: '报告.pdf', mediaType: 'application/pdf', bytes: 900 }])
  })

  it('reports audio and video separately from a document', () => {
    const audio = normalizeEvent(message({ msgtype: 'm.audio', body: 'voice.ogg' }), group)
    const video = normalizeEvent(message({ msgtype: 'm.video', body: 'clip.mp4' }), group)
    expect(audio?.text).toBe('[语音]')
    expect(video?.text).toBe('[视频]')
    expect(audio?.attachments[0]?.kind).toBe('audio')
    expect(video?.attachments[0]?.kind).toBe('video')
  })
})

describe('quotedEventIdOf', () => {
  it('reads a plain reply, and only a plain reply', () => {
    expect(quotedEventIdOf(message({ 'm.relates_to': { 'm.in_reply_to': { event_id: '$x' } } }))).toBe('$x')
    expect(quotedEventIdOf(message({ 'm.relates_to': { rel_type: 'm.replace', event_id: '$x' } }))).toBeUndefined()
    expect(quotedEventIdOf(message({}))).toBeUndefined()
  })
})

describe('historyEntryOf', () => {
  it('flattens a quoted or historical event into the shape the core reads', () => {
    const entry = historyEntryOf(message({ body: '页面白屏了' }))
    expect(entry).toEqual({
      id: '$evt1',
      at: 1_700_000_000_000,
      sender: { id: ALICE, name: 'alice' },
      text: '页面白屏了',
      attachments: [],
    })
  })
})
