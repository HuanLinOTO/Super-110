import { describe, expect, it } from 'vitest'
import { escapeHtml, markdownToHtml, pageHtml } from '../src/markdown.ts'

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1

describe('markdownToHtml', () => {
  it('renders a GFM table as a real table, not as pipe text', () => {
    const html = markdownToHtml('| 项 | 值 |\n| --- | --- |\n| 延迟 | 12ms |')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>项</th>')
    expect(html).toContain('<td>延迟</td>')
    expect(html).not.toContain('| --- |')
  })

  it('renders GFM strikethrough', () => {
    expect(markdownToHtml('~~已废弃~~ 结论')).toContain('<del>已废弃</del>')
  })

  it('keeps the nesting of a nested list', () => {
    const html = markdownToHtml('- 一级\n  - 二级\n    1. 三级')
    expect(count(html, '<ul')).toBe(2)
    expect(html).toContain('<ol>')
    expect(html).toContain('<li>三级</li>')
  })

  it('carries the fence language onto the code block', () => {
    const html = markdownToHtml('```ts\nconst a = 1 < 2\n```')
    expect(html).toContain('<pre data-lang="ts">')
    expect(html).toContain('class="language-ts"')
    expect(html).toContain('const a = 1 &lt; 2')
  })

  it('renders inline math to KaTeX markup at parse time', () => {
    const html = markdownToHtml('勾股定理 $a^2+b^2=c^2$ 成立')
    expect(html).toContain('class="katex"')
    expect(html).toContain('勾股定理')
    expect(html).not.toContain('$a^2')
  })

  it('renders a display formula as its own centred block', () => {
    const html = markdownToHtml('$$\n\\frac{1}{2}\n$$')
    expect(html).toContain('class="katex-display"')
    expect(html).toContain('mfrac')
  })

  it('leaves a price alone instead of turning it into a formula', () => {
    expect(markdownToHtml('报价 $5 和 $10 两档')).not.toContain('class="katex"')
  })

  it('turns a mermaid fence into a diagram placeholder carrying its source', () => {
    const html = markdownToHtml('```mermaid\ngraph TD\n  A --> B\n```')
    expect(html).toContain('class="mermaid"')
    expect(html).toContain('data-source="graph TD')
    expect(html).toContain('A --&gt; B')
    expect(html).not.toContain('<pre data-lang="mermaid">')
  })

  it('escapes raw block HTML instead of trusting it', () => {
    const html = markdownToHtml('<div onclick="alert(1)">x</div>\n\n<script>alert(2)</script>')
    expect(html).not.toContain('<div onclick')
    expect(html).not.toContain('<script')
    expect(html).toContain('&lt;script&gt;')
  })

  it('escapes inline HTML in the middle of a paragraph', () => {
    const html = markdownToHtml('正常 <img src=x onerror=alert(1)> 文本')
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
  })

  it('drops a remote image and keeps its alt text: a card loads nothing', () => {
    const html = markdownToHtml('![架构图](https://example.com/a.png)')
    expect(html).not.toContain('<img')
    expect(html).toContain('架构图')
  })

  it('keeps an http link and refuses a script-protocol one', () => {
    const html = markdownToHtml('[文档](https://example.com) [坏](javascript:alert(1))')
    expect(html).toContain('<a href="https://example.com">文档</a>')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('坏')
  })
})

describe('pageHtml', () => {
  it('keeps the card shell and escapes the title', () => {
    const html = pageHtml(markdownToHtml('# 标题'), '<排查>')
    expect(html).toContain('class="card"')
    expect(html).toContain('<div class="title">&lt;排查&gt;</div>')
    expect(html).toContain('<h1>标题</h1>')
  })

  it('stays tiny when the document needs neither math nor a diagram', () => {
    const html = pageHtml(markdownToHtml('# 标题\n\n正文'))
    expect(html.length).toBeLessThan(20_000)
    expect(html).not.toContain('KaTeX_Main')
    expect(html).not.toContain('globalThis["mermaid"]')
    expect(html).not.toContain('data-mermaid')
  })

  it('embeds the KaTeX stylesheet and woff2 faces only when the card has formulas', () => {
    const html = pageHtml(markdownToHtml('行内 $x$ 与\n\n$$\n\\sum_i i\n$$'))
    expect(html).toContain('font-family:KaTeX_Main')
    expect(html).toContain('data:font/woff2;base64,')
    // Only the faces body text reaches; the rest is left to the system font.
    expect(count(html, 'data:font/woff2;base64,')).toBeLessThanOrEqual(14)
    // No relative font path may survive: the page has no base URL to resolve one.
    expect(html).not.toContain('url(fonts/')
  })

  it('embeds the diagram bundle and its boot only when the card has a diagram', () => {
    const html = pageHtml(markdownToHtml('```mermaid\ngraph TD\n  A --> B\n```'))
    expect(html).toContain('globalThis["mermaid"]')
    expect(html).toContain('data-mermaid="pending"')
    expect(html).toContain('window.__md2imgDemote')
    // The bundle must not close its own script element early.
    expect(count(html, '</script')).toBe(2)
  })
})

describe('escapeHtml', () => {
  it('escapes every character that can end a text node or attribute', () => {
    expect(escapeHtml('<a href="x">\'&\'</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;')
  })
})
