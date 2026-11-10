import { describe, expect, it } from 'vitest'
import { seenRecordKey } from '../src/domain/store.ts'
import type { ThreadRef } from '../src/domain/model.ts'

function thread(overrides: Partial<ThreadRef> = {}): ThreadRef {
  return { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481', ...overrides }
}

describe('seenRecordKey', () => {
  it('turns a thread key into a file name a per-record store accepts', () => {
    // The real backend is strict: a key becomes a path segment, so a slash or
    // a colon is refused outright and the write silently never lands.
    expect(seenRecordKey(thread())).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(seenRecordKey(thread({ source: 'github', channel: 'issue', channelId: 'owner/repo#12' })))
      .toMatch(/^[a-zA-Z0-9_-]+$/)
  })

  it('keeps two conversations apart, including ones that differ only by platform', () => {
    const keys = new Set([
      seenRecordKey(thread()),
      seenRecordKey(thread({ source: 'feishu' })),
      seenRecordKey(thread({ instance: 'second' })),
      seenRecordKey(thread({ channel: 'private' })),
      seenRecordKey(thread({ channelId: '747348482' })),
    ])
    expect(keys.size).toBe(5)
  })

  it('escapes the escape, so two different threads cannot collide', () => {
    // Without escaping the underscore, '_3a' as a literal channel id would
    // decode to the same file name as a colon.
    const literal = seenRecordKey(thread({ channelId: '_3a' }))
    const colon = seenRecordKey(thread({ channelId: ':' }))
    expect(literal).not.toBe(colon)
  })
})
