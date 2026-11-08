/**
 * Prove the image endpoint can be *edited*, not just asked.
 *
 * The distinction matters: POST /v1/images/edits sends the picture as multipart
 * and keeps its detail, while the "reference" fallback asks for a fresh
 * generation with the picture as a hint. A deployment that silently falls back
 * looks identical from the outside until somebody compares the results.
 *
 * Takes the reference picture as an argument so it never invents an input:
 *
 *   SUPER110_IMAGE_API_KEY=... node scripts/verify-image-gen.mjs ^
 *     --endpoint https://host/v1 --model gpt-image-2.5-flare --image tmp-md2img/card-report.png
 *
 * @module scripts/verify-image-gen
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ImageClient, mediaTypeOf } from '../packages/tool-image-gen/lib/client.js'

function flag(name, fallback) {
  const at = process.argv.indexOf('--' + name)
  if (at >= 0 && process.argv[at + 1] !== undefined) return process.argv[at + 1]
  return fallback
}

const endpoint = flag('endpoint', process.env.SUPER110_IMAGE_ENDPOINT ?? '')
const key = (process.env.SUPER110_IMAGE_API_KEY ?? '').trim()
const model = flag('model', process.env.SUPER110_IMAGE_MODEL ?? 'gpt-image-2.5-flare')
const image = flag('image', '')
const prompt = flag('prompt', '把这张卡片的主标题改成一个字：灵。其余版式、配色、字体保持不变。')

if (endpoint === '' || key === '') {
  console.log('SKIP: set SUPER110_IMAGE_ENDPOINT and SUPER110_IMAGE_API_KEY (or pass --endpoint).')
  process.exit(0)
}
if (image === '') {
  console.log('SKIP: pass --image <path> so this never invents a reference picture.')
  process.exit(0)
}

const source = resolve(image)
const bytes = readFileSync(source)
console.log('reference ' + source + ' (' + String(bytes.length) + ' bytes, ' + mediaTypeOf(new Uint8Array(bytes)) + ')')

const client = new ImageClient({
  endpoint,
  apiKey: key,
  model,
  editMode: 'edits',
  requestTimeoutMs: 180000,
  retry: 1,
})

const started = Date.now()
try {
  const result = await client.generate({
    prompt,
    images: [source],
    inputFidelity: 'high',
  })
  const out = join('tmp-md2img', 'image-gen-edited.' + (result.mediaType.includes('png') ? 'png' : 'jpg'))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, result.bytes)
  const mode = result.mode === 'edits' ? 'edits (true edit)' : result.mode + ' (FALLBACK - detail will not be preserved)'
  console.log('PASS mode=' + mode)
  console.log('bytes=' + String(result.bytes.length) + ' ms=' + String(Date.now() - started))
  console.log('path=' + resolve(out))
  if (result.mode !== 'edits') process.exit(2)
} catch (error) {
  console.log('FAIL ' + (error instanceof Error ? error.message : String(error)))
  process.exit(1)
}
