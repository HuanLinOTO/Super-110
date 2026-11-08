/**
 * Reference pictures: where they come from, and how they become bytes.
 *
 * generate_image accepts four kinds of reference - a local absolute path, an
 * http(s) URL, a base64 data: URL, and 'session', the pictures attached to the
 * inbound message that triggered the turn. The last one cannot be guessed from
 * inside the tool: only the host knows which message is being answered, so the
 * host injects a SessionAttachmentResolver instead.
 *
 * @module @super110/tool-image-gen/refs
 */

import { readFileSync } from 'node:fs'
import { basename, extname, isAbsolute } from 'node:path'
import { mediaTypeOf } from './client.ts'

/** Containers the endpoint accepts. Anything else is refused here, before it costs a request. */
const MEDIA_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** File extension per accepted container. */
const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
}

/** The literal that means: the pictures the user attached to this message. */
export const SESSION_REF = 'session'

/** Where a resolved picture came from. */
export type RefSource = 'path' | 'http' | 'data' | 'session'

/** Why a reference could not be turned into a picture. Machine-readable, so the tool can report it. */
export type RefErrorCode =
  | 'empty-ref'
  | 'unknown-protocol'
  | 'not-absolute'
  | 'read-failed'
  | 'http-failed'
  | 'bad-data-url'
  | 'unsupported-media'
  | 'too-large'
  | 'no-session-images'

/** A reference that cannot be resolved. */
export class RefError extends Error {
  constructor(
    readonly code: RefErrorCode,
    detail: string,
  ) {
    super(detail)
    this.name = 'RefError'
  }
}

/** One reference picture, decoded and ready for the multipart form. */
export interface ResolvedRef {
  readonly bytes: Uint8Array
  /** Sniffed from the bytes, never trusted from a header or a URL suffix. */
  readonly mediaType: string
  /** The name handed to the endpoint in its multipart part. */
  readonly filename: string
  readonly source: RefSource
}

/**
 * Attachment paths of the inbound message being answered.
 *
 * Returns undefined when the host cannot see a message at all (a web turn, a
 * scheduled job), and an empty array when the message carried no pictures.
 * Either way 'session' has nothing to offer and the tool says so.
 */
export type SessionAttachmentResolver = () => readonly string[] | undefined

export interface RefResolverOptions {
  /** Largest acceptable picture, in bytes. */
  readonly maxRefBytes: number
  /** How many pictures a reference list may expand to; the rest is dropped. */
  readonly maxRefImages: number
  /** Budget for one remote read. */
  readonly timeoutMs: number
  /** Injected by the host; absent means 'session' is unavailable. */
  readonly session?: SessionAttachmentResolver
  /** Injected for tests. */
  readonly fetchImpl?: typeof fetch
}

/** Turn one reference into one or more decoded pictures, in order. */
export type RefResolver = (ref: string) => Promise<readonly ResolvedRef[]>

/**
 * Bind the options once, so the image client can call the resolver per reference.
 *
 * @param options - size limits, timeout, and the host-supplied session resolver.
 */
export function createRefResolver(options: RefResolverOptions): RefResolver {
  return (ref) => resolveRef(ref, options)
}

/**
 * Resolve one reference.
 *
 * @param ref - an absolute path, an http(s) URL, a base64 data: URL, or 'session'.
 * @param options - limits and the session resolver.
 * @returns at least one picture; 'session' is the only kind that can yield several.
 * @throws RefError when the reference is malformed, unreadable, too large, or an unsupported container.
 */
export async function resolveRef(ref: string, options: RefResolverOptions): Promise<readonly ResolvedRef[]> {
  const trimmed = ref.trim()
  const lower = trimmed.toLowerCase()
  if (trimmed === '') {
    throw new RefError('empty-ref', '参考图引用是空的。给本机绝对路径、http(s) URL、data URL 或 "session"。')
  }
  if (lower === SESSION_REF) return resolveSession(options)
  // data: first: its payload may look like anything, including a path.
  if (lower.startsWith('data:')) return [resolveDataUrl(trimmed, options)]
  if (lower.startsWith('http://') || lower.startsWith('https://')) return [await resolveHttp(trimmed, options)]
  const schemeEnd = trimmed.indexOf('://')
  if (schemeEnd > 0) {
    const scheme = trimmed.slice(0, schemeEnd).toLowerCase()
    throw new RefError(
      'unknown-protocol',
      '不支持的参考图协议 ' + scheme + '://。只支持本机绝对路径、http(s) URL、data URL 和 "session"。',
    )
  }
  return [resolvePath(trimmed, options)]
}

function resolvePath(path: string, options: RefResolverOptions): ResolvedRef {
  if (!isAbsolute(path)) {
    throw new RefError('not-absolute', '参考图必须是本机绝对路径，收到的是：' + path)
  }
  let bytes: Uint8Array
  try {
    bytes = readFileSync(path)
  } catch (error) {
    throw new RefError('read-failed', '读不到参考图 ' + path + '：' + describe(error))
  }
  return finish(bytes, basename(path), 'path', options)
}

async function resolveHttp(url: string, options: RefResolverOptions): Promise<ResolvedRef> {
  const doFetch = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('reference download timed out')), options.timeoutMs)
  try {
    const response = await doFetch(url, { signal: controller.signal })
    if (!response.ok) {
      throw new RefError('http-failed', '下载参考图失败（HTTP ' + response.status + '）：' + url)
    }
    // Refuse on the announced size before pulling the body into memory.
    const announced = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(announced) && announced > options.maxRefBytes) {
      throw new RefError('too-large', '参考图超过 ' + options.maxRefBytes + ' 字节上限：' + url)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    return finish(bytes, nameOfUrl(url), 'http', options)
  } catch (error) {
    if (error instanceof RefError) throw error
    throw new RefError('http-failed', '下载参考图失败：' + describe(error) + '（' + url + '）')
  } finally {
    clearTimeout(timer)
  }
}

function resolveDataUrl(ref: string, options: RefResolverOptions): ResolvedRef {
  const comma = ref.indexOf(',')
  if (comma < 0) throw new RefError('bad-data-url', 'data URL 缺少逗号分隔的正文。')
  const header = ref.slice('data:'.length, comma)
  if (!/;base64$/i.test(header)) {
    throw new RefError('bad-data-url', 'data URL 只支持 base64 编码，形如 data:image/png;base64,<数据>。')
  }
  const bytes = Uint8Array.from(Buffer.from(ref.slice(comma + 1), 'base64'))
  if (bytes.length === 0) throw new RefError('bad-data-url', 'data URL 解不出任何字节。')
  return finish(bytes, 'ref', 'data', options)
}

async function resolveSession(options: RefResolverOptions): Promise<readonly ResolvedRef[]> {
  const paths = options.session?.()
  if (paths === undefined || paths.length === 0) {
    throw new RefError(
      'no-session-images',
      '当前消息没有图片附件，"session" 取不到东西。请给出本机绝对路径、http(s) URL 或 data URL。',
    )
  }
  // A nested 'session' would describe the same message again; drop the hook so
  // the inner call fails loudly instead of looping.
  const inner: RefResolverOptions = {
    maxRefBytes: options.maxRefBytes,
    maxRefImages: options.maxRefImages,
    timeoutMs: options.timeoutMs,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  }
  const resolved: ResolvedRef[] = []
  for (const path of paths.slice(0, options.maxRefImages)) {
    for (const one of await resolveRef(path, inner)) resolved.push({ ...one, source: 'session' })
  }
  return resolved
}

/** Apply the shared limits, sniff the real container, and settle the file name. */
function finish(bytes: Uint8Array, name: string, source: RefSource, options: RefResolverOptions): ResolvedRef {
  if (bytes.length > options.maxRefBytes) {
    throw new RefError('too-large', '参考图 ' + name + ' 有 ' + bytes.length + ' 字节，超过 ' + options.maxRefBytes + ' 的上限。')
  }
  const mediaType = mediaTypeOf(bytes)
  if (!MEDIA_TYPES.has(mediaType)) {
    throw new RefError('unsupported-media', '参考图 ' + name + ' 是 ' + mediaType + '，只支持 png / jpeg / webp。')
  }
  return { bytes, mediaType, filename: withExtension(name, mediaType), source }
}

/** Give the part a name whose suffix matches the container the bytes really are. */
function withExtension(name: string, mediaType: string): string {
  const extension = EXTENSIONS[mediaType] ?? '.png'
  const base = basename(name)
  const stem = base.slice(0, base.length - extname(base).length)
  return (stem === '' ? 'ref' : stem) + extension
}

function nameOfUrl(url: string): string {
  try {
    const name = basename(new URL(url).pathname)
    return name === '' ? 'ref' : name
  } catch {
    return 'ref'
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
