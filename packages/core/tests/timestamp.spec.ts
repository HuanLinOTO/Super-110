import { describe, expect, it } from 'vitest'
import { localTimestamp, renderInbound } from '../src/prompt/persona.ts'

describe('localTimestamp', () => {
  it('writes wall-clock time with an offset, never a bare Z', () => {
    const stamp = localTimestamp(Date.UTC(2026, 10, 10, 5, 27, 0))
    expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
    expect(stamp).not.toContain('Z')
  })

  it('is still the same instant, so nothing that parses it gets misled', () => {
    const at = Date.UTC(2026, 10, 10, 5, 27, 0)
    expect(Date.parse(localTimestamp(at))).toBe(at)
  })

  it('carries the offset this machine actually runs in', () => {
    const at = Date.UTC(2026, 10, 10, 5, 27, 0)
    const offsetMin = -new Date(at).getTimezoneOffset()
    const sign = offsetMin < 0 ? "-" : "+"
    const abs = Math.abs(offsetMin)
    const pad = (n: number): string => String(n).padStart(2, "0")
    expect(localTimestamp(at).endsWith(sign + pad(Math.floor(abs / 60)) + ":" + pad(abs % 60))).toBe(true)
  })
})

describe('renderInbound time attribute', () => {
  it('hands the model a readable clock instead of the UTC hour', () => {
    const at = Date.UTC(2026, 10, 10, 5, 27, 0)
    const rendered = renderInbound({
      thread: { source: 'feishu', instance: 'default', channel: 'private', channelId: 'ou_x' },
      sender: { id: 'ou_x', name: '某甲' },
      text: '早',
      addressed: true,
      at,
    })
    expect(rendered).toContain('time="' + localTimestamp(at) + '"')
    expect(rendered).not.toMatch(/time="[^"]*Z"/)
  })
})