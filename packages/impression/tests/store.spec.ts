import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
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
    impression: '说话很短，长回复会被他打断；别叫他「大佬」。',
    evidence: [{ id: 'super110-super#12', role: 'owner' }],
    updated: DATE,
    ...over,
  })
}

describe('ImpressionStore.write', () => {
  it('files a person under their id and reads one impression back', () => {
    const t = tree()
    const result = write(t.store)
    expect(result.ok).toBe(true)
    // A file a person can open, in a directory they already know: the key is the
    // id, the value is the paragraph, nothing else.
    const raw = readFileSync(join(t.dir, 'onebot-10001.md'), 'utf8')
    expect(raw).toContain('person: onebot:10001')
    expect(raw).toContain('说话很短，长回复会被他打断；别叫他「大佬」。')
    const hits = t.store.query('10001')
    expect(hits).toHaveLength(1)
    expect(hits[0]?.person).toBe('onebot:10001')
    expect(hits[0]?.name).toBe('小明')
    expect(hits[0]?.impression).toBe('说话很短，长回复会被他打断；别叫他「大佬」。')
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

  it('replaces the impression instead of growing it', () => {
    const t = tree()
    write(t.store)
    write(t.store, { impression: '只留这一段。', updated: '2026-12-07' })
    const [hit] = t.store.query('10001')
    expect(hit?.impression).toBe('只留这一段。')
    expect(hit?.updated).toBe('2026-12-07')
    t.cleanup()
  })

  it('keeps a paragraph as the model wrote it, minus the blank lines', () => {
    const t = tree()
    write(t.store, { impression: ' 第一句。\n\n  第二句，缩进被抹平。 \n' })
    const [hit] = t.store.query('10001')
    expect(hit?.impression).toBe('第一句。\n第二句，缩进被抹平。')
    t.cleanup()
  })

  it('clips an essay instead of storing a chapter', () => {
    const t = tree()
    const long = 'x'.repeat(2000)
    expect(write(t.store, { impression: long }).ok).toBe(true)
    const [hit] = t.store.query('10001')
    expect([...(hit?.impression ?? '')].length).toBe(1201)
    t.cleanup()
  })

  it('refuses a person with nothing worth keeping', () => {
    const t = tree()
    expect(write(t.store, { impression: '   ' })).toEqual({ ok: false, reason: 'empty' })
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
  it('answers a bare uid even when the file is keyed by platform:user_id', () => {
    const t = tree()
    write(t.store)
    write(t.store, { person: 'telegram:10001', name: '同号不同人' })
    const hits = t.store.query('10001')
    // Two platforms, two people: a uid is unique inside a platform and nowhere else.
    expect(hits.map((hit) => hit.person).sort()).toEqual(['onebot:10001', 'telegram:10001'])
    expect(t.store.query('onebot:10001')).toHaveLength(1)
    t.cleanup()
  })

  it('reads a dossier written before impressions were paragraphs as one', () => {
    const t = tree()
    mkdirSync(t.dir, { recursive: true })
    writeFileSync(
      join(t.dir, 'onebot-1.md'),
      [
        '---',
        'person: onebot:1',
        'name: 老的',
        'scope: platform',
        'status: active',
        'updated: 2026-12-01',
        '---',
        '',
        '- 一条旧观察',
        '- 另一条旧观察',
        '',
      ].join('\n'),
      'utf8',
    )
    const [hit] = t.store.query('onebot:1')
    // One file, one value: an old bullet list is still an impression, not a
    // second format the card has to know how to draw.
    expect(hit?.impression).toBe('一条旧观察；另一条旧观察')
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
