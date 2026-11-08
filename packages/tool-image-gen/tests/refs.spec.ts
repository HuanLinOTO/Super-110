import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ImageClient } from '../src/client.ts'
import { RefError, createRefResolver, resolveRef } from '../src/refs.ts'
import type { RefResolverOptions } from '../src/refs.ts'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00])

const dir = mkdtempSync(join(tmpdir(), 'super110-refs-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function tempFile(name: string, bytes: Uint8Array): string {
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return path
}

function opts(): RefResolverOptions {
  return { maxRefBytes: 1024 * 1024, maxRefImages: 3, timeoutMs: 5000 }
}

function withSession(paths: readonly string[], overrides: RefResolverOptions = opts()): RefResolverOptions {
  return { ...overrides, session: () => paths }
}

interface Call {
  readonly url: string
  readonly init: RequestInit
}

function fakeFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return handler(call)
  }) as unknown as typeof fetch
  return { impl, calls }
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** The reason a rejected promise carried, so a test asserts the cause and not just 'it threw'. */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RefError) return error.code
    throw error
  }
  throw new Error('expected the reference to be refused')
}

describe('reference sources', () => {
  it('reads a local absolute path and sniffs what it really contains', async () => {
    const path = tempFile('cat.png', PNG)
    const [ref] = await resolveRef(path, opts())
    expect(ref?.source).toBe('path')
    expect(ref?.mediaType).toBe('image/png')
    expect(ref?.filename).toBe('cat.png')
    expect(ref?.bytes.length).toBe(PNG.length)
  })

  it('downloads an http reference', async () => {
    const fake = fakeFetch(() => new Response(PNG, { status: 200 }))
    const [ref] = await resolveRef('https://cdn.example.com/pics/cat.png', { ...opts(), fetchImpl: fake.impl })
    expect(ref?.source).toBe('http')
    expect(ref?.mediaType).toBe('image/png')
    expect(ref?.filename).toBe('cat.png')
    expect(ref?.bytes.length).toBe(PNG.length)
    expect(fake.calls.map((call) => call.url)).toEqual(['https://cdn.example.com/pics/cat.png'])
  })

  it('decodes a base64 data URL', async () => {
    const [ref] = await resolveRef('data:image/png;base64,' + b64(PNG), opts())
    expect(ref?.source).toBe('data')
    expect(ref?.mediaType).toBe('image/png')
    expect(ref?.filename).toBe('ref.png')
    expect(Array.from(ref?.bytes ?? [])).toEqual(Array.from(PNG))
  })

  it('names a data URL after the container the bytes really are, not the header it claims', async () => {
    const [ref] = await resolveRef('data:image/jpeg;base64,' + b64(PNG), opts())
    expect(ref?.mediaType).toBe('image/png')
    expect(ref?.filename).toBe('ref.png')
  })

  it('takes the pictures attached to the triggering message when asked for session', async () => {
    const path = tempFile('from-chat.jpg', JPEG)
    const [ref] = await resolveRef('session', withSession([path]))
    expect(ref?.source).toBe('session')
    expect(ref?.mediaType).toBe('image/jpeg')
    expect(ref?.filename).toBe('from-chat.jpg')
  })

  it('follows the session attachments to whatever they are, including a URL', async () => {
    const fake = fakeFetch(() => new Response(WEBP, { status: 200 }))
    const [ref] = await resolveRef('session', { ...withSession(['https://cdn.example.com/a.webp']), fetchImpl: fake.impl })
    expect(ref?.source).toBe('session')
    expect(ref?.mediaType).toBe('image/webp')
  })

  it('keeps no more pictures than maxRefImages', async () => {
    const paths = [tempFile('a.png', PNG), tempFile('b.png', PNG), tempFile('c.png', PNG)]
    const resolved = await resolveRef('session', withSession(paths, { ...opts(), maxRefImages: 2 }))
    expect(resolved.map((one) => one.filename)).toEqual(['a.png', 'b.png'])
  })
})

describe('reference limits', () => {
  it('refuses a protocol nothing here can read', async () => {
    expect(await codeOf(resolveRef('ftp://example.com/a.png', opts()))).toBe('unknown-protocol')
  })

  it('refuses a relative path, because the endpoint runs somewhere else', async () => {
    expect(await codeOf(resolveRef('./a.png', opts()))).toBe('not-absolute')
  })

  it('says the file is missing instead of sending an empty part', async () => {
    expect(await codeOf(resolveRef(join(dir, 'nope.png'), opts()))).toBe('read-failed')
  })

  it('refuses a picture over maxRefBytes', async () => {
    const path = tempFile('big.png', PNG)
    expect(await codeOf(resolveRef(path, { ...opts(), maxRefBytes: 4 }))).toBe('too-large')
  })

  it('refuses an oversized download', async () => {
    const fake = fakeFetch(() => new Response(new Uint8Array(64), { status: 200 }))
    expect(await codeOf(resolveRef('https://cdn.example.com/a.png', { ...opts(), maxRefBytes: 8, fetchImpl: fake.impl }))).toBe(
      'too-large',
    )
  })

  it('refuses a container the endpoint would reject anyway', async () => {
    const path = tempFile('anim.gif', GIF)
    expect(await codeOf(resolveRef(path, opts()))).toBe('unsupported-media')
  })

  it('surfaces a broken download as an http failure', async () => {
    const fake = fakeFetch(() => new Response('boom', { status: 500 }))
    expect(await codeOf(resolveRef('https://cdn.example.com/a.png', { ...opts(), fetchImpl: fake.impl }))).toBe('http-failed')
  })

  it('says the message has no pictures when the host cannot see one', async () => {
    expect(await codeOf(resolveRef('session', opts()))).toBe('no-session-images')
    expect(await codeOf(resolveRef('session', withSession([])))).toBe('no-session-images')
  })

  it('refuses a data URL that is not base64', async () => {
    expect(await codeOf(resolveRef('data:image/png,notbase64', opts()))).toBe('bad-data-url')
  })
})

describe('references reach the multipart body', () => {
  it('hands the endpoint the sniffed media type and a matching file name', async () => {
    const pictures = fakeFetch((call) =>
      call.url.startsWith('https://cdn.example.com')
        ? new Response(PNG, { status: 200 })
        : jsonResponse({ data: [{ b64_json: b64(PNG) }] }),
    )
    const client = new ImageClient({
      endpoint: 'https://img.example.com',
      apiKey: 'k',
      model: 'gpt-image-2.5-flare',
      editMode: 'edits',
      requestTimeoutMs: 5000,
      retry: 0,
      fetchImpl: pictures.impl,
      resolveRef: createRefResolver({ ...opts(), fetchImpl: pictures.impl }),
    })
    // The URL lies about the container; the bytes decide.
    const result = await client.generate({ prompt: '把背景换成海边', images: ['https://cdn.example.com/lies.jpg'] })
    expect(result.mode).toBe('edits')
    const editCall = pictures.calls.find((call) => call.url.endsWith('/v1/images/edits'))
    expect(editCall).toBeDefined()
    const parts = (editCall?.init.body as FormData).getAll('image') as unknown as File[]
    expect(parts).toHaveLength(1)
    expect(parts[0]?.name).toBe('lies.png')
    expect(parts[0]?.type).toBe('image/png')
  })

  it('sends one part per picture the message carried', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ b64_json: b64(PNG) }] }))
    const paths = [tempFile('one.png', PNG), tempFile('two.jpeg', JPEG)]
    const client = new ImageClient({
      endpoint: 'https://img.example.com',
      apiKey: 'k',
      model: 'gpt-image-2.5-flare',
      editMode: 'edits',
      requestTimeoutMs: 5000,
      retry: 0,
      fetchImpl: fake.impl,
      resolveRef: createRefResolver(withSession(paths)),
    })
    await client.generate({ prompt: '合成一张', images: ['session'] })
    const form = fake.calls[0]?.init.body as FormData
    const parts = form.getAll('image') as unknown as File[]
    expect(parts.map((part) => part.name)).toEqual(['one.png', 'two.jpg'])
    expect(parts.map((part) => part.type)).toEqual(['image/png', 'image/jpeg'])
  })

  it('never spends a request when the reference itself is broken', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ b64_json: b64(PNG) }] }))
    const client = new ImageClient({
      endpoint: 'https://img.example.com',
      apiKey: 'k',
      model: 'gpt-image-2.5-flare',
      editMode: 'edits',
      requestTimeoutMs: 5000,
      retry: 0,
      fetchImpl: fake.impl,
      resolveRef: createRefResolver(withSession([])),
    })
    await expect(client.generate({ prompt: 'x', images: ['session'] })).rejects.toBeInstanceOf(RefError)
    expect(fake.calls).toHaveLength(0)
  })
})
