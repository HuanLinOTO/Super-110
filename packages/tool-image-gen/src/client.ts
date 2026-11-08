/**
 * The image endpoint, driven the way the existing production bot drives it.
 *
 * The important detail is `editMode`. `/v1/images/edits` is a multipart request
 * that edits the supplied picture — it keeps the original's detail. The
 * `reference` fallback posts the picture as an input to a fresh generation,
 * which is the same prompt with a looser grip on what was there before. Only the
 * first is a true edit, so only the first is the default.
 *
 * @module @super110/tool-image-gen/client
 */

import type { RefResolver, ResolvedRef } from './refs.ts'

/** What the caller asked for. */
export interface ImageRequest {
  readonly prompt: string
  /** Local paths of reference pictures, in order. */
  readonly images?: readonly string[]
  readonly size?: string
  readonly quality?: string
  /** Ask the endpoint to hold on to input detail harder (edits only, when supported). */
  readonly inputFidelity?: string
}

/** One produced image, already decoded. */
export interface ImageResult {
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly size?: string
  /** Which request shape actually produced it. */
  readonly mode: 'edits' | 'generations' | 'reference'
}

export interface ImageClientOptions {
  /** Base URL; a trailing `/` or `/v1` is stripped, so either form works. */
  readonly endpoint: string
  readonly apiKey: string
  readonly model: string
  readonly editMode: 'edits' | 'reference'
  readonly requestTimeoutMs: number
  readonly retry: number
  /** Injected for tests. */
  readonly fetchImpl?: typeof fetch
  readonly readFile?: (path: string) => Promise<Uint8Array>
  /**
   * Turn one reference into decoded pictures. Defaults to reading a local
   * absolute path; the tool injects a resolver that also understands http(s)
   * URLs, data URLs and 'session'.
   */
  readonly resolveRef?: RefResolver
}

/** Strip a trailing slash and a `/v1`, because deployments write both. */
export function apiBase(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '')
}

/** Sniff the media type from the leading bytes. */
export function mediaTypeOf(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'image/webp'
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif'
  return 'image/png'
}

export class ImageClient {
  constructor(private readonly options: ImageClientOptions) {}

  /**
   * Produce one image.
   *
   * @param request - prompt, optional reference pictures, optional knobs.
   * @returns the decoded image and which request shape produced it.
   * @throws when the endpoint rejects the request for a reason retrying cannot fix.
   */
  async generate(request: ImageRequest): Promise<ImageResult> {
    const references = request.images ?? []
    const mode: ImageResult['mode'] = references.length === 0 ? 'generations' : this.options.editMode
    // Resolve once, outside the retry loop: a picture that took a download
    // should not be downloaded again just because the endpoint returned a 503.
    const resolved = await this.resolveAll(references)
    try {
      return await this.attempt(request, mode, resolved)
    } catch (error) {
      // A deployment may not implement multipart editing. Falling back once is
      // better than failing a request the older shape can still serve.
      if (mode === 'edits' && isUnsupportedEdit(error)) return this.attempt(request, 'reference', resolved)
      throw error
    }
  }

  /** Decode every reference up front, so a bad one fails before a request is spent. */
  private async resolveAll(references: readonly string[]): Promise<readonly ResolvedRef[]> {
    const resolved: ResolvedRef[] = []
    for (const ref of references) {
      for (const one of await this.resolve(ref)) resolved.push(one)
    }
    return resolved
  }

  private async resolve(ref: string): Promise<readonly ResolvedRef[]> {
    if (this.options.resolveRef !== undefined) return this.options.resolveRef(ref)
    const bytes = await this.readBytes(ref)
    return [{ bytes, mediaType: mediaTypeOf(bytes), filename: basename(ref), source: 'path' }]
  }

  private async attempt(
    request: ImageRequest,
    mode: ImageResult['mode'],
    resolved: readonly ResolvedRef[],
  ): Promise<ImageResult> {
    const base = apiBase(this.options.endpoint)
    const url = mode === 'edits' ? base + '/v1/images/edits' : base + '/v1/images/generations'

    const attemptOnce = async (): Promise<ImageResult> => {
      const response = await this.post(url, request, mode, resolved)
      return this.decode(response, mode, request.size)
    }

    let lastError: unknown
    const total = Math.max(1, this.options.retry + 1)
    for (let i = 0; i < total; i++) {
      try {
        return await attemptOnce()
      } catch (error) {
        lastError = error
        if (!isRetryable(error) || i === total - 1) break
        await new Promise((resolve) => setTimeout(resolve, 800))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  private async post(
    url: string,
    request: ImageRequest,
    mode: ImageResult['mode'],
    resolved: readonly ResolvedRef[],
  ): Promise<Response> {
    const doFetch = this.options.fetchImpl ?? fetch
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('image request timed out')), this.options.requestTimeoutMs)
    try {
      if (mode === 'edits') {
        const form = new FormData()
        form.append('model', this.options.model)
        form.append('prompt', request.prompt)
        for (const reference of resolved) {
          // Copy into a fresh ArrayBuffer: a Uint8Array backed by a
          // SharedArrayBuffer is not a valid BlobPart.
          const copy = new Uint8Array(reference.bytes.length)
          copy.set(reference.bytes)
          form.append('image', new Blob([copy], { type: reference.mediaType }), reference.filename)
        }
        if (request.size !== undefined && request.size !== '') form.append('size', request.size)
        if (request.quality !== undefined && request.quality !== '') form.append('quality', request.quality)
        if (request.inputFidelity !== undefined && request.inputFidelity !== '') {
          form.append('input_fidelity', request.inputFidelity)
        }
        return doFetch(url, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + this.options.apiKey },
          body: form,
          signal: controller.signal,
        })
      }

      const body: Record<string, unknown> = { model: this.options.model, prompt: request.prompt, n: 1 }
      if (request.size !== undefined && request.size !== '') body['size'] = request.size
      if (request.quality !== undefined && request.quality !== '') body['quality'] = request.quality
      if (mode === 'reference' && resolved.length > 0) {
        // The endpoint only ever sees this JSON body, so a reference that lives
        // on this machine — a local path, or `"session"`, which is what a QQ
        // picture is — has to travel as bytes. Echoing the reference string
        // would name a file the server cannot open, which is a guaranteed
        // failure dressed up as a fallback.
        body['image'] = resolved.map(
          (reference) => 'data:' + reference.mediaType + ';base64,' + Buffer.from(reference.bytes).toString('base64'),
        )
      }
      return doFetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + this.options.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private async readBytes(path: string): Promise<Uint8Array> {
    if (this.options.readFile) return this.options.readFile(path)
    const { readFile } = await import('node:fs/promises')
    return readFile(path)
  }

  private async decode(response: Response, mode: ImageResult['mode'], size?: string): Promise<ImageResult> {
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new ImageRequestError(response.status, text.slice(0, 400))
    }
    const payload = (await response.json()) as {
      data?: readonly { b64_json?: string; url?: string }[]
      size?: string
    }
    const first = payload.data?.[0]
    if (first === undefined) throw new ImageRequestError(response.status, 'response carried no image')

    if (first.b64_json !== undefined && first.b64_json !== '') {
      const bytes = Uint8Array.from(Buffer.from(first.b64_json, 'base64'))
      return { bytes, mediaType: mediaTypeOf(bytes), mode, ...(size === undefined ? {} : { size }) }
    }
    if (first.url !== undefined && first.url !== '') {
      if (first.url.startsWith('data:')) {
        const comma = first.url.indexOf(',')
        const bytes = Uint8Array.from(Buffer.from(first.url.slice(comma + 1), 'base64'))
        return { bytes, mediaType: mediaTypeOf(bytes), mode, ...(size === undefined ? {} : { size }) }
      }
      const doFetch = this.options.fetchImpl ?? fetch
      const download = await doFetch(first.url)
      if (!download.ok) throw new ImageRequestError(download.status, 'generated image could not be downloaded')
      const bytes = new Uint8Array(await download.arrayBuffer())
      return { bytes, mediaType: mediaTypeOf(bytes), mode, ...(size === undefined ? {} : { size }) }
    }
    throw new ImageRequestError(response.status, 'response had neither b64_json nor url')
  }
}

/** A rejected image request, carrying the status needed to decide about retrying. */
export class ImageRequestError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super('image request failed (' + status + '): ' + detail)
    this.name = 'ImageRequestError'
  }
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof ImageRequestError)) return true
  // 4xx means "your request is wrong"; retrying it just spends money.
  return error.status >= 500 || error.status === 429
}

function isUnsupportedEdit(error: unknown): boolean {
  return error instanceof ImageRequestError && (error.status === 404 || error.status === 405 || error.status === 400)
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] ?? 'image.png'
}
