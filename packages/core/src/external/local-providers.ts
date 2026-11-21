import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { isAbsolute, posix } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { ApprovedGuestBrowser, ApprovedGuestDesktop } from './capabilities.ts'

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const MAX_READ_BYTES = 512 * 1024
const MAX_READ_TEXT = 12_000
const RESOURCE = 'https://guest-document.invalid/'

export interface LocalGuestBrowserOptions {
  sites: Readonly<Record<string, string>>
  executablePath?: string
}

export type LocalGuestDesktopAction = 'status' | 'activate'

export interface LocalGuestDesktopOptions {
  display: string
  xAuthorityPath: string
  apps: Readonly<Record<string, { wmClass: string; actions: readonly LocalGuestDesktopAction[] }>>
}

function nonRootGuest(): number {
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || !uid || uid !== process.geteuid?.()) {
    throw new Error('Guest capabilities require a non-root Linux user')
  }
  return uid
}

function browserEnv(): Record<string, string> {
  const allowed = ['PATH', 'LANG', 'LC_ALL', 'HOME', 'TMPDIR', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']
  return Object.fromEntries(allowed.flatMap(key => {
    const value = process.env[key]
    return value === undefined ? [] : [[key, value]]
  }))
}

async function readApprovedDocument(url: string, fetchResource: typeof fetch, signal: AbortSignal) {
  let response: Response
  try {
    response = await fetchResource(url, { method: 'GET', redirect: 'manual', credentials: 'omit', signal,
      headers: { accept: 'text/html, text/plain' } })
  } catch {
    signal.throwIfAborted()
    throw new Error('Approved Guest browser resource could not be fetched')
  }
  const reject = (message: string): never => {
    void response.body?.cancel().catch(() => undefined)
    throw new Error(message)
  }
  if (response.redirected || response.status >= 300 && response.status < 400) reject('Guest browser redirects are not allowed')
  if (!response.ok) reject('Approved Guest browser resource is unavailable')
  const disposition = response.headers.get('content-disposition')?.split(';', 1)[0]?.trim().toLowerCase()
  if (disposition && disposition !== 'inline') reject('Guest browser downloads are not allowed')
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (type !== 'text/plain' && type !== 'text/html') return reject('Guest browser resources must contain HTML or plain text')
  if (Number(response.headers.get('content-length')) > MAX_READ_BYTES) reject('Guest browser document exceeds the size limit')
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  if (reader) {
    try {
      while (true) {
        signal.throwIfAborted()
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_READ_BYTES) throw new Error('Guest browser document exceeds the size limit')
        chunks.push(value)
      }
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
  signal.throwIfAborted()
  return { body: Buffer.concat(chunks, size), type }
}

async function renderDocument(document: Awaited<ReturnType<typeof readApprovedDocument>>, executablePath: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  const { chromium } = await import('playwright')
  signal.throwIfAborted()
  // launch() owns a disposable profile. No inherited user sessions or environment credentials.
  const browser = await chromium.launch({ ...(executablePath && { executablePath }), headless: true, chromiumSandbox: true, timeout: 5_000, env: browserEnv(),
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND'] })
  const close = () => { void browser.close().catch(() => undefined) }
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    const context = await browser.newContext({ offline: true, javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false })
    await context.routeWebSocket('**/*', async socket => { await socket.close().catch(() => undefined) })
    const page = await context.newPage()
    let dispatched = false
    await context.route('**/*', async route => {
      const request = route.request()
      if (dispatched || request.url() !== RESOURCE || request.method() !== 'GET' || !request.isNavigationRequest()) {
        await route.abort().catch(() => undefined)
        return
      }
      dispatched = true
      await route.fulfill({ status: 200, body: document.body, headers: {
        'content-type': document.type + '; charset=utf-8',
        'content-security-policy': "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      } }).catch(() => undefined)
    })
    await page.goto(RESOURCE, { waitUntil: 'domcontentloaded', timeout: 4_000 })
    if (!dispatched || page.url() !== RESOURCE) throw new Error('Unexpected Guest browser navigation')
    const text = await page.locator('body').evaluate((body, max) => body instanceof HTMLElement ? body.innerText.slice(0, max) : '', MAX_READ_TEXT, { timeout: 2_000 })
    if (page.url() !== RESOURCE) throw new Error('Unexpected Guest browser navigation')
    signal.throwIfAborted()
    return text.trim()
  } finally {
    signal.removeEventListener('abort', close)
    await browser.close().catch(() => undefined)
  }
}

export function createLocalGuestBrowser(options: LocalGuestBrowserOptions, fixture?: { fetch?: typeof fetch }): ApprovedGuestBrowser {
  const entries = Object.entries(options.sites)
  if (entries.length < 1 || entries.length > 16) throw new Error('Invalid Guest browser resources')
  const resources = new Map<string, string>()
  for (const [site, value] of entries) {
    if (!NAME.test(site)) throw new Error('Invalid Guest browser resource name')
    const url = URL.parse(value)
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw new Error('Guest browser resource must be a fixed HTTPS URL')
    }
    resources.set(site, url.href)
  }
  const { executablePath } = options
  if (executablePath !== undefined && !isAbsolute(executablePath)) throw new Error('Guest Chromium path must be absolute')
  const transport = fixture?.fetch
  let busy = false
  return {
    sites: Object.freeze([...resources.keys()]),
    async read(site, _scope, signal) {
      const resource = resources.get(site)
      if (!resource) throw new Error('Guest browser resource unavailable')
      if (!transport) nonRootGuest()
      if (busy) throw new Error('Guest browser is busy')
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      bounded.throwIfAborted()
      busy = true
      try {
        const document = await readApprovedDocument(resource, transport ?? fetch, bounded)
        try { return await renderDocument(document, executablePath, bounded) } catch {
          bounded.throwIfAborted()
          throw new Error('Guest Chromium could not render the approved resource')
        }
      } finally { busy = false }
    },
  }
}

function runX11(file: '/usr/bin/wmctrl' | '/usr/bin/xprop', args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, shell: false, timeout: 1_500, maxBuffer: 64 * 1024, signal, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

async function findWindow(wmClass: string, uid: number, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<number | undefined> {
  const list = await runX11('/usr/bin/xprop', ['-root', '_NET_CLIENT_LIST'], env, signal)
  const ids = /^_NET_CLIENT_LIST\(WINDOW\): window id #\s*(.*)$/i.exec(list.trim())?.[1]
  if (ids === undefined) throw new Error('Guest desktop has no supported X11 window manager')
  const candidates = ids ? ids.split(',').map(id => id.trim()) : []
  if (candidates.length > 32 || !candidates.every(id => /^0x[0-9a-f]{1,8}$/i.test(id))) {
    throw new Error('Guest desktop window list is unsupported')
  }
  let found: number | undefined
  // Read only typed X11 properties; window titles are not used as parser input.
  for (const id of candidates) {
    const properties = await runX11('/usr/bin/xprop', ['-id', id, 'WM_CLASS', '_NET_WM_PID'], env, signal)
    const cls = /^WM_CLASS\(STRING\) = "([A-Za-z0-9_.-]+)", "([A-Za-z0-9_.-]+)"$/m.exec(properties)
    const pid = /^_NET_WM_PID\(CARDINAL\) = ([1-9]\d{0,9})$/m.exec(properties)?.[1]
    if (!cls || !pid || cls[1] + '.' + cls[2] !== wmClass) continue
    const owner = await lstat('/proc/' + pid).catch(() => undefined)
    if (owner?.uid !== uid) continue
    if (found !== undefined) throw new Error('Configured Guest app has more than one window')
    found = Number.parseInt(id, 16)
  }
  return found
}

async function activeWindow(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<number> {
  const output = await runX11('/usr/bin/xprop', ['-root', '_NET_ACTIVE_WINDOW'], env, signal)
  const match = /^_NET_ACTIVE_WINDOW\(WINDOW\): window id # (0x[0-9a-f]{1,8})\s*$/i.exec(output)
  if (!match) throw new Error('Guest desktop has no supported X11 window manager')
  return Number.parseInt(match[1]!, 16)
}

export function createLocalGuestDesktop(options: LocalGuestDesktopOptions): ApprovedGuestDesktop {
  const { display, xAuthorityPath } = options
  const socketNumber = /^:(0|[1-9]\d{0,4})(?:\.0)?$/.exec(display)?.[1]
  if (socketNumber === undefined) throw new Error('Guest desktop requires a local X11 display')
  if (!posix.isAbsolute(xAuthorityPath) || xAuthorityPath.includes('\0')) throw new Error('Guest desktop requires an absolute X11 authority path')
  const apps = new Map<string, { wmClass: string; actions: readonly LocalGuestDesktopAction[] }>()
  for (const [app, config] of Object.entries(options.apps)) {
    const actions = new Set(config.actions)
    if (!NAME.test(app) || !/^[A-Za-z0-9_.-]{1,128}$/.test(config.wmClass) || actions.size === 0 ||
      [...actions].some(action => action !== 'status' && action !== 'activate')) throw new Error('Invalid Guest desktop app or action')
    apps.set(app, { wmClass: config.wmClass, actions: Object.freeze([...actions]) })
  }
  if (apps.size < 1 || apps.size > 16) throw new Error('Invalid Guest desktop apps')
  const env = { DISPLAY: display, XAUTHORITY: xAuthorityPath, LC_ALL: 'C' }
  return {
    apps: Object.freeze(Object.fromEntries([...apps].map(([name, config]) => [name, config.actions]))),
    async act(app, action, _scope, signal) {
      const config = apps.get(app)
      if (!config?.actions.some(allowed => allowed === action)) throw new Error('Guest desktop action unavailable')
      const uid = nonRootGuest()
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
      bounded.throwIfAborted()
      const authority = await lstat(xAuthorityPath).catch(() => undefined)
      const socket = await lstat('/tmp/.X11-unix/X' + socketNumber).catch(() => undefined)
      if (!authority?.isFile() || authority.uid !== uid || (authority.mode & 0o077) || !socket?.isSocket() || socket.uid !== uid) {
        throw new Error('Guest desktop requires an owned local X11 display and private authority file')
      }
      try {
        const window = await findWindow(config.wmClass, uid, env, bounded)
        if (action === 'status') {
          if (window === undefined) return 'Configured application is not open.'
          return await activeWindow(env, bounded) === window
            ? 'Configured application is active.' : 'Configured application is open.'
        }
        if (window !== undefined) {
          await runX11('/usr/bin/wmctrl', ['-i', '-a', '0x' + window.toString(16)], env, bounded)
          for (let attempt = 0; attempt < 8; attempt++) {
            if (await activeWindow(env, bounded) === window) return 'Configured application is active.'
            await wait(50, undefined, { signal: bounded })
          }
        }
      } catch {
        bounded.throwIfAborted()
        throw new Error('Guest X11 operation failed or is unsupported')
      }
      throw new Error('Guest desktop did not activate the configured application')
    },
  }
}
