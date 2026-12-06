import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ImpressionStore } from '../src/store.ts'

const DATE = '2026-12-06'

function tree(options: { isTombstoned?: (name: string) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'impression-'))
  return {
    dir,
    store: new ImpressionStore({ root: dir, ...options }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function write(store: ImpressionStore, over: Partial<Parameters<ImpressionStore['write']>[0]> = {}) {
  return store.write({
    person: 'onebot:10001',
    name: '小明',
    traits: ['说话很短，长回复会被打断', '别叫「大佬」'],
    evidence: [{ id: 'super110-super#12', role: 'owner' }],
    updated: DATE,
    ...over,
  })
}

describe('ImpressionStore.write', () => {
  it('files a person under their id and reads them back', () => {
    const t = tree()
    const result = write(t.store)
    expect(result.ok).toBe(true)
    // A file a person can open, in a directory they already know.
    expect(readFileSync(join(t.dir, 'onebot-10001.md'), 'utf8')).toContain('- 说话很短，长回复会被打断')
    const hits = t.store.query('10001')
    expect(hits).toHaveLength(1)
    expect(hits[0]?.person).toBe('onebot:10001')
    expect(hits[0]?.name).toBe('小明')
    expect(hits[0]?.traits).toEqual(['说话很短，长回复会被打断', '别叫「大佬」'])
    expect(hits[0]?.evidence).toEqual([{ id: 'super110-super#12', role: 'owner' }])
    t.cleanup()
  })

  it('finds a person by full id, bare uid, or display name', () => {
    const t = tree()
    write(t.store)
    expect(t.store.query('onebot:10001')).toHaveLength(1)
    expect(t.store.query('10001')).toHaveLength(1)
    expect(t.store.query('小明')).toHaveLength(1)
    // A query that matches nobody must not answer with the nearest person.
    expect(t.store.query('别人')).toEqual([])
    t.cleanup()
  })

  it('replaces the file instead of appending to it', () => {
    const t = tree()
    write(t.store)
    write(t.store, { traits: ['只留这一条'], updated: '2026-12-07' })
    const [hit] = t.store.query('10001')
    expect(hit?.traits).toEqual(['只留这一条'])
    expect(hit?.updated).toBe('2026-12-07')
    t.cleanup()
  })

  it('drops empty traits and clips an essay', () => {
    const t = tree()
    const long = 'x'.repeat(300)
    const result = write(t.store, { traits: ['  ', long] })
    expect(result.ok).toBe(true)
    const [hit] = t.store.query('10001')
    expect(hit?.traits).toHaveLength(1)
    expect([...(hit?.traits[0] ?? '')].length).toBe(201)
    t.cleanup()
  })

  it('refuses a person with nothing worth keeping', () => {
    const t = tree()
    expect(write(t.store, { traits: [] })).toEqual({ ok: false, reason: 'empty' })
    expect(write(t.store, { person: '   ' })).toEqual({ ok: false, reason: 'unnamed' })
    t.cleanup()
  })

  it('refuses somebody on the forget-list', () => {
    const t = tree({ isTombstoned: (name) => name === 'onebot:10001' })
    expect(write(t.store)).toEqual({ ok: false, reason: 'tombstoned' })
    expect(t.store.query('10001')).toEqual([])
    t.cleanup()
  })
})

describe('ImpressionStore.query', () => {
  it('withholds a thread dossier from a caller that names no conversation', () => {
    const t = tree()
    write(t.store, { scope: 'thread', thread: 'onebot:main:group:876543210' })
    expect(t.store.query('10001')).toEqual([])
    expect(t.store.query('10001', 'onebot:main:group:876543210')).toHaveLength(1)
    expect(t.store.query('10001', 'onebot:main:group:111111')).toEqual([])
    t.cleanup()
  })

  it('answers a bare uid even when the file is keyed by source:uid', () => {
    const t = tree()
    write(t.store)
    write(t.store, { person: 'telegram:10001', name: '同号不同人' })
    const hits = t.store.query('10001')
    // Two platforms, two people: a uid is unique inside a platform and nowhere else.
    expect(hits.map((hit) => hit.person).sort()).toEqual(['onebot:10001', 'telegram:10001'])
    expect(t.store.query('onebot:10001')).toHaveLength(1)
    t.cleanup()
  })

  it('keeps a retired dossier out of the answer but on disk', () => {
    const t = tree()
    write(t.store)
    expect(t.store.retire('onebot:10001', '认错人了').ok).toBe(true)
    expect(t.store.query('10001')).toEqual([])
    expect(t.store.all()).toEqual([])
    expect(readFileSync(join(t.dir, 'onebot-10001.md'), 'utf8')).toContain('status: superseded')
    t.cleanup()
  })

  it('says a missing file is missing rather than inventing one', () => {
    const t = tree()
    expect(t.store.retire('onebot:1', '没这个人')).toEqual({ ok: false, reason: 'missing' })
    t.cleanup()
  })
})