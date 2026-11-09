import { describe, expect, it } from 'vitest'
import { Config } from '@super110/core'
import { buildPatch, fieldsOf, initialValues } from '../src/client/schema-patch.ts'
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
  sendTargets: [],
  workerReasoningEffort: 'low',
}
const base = initialValues(rows, stored)

describe('schema rows', () => {
  it('derives a control for every kind the core config actually uses', () => {
    expect(byPath.get('allowGroups')?.kind).toBe('stringList')
    expect(byPath.get('sendTargets')?.kind).toBe('stringList')
    expect(byPath.get('permissionPolicy')?.kind).toBe('stringMap')
    expect(byPath.get('workerReasoningEffort')?.kind).toBe('select')
    expect(byPath.get('maxWorkers')?.kind).toBe('number')
    expect(byPath.get('persona')?.kind).toBe('text')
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

  it('offers a schema default as a placeholder so an untouched field can stay unwritten', () => {
    expect(byPath.get('maxWorkers')?.placeholder).toBe('3')
    expect(byPath.get('allowGroups')?.placeholder).toBeUndefined()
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

describe('form values', () => {
  it('starts from the stored value, not from the schema defaults', () => {
    expect(base['allowGroups']).toBe('111\n222')
    expect(base['permissionPolicy']).toBe('chat=member')
    expect(base['maxWorkers']).toBe('3')
    expect(base['sendTargets']).toBe('')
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
