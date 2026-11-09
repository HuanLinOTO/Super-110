import { describe, expect, it } from 'vitest'
import { Config } from '@super110/core'
import { buildPatch, fieldsOf, initialValues, splitIntoGroups } from '../src/client/schema-patch.ts'
import {
  choiceFrom,
  choicePatch,
  effortsOf,
  modelsOf,
} from '../src/client/model-choice.ts'

/** The core row's real schema: whatever the form can draw, it must draw this. */
const rows = fieldsOf(Config)
const byPath = new Map(rows.map((row) => [row.path, row]))

/** A value shaped like the live document, with every control kind represented. */
const stored = {
  allowGroups: ['111', '222'],
  permissionPolicy: { chat: 'member' },
  maxWorkers: 3,
  workerReasoningEffort: 'low',
}
const base = initialValues(rows, stored)

describe('schema rows', () => {
  it('derives a control for every kind the core config actually uses', () => {
    expect(byPath.get('allowGroups')?.kind).toBe('stringList')
    expect(byPath.get('allowPrivate')?.kind).toBe('stringList')
    expect(byPath.get('permissionPolicy')?.kind).toBe('stringMap')
    expect(byPath.get('workerReasoningEffort')?.kind).toBe('select')
    expect(byPath.get('maxWorkers')?.kind).toBe('number')
    // A persona runs for a paragraph; a one-line box would hide most of it.
    expect(byPath.get('persona')?.kind).toBe('multiline')
    expect(byPath.get('stateDir')?.kind).toBe('text')
    const secret = fieldsOf({ type: 'object', dict: { token: { type: 'string', meta: { role: 'secret' } } } })
    expect(secret[0]?.kind).toBe('secret')
  })

  it('gives every field a name, and never glues a sentence onto it', () => {
    // The description is the name on the page; a field that carried its
    // explanation inside its own label read as neither a label nor a sentence.
    expect(byPath.get('stateDir')?.label).toBe('状态目录')
    expect(byPath.get('maxWorkers')?.label).toBe('工人数')
  })

  it('puts the sentence where the control can carry it, and prints it only once', () => {
    // The default fills the empty box, so the comment stays a line under the
    // name: two things to say, two places to say them.
    expect(byPath.get('maxWorkers')?.placeholder).toBe('3')
    expect(byPath.get('maxWorkers')?.hint).toBe('同时干活的工人数；另外还给真人留一个位置')
    // An empty-string default has no textual form, and these are the comments
    // that say what empty means — those belong in the box, not under it.
    expect(byPath.get('stateDir')?.placeholder).toBe('留空用 DSH_HOME/super110')
    expect(byPath.get('stateDir')?.hint).toBeUndefined()
    expect(byPath.get('allowGroups')?.placeholder).toBe('QQ 群号，一行一个；留空表示不听任何群')
    expect(byPath.get('allowGroups')?.hint).toBeUndefined()
  })

  it('keeps the sentence under the name for controls that cannot hold one', () => {
    // A choice list has no empty state to describe and a tick box has no box to
    // write in, so moving these into the control would lose them outright.
    expect(byPath.get('workerReasoningEffort')?.placeholder).toBeUndefined()
    expect(byPath.get('workerReasoningEffort')?.hint).toBe('空表示跟随上级这一轮')
  })

  it('shows the bounds a number schema enforces, and none for the rest', () => {
    expect(byPath.get('maxWorkers')?.range).toBe('1–16')
    expect(byPath.get('watchdogIntervalMs')?.range).toBe('≥ 500')
    expect(byPath.get('stateDir')?.range).toBeUndefined()
  })

  it('reads the worker effort as its four choices, with the empty literal named', () => {
    // The value domain the config declares: empty follows the model default.
    expect(byPath.get('workerReasoningEffort')?.options?.map((option) => option.value))
      .toEqual(['', 'off', 'low', 'high'])
    expect(byPath.get('workerReasoningEffort')?.options?.[0]?.label).toBe('默认')
  })

  it('walks the deduplicated refs graph, which is what the wire actually carries', () => {
    // JSON.stringify(schema) emits {uid, refs} with numeric edges; a form that
    // only accepted a nested tree would draw an empty card on the real page.
    const wire: unknown = JSON.parse(JSON.stringify(Config))
    expect(fieldsOf(wire).map((row) => row.path)).toEqual(rows.map((row) => row.path))
  })

  it('keeps a nested object as a block of rows addressed by their full path', () => {
    const nested = fieldsOf({
      type: 'object',
      dict: { outer: { type: 'object', dict: { inner: { type: 'string' } } } },
    })
    expect(nested[0]?.kind).toBe('group')
    expect(nested[0]?.fields?.[0]?.path).toBe('outer.inner')
  })

  it('draws an unknown type as text rather than dropping a field nobody can then fix', () => {
    const odd = fieldsOf({ type: 'object', dict: { strange: { type: 'nonsense' } } })
    expect(odd[0]?.kind).toBe('text')
  })
})

describe('form blocks', () => {
  /** Two blocks of the core row, and the rest left unclaimed on purpose. */
  const claims = [
    { row: 'super110-core', title: '规模', fields: ['maxWorkers', 'maxToolRounds'] },
    { row: 'super110-core', title: '存储', fields: ['stateDir'] },
  ]

  it('cuts a row into the blocks its section claimed, in the claimed order', () => {
    const blocks = splitIntoGroups(rows, claims, 'super110-core')
    expect(blocks.map((block) => block.title)).toEqual(['规模', '存储', undefined])
    expect(blocks[0]?.fields.map((field) => field.path)).toEqual(['maxWorkers', 'maxToolRounds'])
    expect(blocks[1]?.fields.map((field) => field.path)).toEqual(['stateDir'])
  })

  it('keeps a field no block named in a trailing block, so a new field is never invisible', () => {
    const blocks = splitIntoGroups(rows, claims, 'super110-core')
    // Every field exactly once: a grouping table is a list written by hand, so
    // the failure that has to be ruled out is a field falling between blocks.
    const seen = blocks.flatMap((block) => block.fields.map((field) => field.path))
    expect([...seen].sort()).toEqual(rows.map((row) => row.path).sort())
    expect(blocks[blocks.length - 1]?.fields.map((field) => field.path)).toContain('allowGroups')
  })

  it('draws one flat column for a row nobody grouped', () => {
    expect(splitIntoGroups(rows, claims, 'super110-onebot')).toEqual([{ fields: rows }])
  })

  it('drops a block whose fields have all gone, rather than an empty heading', () => {
    const blocks = splitIntoGroups(
      rows,
      [{ row: 'super110-core', title: '改名了', fields: ['gone'] }],
      'super110-core',
    )
    expect(blocks.map((block) => block.title)).toEqual([undefined])
  })
})

describe('form values', () => {
  it('starts from the stored value, not from the schema defaults', () => {
    expect(base['allowGroups']).toBe('111\n222')
    expect(base['permissionPolicy']).toBe('chat=member')
    expect(base['maxWorkers']).toBe('3')
  })
})

describe('patch building', () => {
  it('sends only the fields a person changed', () => {
    expect(buildPatch(rows, { ...base, maxWorkers: '8' }, new Set(['maxWorkers'])))
      .toEqual({ maxWorkers: 8 })
  })

  it('sends nothing when nothing was edited', () => {
    expect(buildPatch(rows, base, new Set())).toEqual({})
  })

  it('splits a one-per-line control back into a list, dropping empty lines', () => {
    const patch = buildPatch(rows, { ...base, allowGroups: ' 111 \n\n 222 ' }, new Set(['allowGroups']))
    expect(patch).toEqual({ allowGroups: ['111', '222'] })
  })

  it('reads a map control as key=value lines and skips lines without a key', () => {
    const patch = buildPatch(
      rows,
      { ...base, permissionPolicy: 'chat=member\nbroken\n=x\npanel = admin ' },
      new Set(['permissionPolicy']),
    )
    expect(patch).toEqual({ permissionPolicy: { chat: 'member', panel: 'admin' } })
  })

  it('treats an emptied number as untouched instead of writing zero over it', () => {
    expect(buildPatch(rows, { ...base, maxWorkers: '   ' }, new Set(['maxWorkers']))).toEqual({})
    expect(buildPatch(rows, { ...base, maxWorkers: 'x' }, new Set(['maxWorkers']))).toEqual({})
  })

  it('carries a tick and rebuilds a nested path', () => {
    const nested = fieldsOf({
      type: 'object',
      dict: {
        outer: { type: 'object', dict: { inner: { type: 'string' } } },
        flag: { type: 'boolean' },
      },
    })
    const patch = buildPatch(nested, { 'outer.inner': 'v', flag: true }, new Set(['outer.inner', 'flag']))
    expect(patch).toEqual({ outer: { inner: 'v' }, flag: true })
  })
})

describe('model choice', () => {
  const catalog = {
    providers: [
      {
        id: 'p1',
        name: 'P1',
        models: [
          { id: 'm1', name: 'M1', efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
          { id: 'm2', name: 'M2' },
        ],
      },
    ],
    failures: [],
  }

  it('offers the levels of the chosen model and nothing for an unknown route', () => {
    expect(effortsOf(catalog, 'p1', 'm1').map((effort) => effort.id)).toEqual(['low', 'high'])
    expect(effortsOf(catalog, 'p1', 'm2')).toEqual([])
    expect(effortsOf(catalog, '', 'm1')).toEqual([])
    expect(effortsOf(undefined, 'p1', 'm1')).toEqual([])
    expect(modelsOf(catalog, 'p1').map((model) => model.id)).toEqual(['m1', 'm2'])
    expect(modelsOf(catalog, '')).toEqual([])
  })

  it('writes only the fields the choice moved, under the row\'s own field names', () => {
    const before = { provider: 'p1', model: 'm1', effort: '' }
    expect(choicePatch(before, { provider: 'p1', model: 'm1', effort: 'low' }))
      .toEqual({ reasoningEffort: 'low' })
    expect(choicePatch(before, { provider: 'p2', model: '', effort: '' }))
      .toEqual({ provider: 'p2', model: '' })
    expect(choicePatch(before, before)).toEqual({})
  })

  it('reads an absent or empty default-model row as "follow the default"', () => {
    expect(choiceFrom({ provider: '', model: '', reasoningEffort: '' }))
      .toEqual({ provider: '', model: '', effort: '' })
    expect(choiceFrom(undefined)).toEqual({ provider: '', model: '', effort: '' })
    expect(choiceFrom({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }))
      .toEqual({ provider: 'p1', model: 'm1', effort: 'high' })
  })
})
