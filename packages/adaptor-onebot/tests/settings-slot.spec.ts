import { describe, expect, it } from 'vitest'
import { CONFIG_GROUPS, Config } from '../src/index.ts'

describe('CONFIG_GROUPS', () => {
  /** The row's own fields, straight off the live schema. */
  const present = Object.keys((Config as unknown as { dict: Record<string, unknown> }).dict)

  it('names exactly the top-level fields the row has', () => {
    const claimed = CONFIG_GROUPS.flatMap((group) => group.fields)
    // Written by hand next to the schema, so a renamed field has to fail here
    // rather than fall into the trailing block without a sound.
    expect(claimed.filter((field) => !present.includes(field))).toEqual([])
    // `reverse` is the one field left out on purpose: it is an object with its
    // own name, so it draws as a named block in the trailing block already.
    expect(present.filter((field) => !claimed.includes(field))).toEqual(['reverse'])
  })
})
