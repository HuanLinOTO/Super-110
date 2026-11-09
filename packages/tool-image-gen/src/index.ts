/**
 * `generate_image` — image production, with true editing when asked to edit.
 *
 * Production, not presentation: a worker uses it to put a picture into a report,
 * and Super uses it to answer "draw me …". Neither sends anything; sending is
 * `super110_reply`'s job, which is why this tool returns a path and nothing else.
 *
 * @module @super110/tool-image-gen
 */

import { mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import Schema from '@deepseek-ai/schemastery'
import { ImageClient, mediaTypeOf } from './client.ts'
import { RefError, createRefResolver } from './refs.ts'
import type { RefResolverOptions, SessionAttachmentResolver } from './refs.ts'

export * from './client.ts'
export * from './refs.ts'

export const name = 'super110-tool-image-gen'

export const inject = ['tools']

export interface Config {
  /** Image endpoint base; a trailing `/` or `/v1` is accepted. Usually a different host from the chat gateway. */
  endpoint: string
  /**
   * Environment variable holding the endpoint, read when `endpoint` is empty.
   *
   * Endpoints belong with keys, not with an agent preset: a preset that hard
   * codes a host cannot be shared between deployments, and the same preset is
   * mounted by every world that needs the tool.
   */
  endpointEnv: string
  /** Environment variable holding the key. Never the key itself. */
  apiKeyEnv: string
  model: string
  /** `edits` = multipart true editing; `reference` = input-as-reference generation. */
  editMode: 'edits' | 'reference'
  /** Whole-tool budget. A single generation takes 25–60 s. */
  timeoutMs: number
  requestTimeoutMs: number
  /** Retries for network/5xx only; a 4xx is never retried. */
  retry: number
  maxRefImages: number
  maxRefBytes: number
  /** Budget for fetching one http(s) reference picture. */
  refTimeoutMs: number
  defaultSize: string
  defaultQuality: string
  /** Where produced images are written. Empty uses `<DSH_HOME>/super110/images`. */
  outputDir: string
}

export const Config: Schema<Config> = Schema.object({
  endpoint: Schema.string()
    .description('图片端点')
    .comment('留空则读下面那个环境变量；通常和聊天网关不是同一台')
    .default(''),
  endpointEnv: Schema.string()
    .description('端点环境变量')
    .comment('端点写在环境里，才好跟着部署走')
    .default('SUPER110_IMAGE_ENDPOINT'),
  apiKeyEnv: Schema.string()
    .description('密钥环境变量')
    .comment('只写变量名，不要写密钥本身')
    .default('SUPER110_IMAGE_API_KEY'),
  model: Schema.string().description('模型').default('gpt-image-2.5-flare'),
  editMode: Schema.union(['edits', 'reference'])
    .description('改图方式')
    .comment('edits 真编辑；reference 把参考图当输入重新生成')
    .default('edits'),
  timeoutMs: Schema.natural()
    .min(1000)
    .description('总预算')
    .comment('毫秒，一次生成的整段预算')
    .default(600_000),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('单请求超时')
    .comment('毫秒')
    .default(240_000),
  retry: Schema.natural()
    .min(0)
    .max(3)
    .description('重试次数')
    .comment('只对网络错误和 5xx 重试，4xx 从不重试')
    .default(1),
  maxRefImages: Schema.natural()
    .min(0)
    .max(8)
    .description('参考图张数')
    .default(3),
  maxRefBytes: Schema.natural()
    .min(1)
    .description('参考图体积上限')
    .comment('字节')
    .default(8_388_608),
  refTimeoutMs: Schema.natural()
    .min(1000)
    .description('参考图下载超时')
    .comment('毫秒')
    .default(30_000),
  defaultSize: Schema.string()
    .description('默认尺寸')
    .comment('留空用模型自己的默认')
    .default(''),
  defaultQuality: Schema.string()
    .description('默认质量')
    .comment('留空用模型自己的默认')
    .default(''),
  outputDir: Schema.string()
    .description('输出目录')
    .comment('留空用 DSH_HOME/super110/images')
    .default(''),
})

function resolveOutputDir(configured: string): string {
  const trimmed = configured.trim()
  if (trimmed !== '') return resolve(trimmed)
  const home = process.env['DSH_HOME']?.trim()
  const base = home !== undefined && home !== '' ? home : join(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.', '.dsh')
  return join(base, 'super110', 'images')
}

/**
 * Host-side wiring. These are wires, not deployment facts, so they stay out of
 * Config: the host passes them in code.
 */
export interface MountOptions {
  /**
   * Attachment paths of the inbound message whose turn is running, or
   * `undefined` when the host is not answering a chat message.
   */
  readonly sessionAttachments?: SessionAttachmentResolver
}

let mountOptions: MountOptions = {}

/**
 * Wire the half of the tool that only the host can know.
 *
 * Call once; order relative to {@link apply} does not matter, because the hook
 * is read lazily on every `session` reference.
 *
 * @param options - the host-supplied hooks.
 */
export function configureImageGen(options: MountOptions): void {
  mountOptions = options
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
      id: 'image-gen',
      title: '图片生成',
      order: 30,
      entries: ['super110-image-gen'],
    })
    // Withdrawn on unload, so the settings page never lists a row that is gone.
    scope.effect(() => off)
  })
}

export function apply(ctx: Context, config: Config): void {
  // Claimed before the endpoint check: the config row exists whether or not the
  // tool can mount, and an unconfigured row is exactly what a person goes looking for.
  claimSettingsSection(ctx)
  const endpoint = config.endpoint.trim() !== '' ? config.endpoint.trim() : (process.env[config.endpointEnv] ?? '').trim()
  if (endpoint === '') {
    console.warn(
      '[super110/image-gen] no endpoint: set config.endpoint or ' + config.endpointEnv + '; generate_image will not be mounted',
    )
    return
  }
  const apiKey = (process.env[config.apiKeyEnv] ?? '').trim()
  if (apiKey === '') {
    console.warn(`[super110/image-gen] ${config.apiKeyEnv} is empty; generate_image will fail until it is set`)
  }

  // `"session"` means "the pictures on the message we are answering". The
  // orchestration core owns that fact, so it is asked through the service seam
  // instead of being guessed from a global — and a deployment without that seam
  // gets a clear "no images on this message" rather than a wrong path.
  configureImageGen({
    sessionAttachments: () => {
      const getter = (ctx as unknown as { get?: (service: string) => unknown }).get
      if (typeof getter !== 'function') return undefined
      const service = getter.call(ctx, 'super110') as { currentAttachments?: () => string[] } | undefined
      return service?.currentAttachments?.()
    },
  })

  const outputDir = resolveOutputDir(config.outputDir)
  mkdirSync(outputDir, { recursive: true })
  const refOptions: RefResolverOptions = {
    maxRefBytes: config.maxRefBytes,
    maxRefImages: config.maxRefImages,
    timeoutMs: config.refTimeoutMs,
    // Read the host hook lazily: the host may wire it after this plugin mounts.
    session: () => mountOptions.sessionAttachments?.(),
  }
  const client = new ImageClient({
    endpoint,
    apiKey,
    model: config.model,
    editMode: config.editMode,
    requestTimeoutMs: config.requestTimeoutMs,
    retry: config.retry,
    resolveRef: createRefResolver(refOptions),
  })

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'generate_image',
        description:
          '生成或编辑图片，返回本机文件路径（不会自动发给用户；要发就用 super110_reply 带上这个路径）。给了 images 就是编辑：默认走真编辑接口，尽量保留原图细节。',
        timeoutMs: config.timeoutMs,
        parameters: {
          prompt: { type: 'string', required: true, description: '画面描述；要保留什么、改什么，写清楚。' },
          images: {
            type: 'array',
            items: { type: 'string' },
            description: `可选，1~${config.maxRefImages} 张参考图：本机绝对路径、http(s) URL、data:image/...;base64, 数据，或 "session"（这条消息里用户自己发的图片）。传了就走编辑模式。`,
          },
          size: { type: 'string', description: '可选输出尺寸，如 1024x1024、1024x1536。不传则跟随第一张参考图比例。' },
          quality: { type: 'string', description: '可选：low / medium / high / auto。留空由服务端决定。' },
          input_fidelity: { type: 'string', description: '可选，编辑时传 high 让服务端更用力保留原图细节。' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args) {
          const references = (args.images ?? []).slice(0, config.maxRefImages)
          const size = (args.size ?? config.defaultSize).trim()
          const quality = (args.quality ?? config.defaultQuality).trim()
          const fidelity = (args.input_fidelity ?? '').trim()
          try {
            const result = await client.generate({
              prompt: args.prompt,
              ...(references.length === 0 ? {} : { images: references }),
              ...(size === '' ? {} : { size }),
              ...(quality === '' ? {} : { quality }),
              ...(fidelity === '' ? {} : { inputFidelity: fidelity }),
            })
            const extension = extname(result.mediaType) === '' ? '.png' : result.mediaType === 'image/jpeg' ? '.jpg' : '.png'
            const fileName = 'img-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + extension
            const path = join(outputDir, fileName)
            await writeFile(path, result.bytes)
            return {
              ok: true,
              path,
              mode: result.mode,
              media_type: mediaTypeOf(result.bytes),
              bytes: result.bytes.length,
              ...(result.size === undefined ? {} : { size: result.size }),
            } as unknown as JsonValue
          } catch (error) {
            if (error instanceof RefError) {
              return {
                ok: false,
                reason: 'bad-reference',
                code: error.code,
                message: error.message,
              } as unknown as JsonValue
            }
            const detail = error instanceof Error ? error.message : String(error)
            return { ok: false, reason: 'generate-failed', message: detail } as unknown as JsonValue
          }
        },
      }),
    ),
  )
}
