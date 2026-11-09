/**
 * `md2img` — turn a report into one picture.
 *
 * This is the replacement for the merged-forward "process card" the old bot
 * sent: long content is not delivered as a wall of short messages and not as one
 * enormous text block, but as a single rendered card that reads like something a
 * person made.
 *
 * It is a *presentation* tool, so it is mounted on the router side only. A
 * worker produces markdown; Super decides that a person should see it.
 *
 * @module @super110/tool-md2img
 */

import { mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import Schema from '@deepseek-ai/schemastery'
import { markdownToHtml, pageHtml } from './markdown.ts'
import { playwrightRenderer, type HtmlRenderer } from './render.ts'

export * from './markdown.ts'
export * from './render.ts'

export const name = 'super110-tool-md2img'

export const inject = ['tools']

export interface Config {
  /** Page width in CSS pixels. */
  width: number
  /** Device pixel ratio for the screenshot. */
  scale: number
  /** Markdown beyond this is refused rather than rendered unreadably tall. */
  maxMarkdownChars: number
  timeoutMs: number
  /** Where rendered cards are written. Empty uses `<DSH_HOME>/super110/cards`. */
  outputDir: string
}

export const Config: Schema<Config> = Schema.object({
  width: Schema.natural()
    .min(320)
    .max(2000)
    .description('页面宽度')
    .comment('CSS 像素')
    .default(720),
  scale: Schema.natural()
    .min(1)
    .max(4)
    .description('像素密度')
    .comment('截图按几倍放大，越大越清晰也越大')
    .default(2),
  maxMarkdownChars: Schema.natural()
    .min(200)
    .description('字数上限')
    .comment('超过就拒绝，让人分节发几张图')
    .default(8000),
  timeoutMs: Schema.natural()
    .min(1000)
    .description('渲染超时')
    .comment('毫秒')
    .default(60_000),
  outputDir: Schema.string()
    .description('输出目录')
    .comment('留空用 DSH_HOME/super110/cards')
    .default(''),
})

function resolveOutputDir(configured: string): string {
  const trimmed = configured.trim()
  if (trimmed !== '') return resolve(trimmed)
  const home = process.env['DSH_HOME']?.trim()
  const base = home !== undefined && home !== '' ? home : join(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.', '.dsh')
  return join(base, 'super110', 'cards')
}

export interface ApplyOptions {
  /** Injected in tests so a render never needs a browser. */
  readonly render?: HtmlRenderer
}

/** Mount the tool. Exported with an options bag so a test can stub rendering. */
export function mount(ctx: Context, config: Config, options: ApplyOptions = {}): void {
  const outputDir = resolveOutputDir(config.outputDir)
  mkdirSync(outputDir, { recursive: true })
  const render = options.render ?? playwrightRenderer

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'md2img',
        description:
          '把一段 markdown 渲染成一张图片，返回本机路径。用于成篇内容（推导、教程、笔记、资料整理、带表格或代码的文档）：先渲染，再用 super110_reply 把路径放进 attachments 发出去，最后给一句话结论。日常聊天不要用。',
        timeoutMs: config.timeoutMs,
        parameters: {
          markdown: { type: 'string', required: true, description: '完整成文的 markdown，一次写完，不要只写片段。' },
          title: { type: 'string', description: '可选。卡片顶部的小标题。' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args) {
          const markdown = args.markdown ?? ''
          const chars = [...markdown].length
          if (chars === 0) {
            return { ok: false, reason: 'empty', message: 'markdown 不能为空。' } as unknown as JsonValue
          }
          if (chars > config.maxMarkdownChars) {
            return {
              ok: false,
              reason: 'too-long',
              message: '内容 ' + chars + ' 字超过上限 ' + config.maxMarkdownChars + ' 字，分节发几张图。',
            } as unknown as JsonValue
          }
          try {
            const html = pageHtml(markdownToHtml(markdown), args.title ?? '')
            const bytes = await render(html, {
              width: config.width,
              scale: config.scale,
              timeoutMs: config.timeoutMs,
            })
            const path = join(outputDir, 'card-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.png')
            await writeFile(path, bytes)
            return {
              ok: true,
              path,
              chars,
              bytes: bytes.length,
            } as unknown as JsonValue
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            return { ok: false, reason: 'render-failed', message: detail } as unknown as JsonValue
          }
        },
      }),
    ),
  )
}

/** The panel's settings-section registry, as much of it as this plugin uses. */
interface SettingsSections {
  register(section: {
    readonly id: string
    readonly title: string
    readonly order: number
    readonly entries: readonly string[]
  }): () => void
}

/**
 * Claim this plugin's section on the panel's settings page, when there is one.
 *
 * Structural and optional by design: a headless deployment has no panel, and a
 * tool must never fail to mount because nothing can render a settings page. The
 * entry is this package's bundle patch row id — the section is a view of a row
 * that already exists, not a new place config could live.
 *
 * @param ctx - the plugin context.
 */
function claimSettingsSection(ctx: Context): void {
  // Declared, not read once: a profile may mount the panel after this package,
  // and a one-shot read would then drop the section without a word.
  ctx.inject(['super110Settings'], (scope: Context) => {
    const getter = (scope as unknown as { get?: (name: string) => unknown }).get
    const registry = typeof getter === 'function'
      ? getter.call(scope, 'super110Settings') as SettingsSections | undefined
      : undefined
    if (registry === undefined) return
    const off = registry.register({
      id: 'md2img',
      title: '长文转图',
      order: 40,
      entries: ['super110-md2img'],
    })
    // Withdrawn on unload, so the settings page never lists a row that is gone.
    scope.effect(() => off)
  })
}

export function apply(ctx: Context, config: Config): void {
  claimSettingsSection(ctx)
  mount(ctx, config)
}
