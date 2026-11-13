/**
 * Landing inbound pictures on disk.
 *
 * A source can only hand over what its platform gave it, and for most of them
 * that is a URL: the picture lives on Tencent's CDN, not in this process. The
 * model does have a way to look at one — `read_image`, mounted read-only in the
 * router preset — but it takes a path, and
 * `https://multiapi.qq.com/...?term=2` is not one. Without this step a person
 * sending a screenshot gets answered about "[图片]" and nothing else, which is a
 * bot pretending not to see.
 *
 * Failure is silent on purpose. A picture that will not download must not cost
 * the person their message: the attachment keeps its URL, the text still
 * arrives, and the model asks instead of inventing what was in it.
 *
 * @module @super110/core/inbound/land
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AttachmentRef } from '../domain/model.ts'

/** How many bytes of one picture will be kept. */
export const LAND_MAX_BYTES = 10 * 1024 * 1024

/** How long one download may take before the picture is given up on. */
export const LAND_TIMEOUT_MS = 15_000

export interface LandingOptions {
  /** Directory the bytes land in; created on first use. */
  readonly dir: string
  /** Overridable for tests, and for a deployment with a slow CDN. */
  readonly maxBytes?: number
  readonly timeoutMs?: number
  /** Injected so a test can answer without a network. */
  readonly fetch?: typeof globalThis.fetch
}

/**
 * A raster format this is willing to hand to `read_image`.
 *
 * Sniffed from the bytes rather than trusted from a suffix or a header: a CDN
 * that answers 403 does it with an HTML page, and a ".png" full of HTML is an
 * image `read_image` fails on later, in a place with no connection to the
 * cause.
 */
interface Format {
  readonly extension: string
  readonly mediaType: string
}

function sniff(bytes: Uint8Array): Format | undefined {
  const at = (index: number): number => bytes[index] ?? -1
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
    return { extension: '.png', mediaType: 'image/png' }
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    return { extension: '.jpg', mediaType: 'image/jpeg' }
  }
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) {
    return { extension: '.gif', mediaType: 'image/gif' }
  }
  if (
    at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 &&
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50
  ) {
    return { extension: '.webp', mediaType: 'image/webp' }
  }
  return undefined
}

/** Read one URL, or nothing when it is too big, too slow, or not there. */
async function download(url: string, options: LandingOptions): Promise<Uint8Array | undefined> {
  const doFetch = options.fetch ?? globalThis.fetch
  const maxBytes = options.maxBytes ?? LAND_MAX_BYTES
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LAND_TIMEOUT_MS)
  try {
    const response = await doFetch(url, { signal: controller.signal })
    if (!response.ok) return undefined
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > maxBytes) return undefined
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.byteLength > maxBytes ? undefined : bytes
  } catch {
    // A CDN that times out is weather, not a bug: the message still goes out.
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Give one attachment a local path, if it can have one.
 *
 * Content-addressed so the same picture sent twice costs one file, and so a
 * later turn that re-reads the session finds the bytes exactly where the
 * transcript says they are.
 */
async function landOne(entry: AttachmentRef, options: LandingOptions): Promise<AttachmentRef> {
  if (entry.kind !== 'image' || entry.path !== undefined) return entry
  const url = entry.url
  if (url === undefined || !/^https?:\/\//i.test(url)) return entry
  const bytes = await download(url, options)
  if (bytes === undefined) return entry
  const format = sniff(bytes)
  if (format === undefined) return entry
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const path = join(options.dir, digest + format.extension)
  try {
    await mkdir(options.dir, { recursive: true })
    await writeFile(path, bytes)
  } catch {
    return entry
  }
  return { ...entry, path, mediaType: entry.mediaType ?? format.mediaType, bytes: bytes.byteLength }
}

/**
 * Land every picture in one inbound message.
 *
 * Anything that is already a file, is not a picture, or cannot be fetched comes
 * back untouched and in place, so the caller can pass the result on without
 * checking which entries changed.
 *
 * @param attachments - what the source delivered.
 * @param options - where to land them, and how hard to try.
 * @returns one entry per input, in the same order.
 */
export async function landImages(
  attachments: readonly AttachmentRef[],
  options: LandingOptions,
): Promise<AttachmentRef[]> {
  return Promise.all(attachments.map((entry) => landOne(entry, options)))
}
