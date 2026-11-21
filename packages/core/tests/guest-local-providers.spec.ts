import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { isAbsolute } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLocalGuestBrowser, createLocalGuestDesktop } from '../src/external/local-providers.ts'

const operation = { botId: 'bot', ticketId: 'ticket', workerSessionId: 'worker' }
const publicSite = 'https://resource.test'
// The real browser check is a separate run with an explicitly selected executable.
const chromiumPath = process.env.SUPER110_TEST_CHROMIUM?.trim()
const cleanup: Array<() => Promise<void>> = []

afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

async function resources() {
  const requests: string[] = []
  let local = ''
  const server = createServer((req, res) => {
    requests.push(req.url ?? '/')
    if (req.url === '/redirect') { res.writeHead(302, { Location: local + '/second' }).end(); return }
    if (req.url === '/download') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment' }).end('download')
      return
    }
    if (req.url === '/unsupported') { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'); return }
    if (req.url === '/large') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('x'.repeat(300_000))
      res.end('y'.repeat(300_000))
      return
    }
    if (req.url === '/plain') { res.writeHead(200, { 'Content-Type': 'text/plain' }).end('a'.repeat(15_000)); return }
    if (req.url === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'fixture=never' }).end([
        '<main>Approved &amp; visible</main><div hidden>not visible</div>',
        '<script>document.body.innerText = "unexpected script"</script>',
        '<link rel="stylesheet" href="' + local + '/style">',
        '<img src="' + local + '/asset">',
        '<iframe src="' + local + '/frame"></iframe>',
      ].join(''))
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  local = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const transport: typeof fetch = (input, init) => {
    const url = new URL(String(input))
    expect(url.origin).toBe(publicSite)
    expect(init?.method).toBe('GET')
    expect(init?.redirect).toBe('manual')
    expect(init?.credentials).toBe('omit')
    expect(new Headers(init?.headers).get('cookie')).toBeNull()
    return fetch(local + url.pathname, init)
  }
  return { requests, transport }
}

describe('local Guest browser', () => {
  it('rejects non-HTTPS and named resources not in the operator mapping without network I/O', async () => {
    const fixture = await resources()
    expect(() => createLocalGuestBrowser({ sites: { report: 'http://resource.test/html' } }, { fetch: fixture.transport })).toThrow(/HTTPS/)
    expect(() => createLocalGuestBrowser({ sites: { report: 'https://user:password@resource.test/html' } }, { fetch: fixture.transport })).toThrow(/HTTPS/)
    const provider = createLocalGuestBrowser({ sites: { report: publicSite + '/html' } }, { fetch: fixture.transport })
    await expect(provider.read(publicSite + '/html', operation, new AbortController().signal)).rejects.toThrow(/unavailable/)
    const controller = new AbortController()
    controller.abort()
    await expect(provider.read('report', operation, controller.signal)).rejects.toThrow(/abort/i)
    expect(fixture.requests).toEqual([])
  })

  it('rejects redirects, downloads, unsupported media and over-limit documents before launching Chromium', async () => {
    const fixture = await resources()
    const provider = createLocalGuestBrowser({ sites: {
      redirect: publicSite + '/redirect', archive: publicSite + '/download', invalid: publicSite + '/unsupported', large: publicSite + '/large',
    } }, { fetch: fixture.transport })
    for (const [site, failure] of [['redirect', /redirect/], ['archive', /download/], ['invalid', /text/], ['large', /size/]] as const) {
      await expect(provider.read(site, operation, new AbortController().signal)).rejects.toThrow(failure)
    }
    expect(fixture.requests).toEqual(['/redirect', '/download', '/unsupported', '/large'])
  })

  it.skipIf(!chromiumPath)('renders only visible bounded text in a real isolated Chromium', async () => {
    if (!chromiumPath || !isAbsolute(chromiumPath) || !existsSync(chromiumPath)) {
      throw new Error('SUPER110_TEST_CHROMIUM must point to an installed Chromium executable by absolute path')
    }
    const fixture = await resources()
    const provider = createLocalGuestBrowser({ executablePath: chromiumPath, sites: { report: publicSite + '/html', plain: publicSite + '/plain' } },
      { fetch: fixture.transport })
    const signal = new AbortController().signal
    expect(await provider.read('report', operation, signal)).toBe('Approved & visible')
    expect(await provider.read('plain', operation, signal)).toBe('a'.repeat(12_000))
    expect(fixture.requests).toEqual(['/html', '/plain'])
  }, 30_000)
})

const desktopOptions = {
  display: ':84', xAuthorityPath: '/tmp/super110-test-xauthority',
  apps: { document: { wmClass: 'document.Document', actions: ['status', 'activate'] as const } },
}
const unprivilegedLinux = process.platform === 'linux' && !!process.getuid?.() && process.getuid?.() === process.geteuid?.()

describe('local Guest desktop', () => {
  it('rejects nonlocal and ambient displays and only advertises configured fixed actions', async () => {
    expect(() => createLocalGuestDesktop({ ...desktopOptions, display: 'shared.example:0' })).toThrow(/local X11/)
    expect(() => createLocalGuestDesktop({ ...desktopOptions, xAuthorityPath: 'relative/authority' })).toThrow(/authority/i)
    const provider = createLocalGuestDesktop(desktopOptions)
    expect(Object.entries(provider.apps)).toEqual([['document', ['status', 'activate']]])
    const signal = new AbortController().signal
    await expect(provider.act('elsewhere', 'status', operation, signal)).rejects.toThrow(/unavailable/)
    await expect(provider.act('document', 'type', operation, signal)).rejects.toThrow(/unavailable/)
  })

  it.skipIf(unprivilegedLinux)('refuses unsupported or root environments without opening a desktop', async () => {
    const signal = new AbortController().signal
    await expect(createLocalGuestDesktop(desktopOptions).act('document', 'status', operation, signal)).rejects.toThrow(/non-root Linux/)
    const provider = createLocalGuestBrowser({ sites: { report: publicSite + '/html' } })
    await expect(provider.read('report', operation, signal)).rejects.toThrow(/non-root Linux/)
  })

  const { SUPER110_TEST_X11_DISPLAY: display, SUPER110_TEST_X11_AUTHORITY: authority, SUPER110_TEST_X11_WM_CLASS: wmClass } = process.env
  it.skipIf(!unprivilegedLinux || !display || !authority || !wmClass)('observes and activates a dedicated local X11 fixture window', async () => {
    const provider = createLocalGuestDesktop({ display: display!, xAuthorityPath: authority!, apps: {
      document: { wmClass: wmClass!, actions: ['status', 'activate'] },
      missing: { wmClass: 'super110-missing-' + randomUUID() + '.Missing', actions: ['status', 'activate'] },
    } })
    const signal = new AbortController().signal
    expect(await provider.act('document', 'status', operation, signal)).toMatch(/application is (open|active)/)
    expect(await provider.act('document', 'activate', operation, signal)).toBe('Configured application is active.')
    expect(await provider.act('document', 'status', operation, signal)).toBe('Configured application is active.')
    await expect(provider.act('missing', 'status', operation, signal)).resolves.toBe('Configured application is not open.')
    await expect(provider.act('missing', 'activate', operation, signal)).rejects.toThrow('Guest desktop did not activate the configured application')
  }, 30_000)
})
