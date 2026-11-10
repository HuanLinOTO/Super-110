import { describe, expect, it } from 'vitest'
import { GitHubApiError } from '../src/api.ts'
import { GitHubDevice, webBaseOf } from '../src/device.ts'

/** What one request looked like, so a test can assert on the wire and not just the result. */
interface Sent {
  readonly url: string
  readonly body: Record<string, string>
  readonly accept: string
}

/** The code endpoint's normal answer; every test that is about polling starts from it. */
const CODE = {
  device_code: 'dc',
  user_code: 'ABCD-1234',
  verification_uri: 'https://github.com/login/device',
  expires_in: 900,
  interval: 5,
}

function fakeGitHub(tokenAnswer: unknown = { access_token: 'gho_x' }, codeAnswer: unknown = CODE) {
  const sent: Sent[] = []
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    sent.push({
      url: url.href,
      body: Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))),
      accept: new Headers(init?.headers).get('accept') ?? '',
    })
    const answer = url.pathname === '/login/device/code' ? codeAnswer : tokenAnswer
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { sent, fetch }
}

function device(fetch: typeof globalThis.fetch) {
  return new GitHubDevice({
    clientId: 'Iv1.abc',
    webBaseUrl: 'https://github.com',
    scope: 'repo notifications',
    requestTimeoutMs: 2000,
    fetch,
  })
}

describe('webBaseOf', () => {
  it('turns the API host into the host the login pages live on', () => {
    // The token endpoints are not on api.github.com; getting this wrong is the
    // first thing every API client gets wrong.
    expect(webBaseOf('https://api.github.com')).toBe('https://github.com')
  })

  it('finds the root of an enterprise API, which puts its paths under /api/v3', () => {
    expect(webBaseOf('https://ghe.example/api/v3')).toBe('https://ghe.example')
  })

  it('leaves a host that is already the web host alone', () => {
    expect(webBaseOf('https://github.com/')).toBe('https://github.com')
  })
})

describe('GitHubDevice', () => {
  it('asks for a code on the web host, as a form, and asks for JSON back', async () => {
    const fake = fakeGitHub()
    const code = await device(fake.fetch).begin()
    expect(fake.sent[0]?.url).toBe('https://github.com/login/device/code')
    expect(fake.sent[0]?.body).toEqual({ client_id: 'Iv1.abc', scope: 'repo notifications' })
    // Without this header the same endpoint answers form-encoded and the parse
    // fails in a way that looks like GitHub refusing.
    expect(fake.sent[0]?.accept).toBe('application/json')
    expect(code.deviceCode).toBe('dc')
    expect(code.userCode).toBe('ABCD-1234')
    expect(code.intervalMs).toBe(5000)
    expect(code.expiresAt).toBeGreaterThan(Date.now())
  })

  it('falls back to the documented interval when GitHub leaves it out', async () => {
    const fake = fakeGitHub(undefined, { ...CODE, interval: undefined })
    expect((await device(fake.fetch).begin()).intervalMs).toBe(5000)
  })

  it('refuses an answer that carries no code, instead of polling nothing', async () => {
    const fake = fakeGitHub(undefined, { user_code: 'ABCD-1234' })
    await expect(device(fake.fetch).begin()).rejects.toBeInstanceOf(GitHubApiError)
  })

  it('reads a token out of the poll', async () => {
    const fake = fakeGitHub()
    const api = device(fake.fetch)
    const poll = await api.poll(await api.begin())
    expect(poll).toEqual({ state: 'ready', token: 'gho_x' })
    expect(fake.sent[1]?.body).toEqual({
      client_id: 'Iv1.abc',
      device_code: 'dc',
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    })
  })

  it('treats a person who has not opened the page yet as a state, not a failure', async () => {
    const fake = fakeGitHub({ error: 'authorization_pending' })
    const api = device(fake.fetch)
    expect(await api.poll(await api.begin())).toEqual({ state: 'pending' })
  })

  it('waits longer when GitHub says it is polling too fast', async () => {
    const fake = fakeGitHub({ error: 'slow_down', interval: 10 })
    const api = device(fake.fetch)
    // GitHub's own number plus a margin: coming back at exactly the interval it
    // named is what made it complain.
    expect(await api.poll(await api.begin())).toEqual({ state: 'slow_down', intervalMs: 15000 })
  })

  it('separates an expired code from a refused one, because only one is worth retrying', async () => {
    const expired = fakeGitHub({ error: 'expired_token' })
    const first = device(expired.fetch)
    expect(await first.poll(await first.begin())).toEqual({ state: 'expired' })
    const denied = fakeGitHub({ error: 'access_denied' })
    const second = device(denied.fetch)
    expect(await second.poll(await second.begin())).toEqual({ state: 'denied' })
  })

  it('raises an answer it has no state for, rather than looping forever', async () => {
    const fake = fakeGitHub({ error: 'device_flow_disabled' })
    const api = device(fake.fetch)
    const code = await api.begin()
    await expect(api.poll(code)).rejects.toBeInstanceOf(GitHubApiError)
  })
})
