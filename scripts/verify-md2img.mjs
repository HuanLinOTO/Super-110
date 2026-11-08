#!/usr/bin/env node
/**
 * Render a real card through the real browser backend.
 *
 * Unit tests prove the tool's contract with an injected renderer; this proves
 * that markup, CSS and Chromium agree on an image a person would read. The
 * markdown lives in a fixture file so no shell or template escaping stands
 * between the source text and the renderer.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { markdownToHtml, pageHtml } from '../packages/tool-md2img/lib/markdown.js'
import { playwrightRenderer } from '../packages/tool-md2img/lib/render.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = process.argv.includes('--smoke')
  ? join(here, 'fixtures', 'card-smoke.md')
  : join(here, 'fixtures', 'card-report.md')
const outIndex = process.argv.indexOf('--out')
const outDir = resolve(outIndex >= 0 ? process.argv[outIndex + 1] : 'tmp-md2img')

const markdown = readFileSync(fixture, 'utf8')
mkdirSync(outDir, { recursive: true })
const html = pageHtml(markdownToHtml(markdown), fixture.includes('smoke') ? '自检' : '排查结论')
const started = Date.now()
const bytes = await playwrightRenderer(html, { width: 720, scale: 2, timeoutMs: 60000 })
const path = join(outDir, fixture.includes('smoke') ? 'card-smoke.png' : 'card-report.png')
writeFileSync(path, bytes)

const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50
console.log(JSON.stringify({ ok: isPng, path, bytes: bytes.length, ms: Date.now() - started }, null, 2))
process.exit(isPng ? 0 : 1)
