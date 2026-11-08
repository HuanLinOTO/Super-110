import { describe, expect, it } from 'vitest'
import { ImageClient, ImageRequestError, apiBase, mediaTypeOf } from '../src/client.ts'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00])

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function clientWith(fetchImpl: typeof fetch, overrides: Partial<Parameters<typeof ImageClient.prototype.constructor>[0]> = {}) {
  return new ImageClient({
    endpoint: 'https://img.example.com',
    apiKey: 'k',
    model: 'gpt-image-2.5-flare',
    editMode: 'edits',
    requestTimeoutMs: 5000,
    retry: 0,
    fetchImpl,
    readFile: async () => PNG,
    ...overrides,
  } as never)
}

describe('apiBase', () => {
  it('accepts an endpoint with or without a trailing slash and /v1', () => {
    expect(apiBase('https://x.example.com')).toBe('https://x.example.com')
    expect(apiBase('https://x.example.com/')).toBe('https://x.example.com')
    expect(apiBase('https://x.example.com/v1')).toBe('https://x.example.com')
    expect(apiBase('https://x.example.com/v1/')).toBe('https://x.example.com')
  })
})

describe('mediaTypeOf', () => {
  it('sniffs the formats the endpoint actually returns', () => {
    expect(mediaTypeOf(PNG)).toBe('image/png')
    expect(mediaTypeOf(JPEG)).toBe('image/jpeg')
    expect(mediaTypeOf(Uint8Array.from([0x47, 0x49, 0x46, 0x38]))).toBe('image/gif')
  })
})

describe('ImageClient generations', () => {
  it('posts JSON to /v1/images/generations when there is nothing to edit', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ b64_json: b64(PNG) }] }))
    const result = await clientWith(fake.impl).generate({ prompt: '一只猫' })
    expect(fake.calls[0]?.url).toBe('https://img.example.com/v1/images/generations')
    expect(result.mode).toBe('generations')
    expect(result.mediaType).toBe('image/png')
    const body = JSON.parse(String(fake.calls[0]?.init.body)) as Record<string, unknown>
    expect(body['model']).toBe('gpt-image-2.5-flare')
    expect(body['prompt']).toBe('一只猫')
  })

  it('downloads a url response instead of demanding base64', async () => {
    const fake = fakeFetch((call) =>
      call.url.startsWith('https://img.example.com')
        ? jsonResponse({ data: [{ url: 'https://cdn.example.com/a.png' }] })
        : new Response(PNG, { status: 200 }),
    )
    const result = await clientWith(fake.impl).generate({ prompt: '一只猫' })
    expect(result.bytes.length).toBe(PNG.length)
    expect(fake.calls).toHaveLength(2)
  })
})

describe('ImageClient editing', () => {
  it('posts multipart to /v1/images/edits when a reference picture is given', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ b64_json: b64(PNG) }] }))
    const result = await clientWith(fake.impl).generate({ prompt: '把背景换成海边', images: ['/tmp/a.png'] })
    expect(fake.calls[0]?.url).toBe('https://img.example.com/v1/images/edits')
    expect(fake.calls[0]?.init.body).toBeInstanceOf(FormData)
    expect(result.mode).toBe('edits')
    const form = fake.calls[0]?.init.body as FormData
    expect(form.get('prompt')).toBe('把背景换成海边')
    expect(form.get('model')).toBe('gpt-image-2.5-flare')
    expect(form.getAll('image')).toHaveLength(1)
  })

  it('forwards size, quality and input fidelity when asked', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ b64_json: b64(PNG) }] }))
    await clientWith(fake.impl).generate({
      prompt: 'x',
      images: ['/tmp/a.png'],
      size: '1024x1536',
      quality: 'high',
      inputFidelity: 'high',
    })
    const form = fake.calls[0]?.init.body as FormData
    expect(form.get('size')).toBe('1024x1536')
    expect(form.get('quality')).toBe('high')
    expect(form.get('input_fidelity')).toBe('high')
  })

  it('falls back to reference mode when the deployment cannot edit', async () => {
    const fake = fakeFetch((call) =>
      call.url.endsWith('/v1/images/edits')
        ? new Response('not found', { status: 404 })
        : jsonResponse({ data: [{ b64_json: b64(PNG) }] }),
    )
    const result = await clientWith(fake.impl).generate({ prompt: 'x', images: ['/tmp/a.png'] })
    expect(fake.calls.map((c) => c.url)).toEqual([
      'https://img.example.com/v1/images/edits',
      'https://img.example.com/v1/images/generations',
    ])
    expect(result.mode).toBe('reference')
  })

  it('keeps reference mode when that is what the deployment configured', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ b64_json: b64(PNG) }] }))
    await clientWith(fake.impl, { editMode: 'reference' } as never).generate({ prompt: 'x', images: ['/tmp/a.png'] })
    expect(fake.calls[0]?.url).toBe('https://img.example.com/v1/images/generations')
  })

  it('does not fall back on an authentication failure, which no mode can fix', async () => {
    const fake = fakeFetch(() => new Response('bad key', { status: 401 }))
    await expect(clientWith(fake.impl).generate({ prompt: 'x', images: ['/tmp/a.png'] })).rejects.toThrow(/401/)
    expect(fake.calls).toHaveLength(1)
  })
})

describe('ImageClient failures', () => {
  it('surfaces the status instead of pretending an empty image succeeded', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [] }))
    await expect(clientWith(fake.impl).generate({ prompt: 'x' })).rejects.toBeInstanceOf(ImageRequestError)
  })

  it('does not retry a 4xx, because the request itself is wrong', async () => {
    const fake = fakeFetch(() => new Response('bad request', { status: 400 }))
    await expect(clientWith(fake.impl, { retry: 2 } as never).generate({ prompt: 'x' })).rejects.toThrow(/400/)
    expect(fake.calls).toHaveLength(1)
  })

  it('retries a 5xx up to the configured budget', async () => {
    let attempts = 0
    const fake = fakeFetch(() => {
      attempts += 1
      return attempts < 2 ? new Response('boom', { status: 503 }) : jsonResponse({ data: [{ b64_json: b64(PNG) }] })
    })
    const result = await clientWith(fake.impl, { retry: 1 } as never).generate({ prompt: 'x' })
    expect(attempts).toBe(2)
    expect(result.bytes.length).toBe(PNG.length)
  })
})
