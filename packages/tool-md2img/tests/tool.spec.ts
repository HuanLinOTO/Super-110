import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Config, mount } from '../src/index.ts'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function harness(options: { fail?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'md2img-'))
  const registered: { name: string; execute: (args: { markdown?: string; title?: string }) => Promise<unknown> }[] = []
  const ctx = {
    tools: {
      register: (definition: { name: string; execute: (args: { markdown?: string; title?: string }) => Promise<unknown> }) => {
        registered.push(definition)
        return () => {}
      },
    },
    effect: (fn: () => unknown) => fn(),
  } as unknown as Context

  // 200 is the schema's floor; the cap tests below render one character more.
  const config = Config({ outputDir: dir, maxMarkdownChars: 200 }) as unknown as {
    width: number
    scale: number
    maxMarkdownChars: number
    timeoutMs: number
    outputDir: string
  }

  mount(ctx, config as never, {
    render: async (html) => {
      if (options.fail === true) throw new Error('no chromium here')
      // The tool must persist exactly what the renderer produced.
      expect(html).toContain('class="card"')
      return PNG
    },
  })
  return { dir, tool: registered[0], cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('md2img tool', () => {
  it('registers under the name the prompt tells the model to call', () => {
    const h = harness()
    expect(h.tool?.name).toBe('md2img')
    h.cleanup()
  })

  it('renders and writes a file, returning its path', async () => {
    const h = harness()
    const result = (await h.tool?.execute({ markdown: '# 标题\n\n正文' })) as { ok: boolean; path: string }
    expect(result.ok).toBe(true)
    expect(existsSync(result.path)).toBe(true)
    expect(readFileSync(result.path).length).toBe(PNG.length)
    h.cleanup()
  })

  it('refuses an empty document instead of writing a blank card', async () => {
    const h = harness()
    const result = (await h.tool?.execute({ markdown: '' })) as { ok: boolean; reason: string }
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('empty')
    h.cleanup()
  })

  it('refuses content past the cap and says to split it, rather than rendering an unreadable strip', async () => {
    const h = harness()
    const result = (await h.tool?.execute({ markdown: '字'.repeat(201) })) as { ok: boolean; reason: string; message: string }
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('too-long')
    expect(result.message).toContain('分节')
    h.cleanup()
  })

  it('reports a renderer failure as a tool result, not as a thrown error', async () => {
    const h = harness({ fail: true })
    const result = (await h.tool?.execute({ markdown: '# x' })) as { ok: boolean; reason: string; message: string }
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('render-failed')
    expect(result.message).toContain('chromium')
    h.cleanup()
  })
})
