import { describe, expect, it } from 'vitest'
import { CONFIG_GROUPS, Config } from '../src/index.ts'

/**
 * The row's own fields, straight off the live schema.
 *
 * Read through the schema rather than restated here: a field added to `Config`
 * is the thing these tests are meant to catch, and a copy of the key list would
 * go stale exactly when it mattered.
 */
type Node = { meta?: Record<string, unknown> }
const dict = (Config as unknown as { dict: Record<string, Node> }).dict
const names = Object.keys(dict)
const meta = (key: string): Record<string, unknown> => dict[key]?.meta ?? {}

describe('CONFIG_GROUPS', () => {
  it('names exactly the fields the row has, in both directions', () => {
    // The blocks are written by hand next to the schema they describe, so the
    // failure to rule out is drift: a renamed field would fall silently into
    // the trailing block, and a stale name would draw nothing.
    const claimed = CONFIG_GROUPS.flatMap((group) => group.fields)
    expect(claimed.filter((field) => !names.includes(field))).toEqual([])
    expect(names.filter((field) => !claimed.includes(field))).toEqual([])
  })

  it('claims every field once, so no control is drawn twice', () => {
    const claimed = CONFIG_GROUPS.flatMap((group) => group.fields)
    expect(new Set(claimed).size).toBe(claimed.length)
  })
})

describe('field labels', () => {
  // The rail gives a field two lines: its name, and one sentence under it. A
  // name that is itself a sentence sets the label as wide as the sentence and
  // leaves the second line empty — the sentence belongs in the comment, and
  // this is what keeps it there.
  it('names every field in a phrase rather than a sentence', () => {
    for (const key of names) {
      const label = String(meta(key)['description'] ?? '')
      expect(label, key).not.toBe('')
      expect([...label].length, key).toBeLessThanOrEqual(6)
    }
  })

  it('gives every field the sentence its name could not hold', () => {
    for (const key of names) {
      expect(String(meta(key)['comment'] ?? ''), key).not.toBe('')
    }
  })
})
