import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { storeCredential } from '../src/credentials.ts'
import { NearBotBridge } from '../src/source.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'nearbot-credentials-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'credentials')
}

it('writes one owner-only env file per credential and quotes the value for the shell', async () => {
  const dir = directory()
  const file = await storeCredential(dir, 'CLOUDFLARE_API_TOKEN', "it's\nmulti-line $HOME")
  expect(file).toBe(join(dir, 'CLOUDFLARE_API_TOKEN.env'))
  expect(readFileSync(file, 'utf8')).toBe("export CLOUDFLARE_API_TOKEN='it'\\''s\nmulti-line $HOME'\n")
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  await storeCredential(dir, 'CLOUDFLARE_API_TOKEN', 'rotated')
  expect(readFileSync(file, 'utf8')).toBe("export CLOUDFLARE_API_TOKEN='rotated'\n")
  await expect(storeCredential(dir, '../escape', 'x')).rejects.toThrow('UPPER_SNAKE_CASE')
})

/** A Control that answers credential requests and reads from fixed replies. */
async function control(replies: Record<string, { status: number; body?: object }>) {
  const seen: { method: string | undefined; url: string | undefined; body: unknown }[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: raw === '' ? undefined : JSON.parse(raw) })
      const reply = replies[`${req.method} ${req.url}`] ?? { status: 500 }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(reply.body === undefined ? '' : JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const bridge = new NearBotBridge({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'w'.repeat(64) })
  return { bridge, seen }
}

it('requests a credential by name and reports whether the owner must still provide it', async () => {
  const { bridge, seen } = await control({ 'POST /api/bridge/events': { status: 201, body: { id: 'request-1', status: 'pending' } } })
  await expect(bridge.requestCredential('NETLIFY_TOKEN', 'Create a personal access token.')).resolves.toBe('pending')
  expect(seen).toEqual([{
    method: 'POST', url: '/api/bridge/events',
    body: { type: 'credential.request', name: 'NETLIFY_TOKEN', body: 'Create a personal access token.' },
  }])
  await bridge.requestCredential('NETLIFY_TOKEN', 'The stored token expired.', true)
  expect(seen[1]?.body).toEqual({ type: 'credential.request', name: 'NETLIFY_TOKEN', body: 'The stored token expired.', replace: true })
  const unconfigured = await control({ 'POST /api/bridge/events': { status: 503, body: { error: 'credential storage is not configured' } } })
  await expect(unconfigured.bridge.requestCredential('NETLIFY_TOKEN', 'x')).resolves.toBe('unavailable')
})

it('reads a provided credential and treats a missing one as not provided yet', async () => {
  const { bridge } = await control({
    'GET /api/bridge/credentials/NETLIFY_TOKEN': { status: 200, body: { name: 'NETLIFY_TOKEN', value: 'nfp_123' } },
    'GET /api/bridge/credentials/MISSING_TOKEN': { status: 404, body: { error: 'not found' } },
  })
  await expect(bridge.credential('NETLIFY_TOKEN')).resolves.toBe('nfp_123')
  await expect(bridge.credential('MISSING_TOKEN')).resolves.toBeUndefined()
})
