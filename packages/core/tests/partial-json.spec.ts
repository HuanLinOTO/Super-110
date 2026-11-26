import { describe, expect, it } from 'vitest'
import { partialStringFields } from '../src/outbound/partial-json.ts'

/** Every prefix of `json`, read the way a stream delivers it. */
function prefixes(json: string): string[] {
  return Array.from({ length: json.length + 1 }, (_, end) => json.slice(0, end))
}

function text(json: string): string | undefined {
  return partialStringFields(json).get('text')?.value
}

describe('partialStringFields', () => {
  it('reads complete and unfinished top-level strings', () => {
    const fields = partialStringFields('{"kind": "conclusion", "count": 3, "nested": {"text": "inner"}, "text": "Hello, wor')
    expect(fields.get('kind')).toEqual({ value: 'conclusion', complete: true })
    expect(fields.get('text')).toEqual({ value: 'Hello, wor', complete: false })
    expect(fields.has('count')).toBe(false)
    expect(fields.has('nested')).toBe(false)
  })

  it('decodes every escape and matches JSON.parse once complete', () => {
    const value = 'Line 1\nTab\tQuote " Slash / Back \\ Bell \b\f\r Unicode é 中文 😀  '
    const json = JSON.stringify({ text: value, kind: 'conclusion' }).replace('😀', '\\ud83d\\ude00').replace('é', '\\u00e9')
    expect(text(json)).toBe(value)
    expect(partialStringFields(json).get('text')?.complete).toBe(true)
  })

  it('only ever grows across arbitrary chunk boundaries, never exposing a broken sequence', () => {
    const value = 'A\\B "quoted" é中 😀 tail'
    const json = '{"text":' + JSON.stringify(value).replace('😀', '\\ud83d\\ude00').replace('中', '\\u4e2d') + '}'
    let previous = ''
    for (const prefix of prefixes(json)) {
      const current = text(prefix) ?? ''
      expect(current.startsWith(previous), JSON.stringify(prefix)).toBe(true)
      expect(value.startsWith(current), JSON.stringify(prefix)).toBe(true)
      previous = current
    }
    expect(previous).toBe(value)
  })

  it('holds back a split escape, surrogate escape pair, and raw surrogate pair', () => {
    expect(text('{"text":"ab\\')).toBe('ab')
    expect(text('{"text":"ab\\u00')).toBe('ab')
    expect(text('{"text":"ab\\ud83d')).toBe('ab')
    expect(text('{"text":"ab\\ud83d\\')).toBe('ab')
    expect(text('{"text":"ab\\ud83d\\ude')).toBe('ab')
    expect(text('{"text":"ab\\ud83d\\ude00')).toBe('ab😀')
    expect(text('{"text":"ab\ud83d')).toBe('ab')
    expect(text('{"text":"ab😀')).toBe('ab😀')
  })

  it('keeps a lone escaped surrogate that is not followed by its pair', () => {
    expect(text('{"text":"a\\ud83dz"}')).toBe('a\ud83dz')
  })

  it('stops at malformed input instead of guessing', () => {
    expect(partialStringFields('[1, 2]').size).toBe(0)
    expect(text('{"text":"ok\\x41 more"}')).toBe('ok')
    expect(partialStringFields('{"text" "missing colon"}').size).toBe(0)
  })

  it('skips nested values, including strings that contain braces', () => {
    expect(text('{"attachments":["/a/{b}.png","c\\"]"],"meta":{"x":[1,{"y":"}"}]},"text":"done"}')).toBe('done')
    expect(text('{"attachments":["/a/b.png"')).toBeUndefined()
  })
})
