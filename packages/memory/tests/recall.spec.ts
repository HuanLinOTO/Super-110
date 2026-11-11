import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/store.ts'

interface Tree {
  readonly dir: string
  readonly store: MemoryStore
  readonly add: (slug: string, frontmatter: readonly string[], body: string) => void
  readonly cleanup: () => void
}

function tree(): Tree {
  const dir = mkdtempSync(join(tmpdir(), 'memory-recall-'))
  mkdirSync(join(dir, 'topics'), { recursive: true })
  return {
    dir,
    store: new MemoryStore({ root: dir }),
    add: (slug, frontmatter, body) => {
      writeFileSync(join(dir, 'topics', slug + '.md'), ['---', ...frontmatter, '---', '', body].join('\n'), 'utf8')
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('MemoryStore.recall', () => {
  it('returns the metadata of a topic the query is about', () => {
    const t = tree()
    t.add(
      'triage-layers',
      ['topic: 功能不工作时先分层定位', 'kind: rule', 'status: active', 'scope: thread', 'last_seen: 2026-11-11',
        'evidence:', '  - { id: evt_7f2a, role: owner }'],
      '当主人报告某个功能不工作时，先分层验证再动代码。',
    )
    const hits = t.store.recall('功能不工作')
    expect(hits).toHaveLength(1)
    const [hit] = hits
    expect(hit?.topic).toBe('功能不工作时先分层定位')
    expect(hit?.status).toBe('active')
    expect(hit?.scope).toBe('thread')
    expect(hit?.last_seen).toBe('2026-11-11')
    expect(hit?.evidence).toEqual([{ id: 'evt_7f2a', role: 'owner' }])
    expect(hit?.gist.startsWith('当主人报告某个功能不工作时')).toBe(true)
    // The path a model is told to read must be a file that exists.
    expect(existsSync(hit?.path ?? '')).toBe(true)
    t.cleanup()
  })

  it('ranks a topic-name hit above a body mention', () => {
    const t = tree()
    t.add('a', ['topic: 部署口径', 'status: active', 'last_seen: 2026-11-01'], '部署前先问 owner。')
    t.add('b', ['topic: 发布流程', 'status: active', 'last_seen: 2026-11-09'], '部署要发公告。')
    const hits = t.store.recall('部署')
    expect(hits.map((hit) => hit.topic)).toEqual(['部署口径', '发布流程'])
    t.cleanup()
  })

  it('keeps superseded and archived topics out of the answer', () => {
    const t = tree()
    t.add('old', ['topic: 旧规则', 'status: superseded', 'superseded_by: topics/new.md'], '关于部署的旧规则。')
    t.add('gone', ['topic: 归档规则', 'status: archived'], '关于部署的归档规则。')
    t.add('live', ['topic: 现行规则', 'status: active'], '关于部署的现行规则。')
    expect(t.store.recall('部署').map((hit) => hit.topic)).toEqual(['现行规则'])
    t.cleanup()
  })

  it('carries the body only for a single active hit', () => {
    const single = tree()
    single.add('one', ['topic: 单条命中', 'status: active'], '这条正文应该一起返回。')
    const [hit] = single.store.recall('单条命中')
    expect(hit?.body).toBe('这条正文应该一起返回。')
    single.cleanup()

    const many = tree()
    many.add('one', ['topic: 多条命中甲', 'status: active'], '甲的正文。')
    many.add('two', ['topic: 多条命中乙', 'status: active'], '乙的正文。')
    const both = many.store.recall('多条命中')
    expect(both).toHaveLength(2)
    expect(both.every((entry) => entry.body === undefined)).toBe(true)
    many.cleanup()
  })

  it('withholds the body when the single hit is only provisional', () => {
    const t = tree()
    t.add('draft', ['topic: 临时结论', 'status: provisional'], '还没被真实任务验证过的结论。')
    const [hit] = t.store.recall('临时结论')
    expect(hit?.status).toBe('provisional')
    expect(hit?.body).toBeUndefined()
    t.cleanup()
  })

  it('leaves other threads out when the caller names its own', () => {
    const t = tree()
    t.add('mine', ['topic: 甲群规矩', 'status: active', 'scope: thread', 'thread: onebot/1/group:111'], '记忆：甲群的规矩。')
    t.add('other', ['topic: 乙群规矩', 'status: active', 'scope: thread', 'thread: onebot/1/group:222'], '记忆：乙群的规矩。')
    t.add('global', ['topic: 全局规矩', 'status: active', 'scope: global'], '记忆：全局的规矩。')
    const scoped = t.store.recall('记忆', 'onebot:1:group:111').map((hit) => hit.topic)
    expect(scoped).toContain('甲群规矩')
    expect(scoped).toContain('全局规矩')
    expect(scoped).not.toContain('乙群规矩')
    // Without a thread the model is asking the library, not this conversation.
    expect(t.store.recall('记忆')).toHaveLength(3)
    t.cleanup()
  })

  it('answers with at most three hits', () => {
    const t = tree()
    for (const slug of ['a', 'b', 'c', 'd']) {
      t.add(slug, ['topic: 规则' + slug, 'status: active'], '同一条规则，编号 ' + slug)
    }
    expect(t.store.recall('规则')).toHaveLength(3)
    t.cleanup()
  })

  it('answers nothing for an empty query', () => {
    const t = tree()
    t.add('a', ['topic: 规则', 'status: active'], '规则正文')
    expect(t.store.recall('   ')).toEqual([])
    t.cleanup()
  })
})
