import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/store.ts'

const FIXED_NOW = new Date('2026-11-11T09:30:00Z')

interface Tree {
  readonly dir: string
  readonly store: MemoryStore
  readonly cleanup: () => void
}

function tree(): Tree {
  const dir = mkdtempSync(join(tmpdir(), 'memory-store-'))
  return {
    dir,
    store: new MemoryStore({ root: dir, now: () => FIXED_NOW }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function writeIndex(dir: string, names: readonly string[]): void {
  writeFileSync(
    join(dir, 'MEMORY.md'),
    ['# 记忆索引', '', '## 排查', ...names.map((name) => '- ' + name + ' → topics/some-slug.md')].join('\n'),
    'utf8',
  )
}

function topic(dir: string, slug: string, frontmatter: readonly string[], body: string): void {
  mkdirSync(join(dir, 'topics'), { recursive: true })
  writeFileSync(join(dir, 'topics', slug + '.md'), ['---', ...frontmatter, '---', '', body].join('\n'), 'utf8')
}

describe('MemoryStore layout', () => {
  it('creates the directories a writer needs', () => {
    const t = tree()
    for (const name of ['topics', 'skills', 'inbox']) {
      expect(existsSync(join(t.dir, name))).toBe(true)
    }
    t.cleanup()
  })
})

describe('MemoryStore.index', () => {
  it('lists topic names and nothing else', () => {
    const t = tree()
    writeIndex(t.dir, ['功能不工作时先分层定位', '主人说太长时压到 15 字'])
    const text = t.store.index()
    expect(text).toContain('功能不工作时先分层定位')
    expect(text).toContain('主人说太长时压到 15 字')
    // §5: the injection is an index — no paths, no bodies.
    expect(text).not.toContain('topics/')
    expect(text).not.toContain('.md')
    t.cleanup()
  })

  it('stops at twenty lines', () => {
    const t = tree()
    writeIndex(t.dir, Array.from({ length: 30 }, (_, index) => '主题' + String(index + 1).padStart(2, '0')))
    const lines = t.store.index().split('\n')
    expect(lines.length).toBeLessThanOrEqual(20)
    expect(lines.length).toBeGreaterThan(1)
    t.cleanup()
  })

  it('stops at six hundred characters', () => {
    const t = tree()
    writeIndex(t.dir, Array.from({ length: 30 }, () => '一个相当长的主题名称用来把注入体积顶到上限之外'))
    const text = t.store.index()
    expect(text.length).toBeLessThanOrEqual(600)
    expect(text.length).toBeGreaterThan(0)
    t.cleanup()
  })

  it('injects nothing when there is no index yet', () => {
    const t = tree()
    expect(t.store.index()).toBe('')
    t.cleanup()
  })
})

describe('MemoryStore.hint', () => {
  it('points at this thread\'s memories by name', () => {
    const t = tree()
    topic(t.dir, 'a', ['topic: 甲群规矩', 'status: active', 'scope: thread', 'thread: onebot/1/group:111'], '正文')
    const hint = t.store.hint('onebot/1/group:111')
    expect(hint).toBe('<memory hint>这个话题有 1 条记忆：甲群规矩</memory>')
    t.cleanup()
  })

  it('answers the plan\'s colon form and the core\'s slash form alike', () => {
    const t = tree()
    topic(t.dir, 'a', ['topic: 甲群规矩', 'status: active', 'scope: thread', 'thread: onebot:1:group:111'], '正文')
    expect(t.store.hint('onebot/1/group:111')).toContain('甲群规矩')
    t.cleanup()
  })

  it('says nothing for a thread without memories', () => {
    const t = tree()
    topic(t.dir, 'a', ['topic: 别群的规矩', 'status: active', 'scope: thread', 'thread: onebot/1/group:999'], '正文')
    expect(t.store.hint('onebot/1/group:111')).toBe('')
    expect(t.store.hint('')).toBe('')
    t.cleanup()
  })
})

describe('MemoryStore.appendInbox', () => {
  it('lands one json line in today\'s file', () => {
    const t = tree()
    t.store.appendInbox('主人今天更喜欢短回复')
    const files = readdirSync(join(t.dir, 'inbox'))
    expect(files).toEqual(['2026-11-11.jsonl'])
    const entries = readFileSync(join(t.dir, 'inbox', files[0] ?? ''), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(entries).toHaveLength(1)
    expect(entries[0].text).toBe('主人今天更喜欢短回复')
    expect(entries[0].at).toBe(FIXED_NOW.toISOString())
    t.cleanup()
  })

  it('appends rather than replacing, and folds newlines into one line', () => {
    const t = tree()
    t.store.appendInbox('第一件事')
    t.store.appendInbox('第二件事\n第三行')
    t.store.appendInbox('   ')
    const raw = readFileSync(join(t.dir, 'inbox', '2026-11-11.jsonl'), 'utf8').trim().split('\n')
    expect(raw).toHaveLength(2)
    expect(JSON.parse(raw[1] ?? '').text).toBe('第二件事 第三行')
    t.cleanup()
  })
})
