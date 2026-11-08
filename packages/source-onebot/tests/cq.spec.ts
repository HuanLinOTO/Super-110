import { describe, expect, it } from 'vitest'
import { decodeCqString, escapeCq, parseMessage, unescapeCq } from '../src/cq.ts'

const SELF = '2690838570'

describe('CQ escaping', () => {
  it('round-trips the four characters OneBot escapes', () => {
    const raw = 'a,b[c]d&e'
    expect(unescapeCq(escapeCq(raw))).toBe(raw)
  })

  it('decodes each escape in one pass', () => {
    expect(unescapeCq('&#91;&#93;&#44;&amp;')).toBe('[],&')
  })
})

describe('decodeCqString', () => {
  it('keeps plain text as a single element', () => {
    expect(decodeCqString('在吗')).toEqual([{ type: 'text', data: { text: '在吗' } }])
  })

  it('interleaves text and markup in order', () => {
    const elements = decodeCqString('[CQ:at,qq=123] 看下这个 [CQ:image,file=a.jpg,url=https://x/a.jpg]')
    expect(elements.map((e) => e.type)).toEqual(['at', 'text', 'image'])
    expect(elements[1]?.data['text']).toBe(' 看下这个 ')
    expect(elements[2]?.data['url']).toBe('https://x/a.jpg')
  })

  it('treats an unterminated element as text instead of losing what was said', () => {
    const elements = decodeCqString('前 [CQ:at,qq=123')
    expect(elements).toHaveLength(2)
    expect(elements[1]?.type).toBe('text')
    expect(elements[1]?.data['text']).toContain('[CQ:at')
  })

  it('decodes a parameter whose value contains an escaped comma', () => {
    const elements = decodeCqString('[CQ:file,file=a&#44;b.txt]')
    expect(elements[0]?.data['file']).toBe('a,b.txt')
  })
})

describe('parseMessage', () => {
  it('recognizes an at aimed at the bot as addressing it', () => {
    const parsed = parseMessage('[CQ:at,qq=' + SELF + '] 在吗', SELF)
    expect(parsed.addressed).toBe(true)
    expect(parsed.text).toContain('@')
    expect(parsed.text).toContain('在吗')
  })

  it('does not treat an at aimed at someone else as addressing the bot', () => {
    expect(parseMessage('[CQ:at,qq=999] 在吗', SELF).addressed).toBe(false)
  })

  it('turns an image into an attachment plus a placeholder', () => {
    const parsed = parseMessage('[CQ:image,file=a.jpg,url=https://x/a.jpg,file_size=1234]', SELF)
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0]).toEqual({ kind: 'image', url: 'https://x/a.jpg', name: 'a.jpg', bytes: 1234 })
    expect(parsed.text).toContain('[图片]')
  })

  it('names a file attachment so the model can talk about it', () => {
    const parsed = parseMessage('[CQ:file,file=report.pdf,name=report.pdf]', SELF)
    expect(parsed.text).toContain('[文件: report.pdf]')
    expect(parsed.attachments[0]?.kind).toBe('file')
  })

  it('records the quoted message id of a reply', () => {
    const parsed = parseMessage('[CQ:reply,id=-12345] 说得对', SELF)
    expect(parsed.replyTo).toBe('-12345')
    expect(parsed.text).toBe('说得对')
  })

  it('does not address the bot merely because the message is a reply', () => {
    // Whether the quoted message is ours is decided by the caller, which knows
    // which ids it sent.
    expect(parseMessage('[CQ:reply,id=-1] 说得对', SELF).addressed).toBe(false)
  })

  it('accepts the segmented array form identically', () => {
    const parsed = parseMessage(
      [
        { type: 'at', data: { qq: SELF } },
        { type: 'text', data: { text: ' 在吗' } },
      ],
      SELF,
    )
    expect(parsed.addressed).toBe(true)
    expect(parsed.text).toContain('在吗')
  })

  it('renders an at-all as a readable placeholder rather than as @undefined', () => {
    expect(parseMessage('[CQ:at,qq=all] 开会了', SELF).text).toContain('@全体成员')
  })

  it('keeps a voice message as an attachment, not as text nobody can read', () => {
    const parsed = parseMessage('[CQ:record,file=a.silk,url=https://x/a.silk]', SELF)
    expect(parsed.attachments[0]?.kind).toBe('audio')
    expect(parsed.text).toContain('[语音]')
  })
})
