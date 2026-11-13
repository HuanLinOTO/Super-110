import { mkdtemp, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AttachmentRef } from '../src/domain/model.ts'
import { LAND_MAX_BYTES, landImages } from '../src/inbound/land.ts'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const HTML = new TextEncoder().encode('<html><body>403 Forbidden</body></html>')

/** A directory nothing else is writing to. */
async function inbox(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'super110-land-')), 'inbox')
}

/** A fetch that answers every URL with the same thing. */
function answering(body: Uint8Array, status = 200): typeof globalThis.fetch {
  return (async () => new Response(body, { status })) as unknown as typeof globalThis.fetch
}

/** A fetch that never gets an answer. */
function failing(): typeof globalThis.fetch {
  return (async () => {
    throw new Error('ECONNRESET')
  }) as unknown as typeof globalThis.fetch
}

function image(url: string | undefined, extra: Partial<AttachmentRef> = {}): AttachmentRef {
  return { kind: 'image', ...(url === undefined ? {} : { url }), name: 'a.jpg', ...extra }
}

describe('landImages', () => {
  it('writes the bytes down and hands back a path that opens', async () => {
    const dir = await inbox()
    const [landed] = await landImages([image('https://cdn.example/a.jpg')], { dir, fetch: answering(PNG) })
    expect(landed?.path).toBeDefined()
    expect(existsSync(landed?.path ?? '')).toBe(true)
    expect(new Uint8Array(await readFile(landed?.path ?? ''))).toEqual(PNG)
  })

  it('names the file after the format the bytes actually are, not the url', async () => {
    const dir = await inbox()
    // The CDN says .jpg and hands back a JPEG's successor format; a name that
    // followed the url would hand read_image a mislabelled file.
    const [landed] = await landImages([image('https://cdn.example/a.jpg')], { dir, fetch: answering(JPEG) })
    expect(landed?.path?.endsWith('.jpg')).toBe(true)
    expect(landed?.mediaType).toBe('image/jpeg')
  })

  it('gives the same picture the same file, so a second send costs nothing', async () => {
    const dir = await inbox()
    const options = { dir, fetch: answering(PNG) }
    const [first] = await landImages([image('https://cdn.example/a.jpg')], options)
    const [second] = await landImages([image('https://cdn.example/b.jpg')], options)
    expect(first?.path).toBe(second?.path)
  })

  it('refuses a page that is not a picture, rather than saving html as a png', async () => {
    const dir = await inbox()
    const [landed] = await landImages([image('https://cdn.example/a.jpg')], { dir, fetch: answering(HTML) })
    expect(landed?.path).toBeUndefined()
    expect(landed?.url).toBe('https://cdn.example/a.jpg')
  })

  it('leaves a picture nobody will serve exactly as it arrived', async () => {
    const dir = await inbox()
    const [landed] = await landImages([image('https://cdn.example/a.jpg')], { dir, fetch: answering(PNG, 403) })
    expect(landed).toEqual(image('https://cdn.example/a.jpg'))
  })

  it('survives a download that throws, because the message still matters', async () => {
    const dir = await inbox()
    const [landed] = await landImages([image('https://cdn.example/a.jpg')], { dir, fetch: failing() })
    expect(landed?.path).toBeUndefined()
  })

  it('will not spend the whole disk on one picture', async () => {
    const dir = await inbox()
    const huge = new Uint8Array(LAND_MAX_BYTES + 1)
    huge.set(PNG)
    const [landed] = await landImages([image('https://cdn.example/a.jpg')], { dir, fetch: answering(huge) })
    expect(landed?.path).toBeUndefined()
  })

  it('does not touch one that already has a path', async () => {
    const dir = await inbox()
    const already = image(undefined, { path: '/somewhere/else.png' })
    const [landed] = await landImages([already], { dir, fetch: answering(PNG) })
    expect(landed).toEqual(already)
  })

  it('ignores an address it cannot fetch', async () => {
    const dir = await inbox()
    const [landed] = await landImages([image('file:///etc/passwd')], { dir, fetch: answering(PNG) })
    expect(landed?.path).toBeUndefined()
  })

  it('leaves audio and documents alone: only a picture has a reader here', async () => {
    const dir = await inbox()
    const voice: AttachmentRef = { kind: 'audio', url: 'https://cdn.example/a.mp3' }
    const [landed] = await landImages([voice], { dir, fetch: answering(PNG) })
    expect(landed).toEqual(voice)
  })

  it('answers one entry per input, in order, so the caller need not pair them up', async () => {
    const dir = await inbox()
    const input: AttachmentRef[] = [image('https://cdn.example/a.jpg'), { kind: 'audio' }, image('https://cdn.example/b.jpg')]
    const landed = await landImages(input, { dir, fetch: answering(PNG) })
    expect(landed).toHaveLength(3)
    expect(landed.map((entry) => entry.kind)).toEqual(['image', 'audio', 'image'])
  })
})
