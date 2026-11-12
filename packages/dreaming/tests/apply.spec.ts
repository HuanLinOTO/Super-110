import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore } from '@super110/memory'
import { applyChanges, parseChanges, renderChangelog } from '../src/apply.ts'

const roots: string[] = []

function fresh(): MemoryStore {
  const root = mkdtempSync(join(tmpdir(), 'super110-memory-'))
  roots.push(root)
  return new MemoryStore({ root })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const CHANGE = `## 变更 1

action: add
topic: 群里发长文被纠正
scope: thread
thread: onebot/default/group:747348481
evidence: [evt_1, evt_2]
原因：两句 owner 证据，跨两天

当同一个群里同一个人连续两次说「太长了」，下一条回复压到 15 字以内
`

describe('parseChanges', () => {
  it('reads one block into an action, a topic, and the instruction', () => {
    const [change] = parseChanges(CHANGE)
    expect(change?.action).toBe('add')
    expect(change?.topic).toBe('群里发长文被纠正')
    expect(change?.scope).toBe('thread')
    expect(change?.thread).toBe('onebot/default/group:747348481')
    expect(change?.evidence.map((item) => item.id)).toEqual(['evt_1', 'evt_2'])
    expect(change?.body).toContain('15 字以内')
    expect(change?.reason).toContain('两天')
  })

  // Guessing either one writes a rule into the wrong file, which is worse than
  // losing the proposal.
  it('drops a block that names no action or no topic', () => {
    expect(parseChanges('## 变更 1\n\naction: add\n\n当……时，……')).toEqual([])
    expect(parseChanges('## 变更 1\n\ntopic: 某主题\n\n当……时，……')).toEqual([])
  })

  it('reads nothing out of a "no change this time" file', () => {
    expect(parseChanges('本轮无变更')).toEqual([])
  })

  it('keeps several blocks in order', () => {
    const two = CHANGE + '\n## 变更 2\n\naction: delete\ntopic: 旧的\n原因：被证伪\n'
    expect(parseChanges(two).map((change) => change.action)).toEqual(['add', 'delete'])
  })
})

describe('applyChanges', () => {
  it('writes a topic, indexes it, and reports it as new', () => {
    const store = fresh()
    const [result] = applyChanges(parseChanges(CHANGE), { store, lastSeen: '2026-11-12' })
    expect(result?.ok).toBe(true)
    expect(result?.detail).toContain('新建')
    const file = join(store.root, 'topics', '群里发长文被纠正.md')
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('status: active')
    expect(text).toContain('id: evt_1')
    expect(readFileSync(join(store.root, 'MEMORY.md'), 'utf8')).toContain('群里发长文被纠正')
    // The index is what actually reaches the prompt.
    expect(store.index()).toContain('群里发长文被纠正')
  })

  it('rewrites in place when the topic already exists, rather than filing a second copy', () => {
    const store = fresh()
    applyChanges(parseChanges(CHANGE), { store, lastSeen: '2026-11-12' })
    const update = CHANGE.replace('action: add', 'action: update').replace('15 字以内', '10 字以内')
    const [result] = applyChanges(parseChanges(update), { store, lastSeen: '2026-11-13' })
    expect(result?.ok).toBe(true)
    expect(result?.detail).toContain('改写')
    const text = readFileSync(join(store.root, 'topics', '群里发长文被纠正.md'), 'utf8')
    expect(text).toContain('10 字以内')
    expect(text).not.toContain('15 字以内')
  })

  // §6: memory is never physically deleted, which is what makes a wrong
  // forgetting recoverable.
  it('retires a topic instead of deleting it, and takes it out of the index', () => {
    const store = fresh()
    applyChanges(parseChanges(CHANGE), { store, lastSeen: '2026-11-12' })
    const [result] = applyChanges(parseChanges('## 变更 1\n\naction: delete\ntopic: 群里发长文被纠正\n原因：证伪了\n'), {
      store,
      lastSeen: '2026-11-13',
    })
    expect(result?.ok).toBe(true)
    const text = readFileSync(join(store.root, 'topics', '群里发长文被纠正.md'), 'utf8')
    expect(text).toContain('status: superseded')
    expect(text).toContain('15 字以内')
    expect(store.index()).not.toContain('群里发长文被纠正')
  })

  it("refuses a topic the owner asked to forget", () => {
    const store = fresh()
    writeFileSync(join(store.root, 'tombstones.md'), '- 群里发长文被纠正\n', 'utf8')
    const [result] = applyChanges(parseChanges(CHANGE), { store, lastSeen: '2026-11-12' })
    expect(result?.ok).toBe(false)
    expect(result?.detail).toBe('tombstoned')
  })

  it('refuses a write with no instruction, instead of filing an empty rule', () => {
    const store = fresh()
    const empty = '## 变更 1\n\naction: add\ntopic: 空主题\n原因：没写正文\n'
    const [result] = applyChanges(parseChanges(empty), { store, lastSeen: '2026-11-12' })
    expect(result?.ok).toBe(false)
    expect(result?.detail).toBe('没有正文')
  })
})

describe('renderChangelog', () => {
  it('says what each change did, so a person can audit the night', () => {
    const text = renderChangelog('2026-11-12', [
      { action: 'add', topic: '甲', ok: true, detail: '新建 /tmp/甲.md' },
      { action: 'delete', topic: '乙', ok: false, detail: '没有这个主题' },
    ])
    expect(text).toContain('2026-11-12')
    expect(text).toContain('✓ add 甲')
    expect(text).toContain('✗ delete 乙')
  })

  it('writes nothing when nothing was attempted', () => {
    expect(renderChangelog('2026-11-12', [])).toBe('')
  })
})
