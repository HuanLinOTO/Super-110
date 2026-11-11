import { describe, expect, it } from 'vitest'
import { parseFrontmatter } from '../src/frontmatter.ts'

const lines = (...parts: string[]): string => parts.join('\n')

describe('parseFrontmatter', () => {
  it('reads scalar fields', () => {
    const { meta, body } = parseFrontmatter(
      lines(
        '---',
        'topic: 功能不工作时先分层定位',
        'kind: rule',
        'status: active',
        'last_seen: 2026-11-11',
        'salience: 0.72',
        '---',
        '',
        '当主人报告某个功能不工作时，先列三种可能逐层验证。',
      ),
    )
    expect(meta['topic']).toBe('功能不工作时先分层定位')
    expect(meta['kind']).toBe('rule')
    expect(meta['last_seen']).toBe('2026-11-11')
    expect(meta['salience']).toBe('0.72')
    expect(body.trim()).toBe('当主人报告某个功能不工作时，先列三种可能逐层验证。')
  })

  it('reads a multi-line list as evidence ids', () => {
    const { meta } = parseFrontmatter(
      lines('---', 'topic: x', 'evidence:', '  - evt_1109_config_row', '  - evt_1110_bottest_issue1', '---', 'body'),
    )
    expect(meta['evidence']).toEqual([{ id: 'evt_1109_config_row' }, { id: 'evt_1110_bottest_issue1' }])
  })

  it('reads inline objects with roles', () => {
    const { meta } = parseFrontmatter(
      lines('---', 'topic: x', 'evidence:', '  - { id: evt_7f2a, role: owner }', '  - { id: evt_7f2b, role: member }', '---', 'b'),
    )
    expect(meta['evidence']).toEqual([
      { id: 'evt_7f2a', role: 'owner' },
      { id: 'evt_7f2b', role: 'member' },
    ])
  })

  it('leaves absent fields absent instead of inventing them', () => {
    const { meta, body } = parseFrontmatter(lines('---', 'topic: 只有主题', '---', '正文'))
    expect(meta['topic']).toBe('只有主题')
    expect(meta['status']).toBeUndefined()
    expect(meta['evidence']).toBeUndefined()
    expect(body.trim()).toBe('正文')
  })

  it('treats a file without a block as pure body', () => {
    const text = '没有 frontmatter 的一段话\n第二行'
    const { meta, body } = parseFrontmatter(text)
    expect(meta).toEqual({})
    expect(body).toBe(text)
  })

  it('unquotes quoted scalars and keeps their colons', () => {
    const { meta } = parseFrontmatter(
      lines('---', 'thread: "onebot:3509949348:group:876543210"', "scope: 'thread'", '---', 'b'),
    )
    expect(meta['thread']).toBe('onebot:3509949348:group:876543210')
    expect(meta['scope']).toBe('thread')
  })

  it('reads a CRLF file', () => {
    const { meta, body } = parseFrontmatter(['---', 'topic: crlf', '---', 'body'].join('\r\n'))
    expect(meta['topic']).toBe('crlf')
    expect(body.trim()).toBe('body')
  })

  it('ignores a listing that belongs to no key', () => {
    const { meta } = parseFrontmatter(lines('---', '  - orphan', 'topic: y', '---', 'b'))
    expect(meta).toEqual({ topic: 'y' })
  })
})
