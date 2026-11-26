import { createServer } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { NearBotBridge } from '../src/source.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function control(reply: { status: number; body: string }) {
  const requests: { method: string | undefined; url: string | undefined; auth: string | undefined }[] = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization })
    res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(reply.body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const bridge = new NearBotBridge({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'w'.repeat(64) })
  return { bridge, requests }
}

it('exchanges the Worker token for a model gateway credential', async () => {
  const { bridge, requests } = await control({ status: 200, body: JSON.stringify({ token: 'model-token', expiresIn: 3600 }) })
  await expect(bridge.modelToken()).resolves.toEqual({ token: 'model-token', expiresIn: 3600 })
  expect(requests).toEqual([{ method: 'POST', url: '/api/bridge/model-token', auth: 'Bearer ' + 'w'.repeat(64) }])
})

it('rejects refused and malformed credentials', async () => {
  const refused = await control({ status: 401, body: '{}' })
  await expect(refused.bridge.modelToken()).rejects.toThrow('NearBot model credential returned HTTP 401')
  const malformed = await control({ status: 200, body: JSON.stringify({ token: '', expiresIn: 3600 }) })
  await expect(malformed.bridge.modelToken()).rejects.toThrow('NearBot returned an invalid model credential')
})
