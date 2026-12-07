import { describe, expect, it } from 'vitest'
import type { InboundEvent, SourceHost } from '@super110/core'
import { GitHubSource, NO_CREDENTIAL, type GitHubSourceOptions } from '../src/source.ts'
import { MockGitHub } from '../src/testing/mock-github.ts'

/** The source polls on a timer, so a test waits for an effect rather than for a duration. */
async function waitUntil(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the source')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * Wait for a settled polling pass.
 *
 * `start` returns before the first round trip on purpose — a slow network must
 * not hold the whole profile up — so a test that depends on the bookmark being
 * set has to wait for it rather than assume it.
 */
async function listening(h: { source: GitHubSource }): Promise<void> {
  await waitUntil(() => h.source.status().link === 'up')
}

function harness(overrides: Partial<GitHubSourceOptions> = {}) {
  const github = new MockGitHub({ login: 'octocat' })
  const events: InboundEvent[] = []
  const logs: string[] = []
  const host: SourceHost = {
    ingest: async (event) => {
      events.push(event)
    },
    log: (level, message) => {
      logs.push(level + ': ' + message)
    },
  }
  const source = new GitHubSource(
    {
      instance: 'default',
      token: 'ghp_test',
      apiBaseUrl: 'https://api.github.com',
      pollIntervalMs: 20,
      reconnectDelayMs: 20,
      requestTimeoutMs: 2000,
      mention: '',
      repos: [],
      fetch: github.fetch,
      ...overrides,
    },
    host,
  )
  return { github, events, logs, source }
}

describe('GitHubSource', () => {
  it('asks who the token belongs to, because an @ has to be recognized', async () => {
    const h = harness()
    await h.source.start()
    await h.source.stop()
    expect(h.source.status().self).toEqual({ id: '4242', name: 'Octo Cat', avatar: 'https://example.test/o.png' })
    expect(h.github.calls.some((call) => call.path === '/user' && call.token === 'ghp_test')).toBe(true)
  })

  it('says what it is waiting for, because a stream nobody has written to looks exactly like a broken one', async () => {
    const h = harness()
    await h.source.start()
    await listening(h)
    // The account is known, so the @ is named back: an instruction to be
    // mentioned that does not say which handle is not an instruction.
    expect(h.source.status().detail).toBe('等 @octocat · 通知流空着')
    await h.source.stop()
  })

  it('counts what the last pass found, so a quiet adapter is visibly still asking', async () => {
    const h = harness()
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    expect(h.source.status().detail).toBe('等 @octocat · 通知 1 条')
    await h.source.stop()
  })

  it('names the configured handle instead of the account when one is set', async () => {
    const h = harness({ mention: 'eleven' })
    await h.source.start()
    await listening(h)
    expect(h.source.status().detail).toBe('等 @eleven · 通知流空着')
    await h.source.stop()
  })

  it('stays on the page with a reason when there is no credential at all', async () => {
    const h = harness({ token: '' })
    await h.source.start()
    // Down, but present: the card is where this adapter explains itself, and a
    // source that never started has no card to explain anything on.
    expect(h.source.status().link).toBe('down')
    expect(h.source.status().detail).toBe(NO_CREDENTIAL)
    await h.source.stop()
    // Nothing to ask with, so nothing was asked.
    expect(h.github.calls).toEqual([])
  })

  it('says nothing about a thread it has just met, and opens no comment stream for it', async () => {
    const h = harness()
    h.github.addComment('acme/widgets', '12', '@octocat 一个月前的问题', { at: '2026-01-01T00:00:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    await h.source.stop()
    // A bot that arrives mid-conversation and answers the backlog is a bot that
    // looks broken to everybody who had already moved on.
    expect(h.events).toEqual([])
    // The opening is read once; the comment stream is not opened at all, because
    // a page of somebody's history is not a trigger and every watched thread
    // would cost one.
    expect(h.github.calls.some((call) => call.path.includes('/comments'))).toBe(false)
  })

  it('hands over an opening addressed to it, which no comment would ever carry', async () => {
    const h = harness()
    h.github.open('acme/widgets', '12', '@octocat 帮我看看这个仓库', { at: '2026-01-01T00:00:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await waitUntil(() => h.events.length > 0)
    await h.source.stop()
    // An issue is started with a body and GitHub notifies the account an @ names,
    // but the body is not a comment: a source that only reads comments never
    // hears the one request a fresh thread contains.
    expect(h.events[0]).toMatchObject({
      eventId: 'issue:900012',
      text: '@octocat 帮我看看这个仓库',
      addressed: true,
      origin: 'person',
      sender: { id: '777', name: 'someone' },
      thread: { source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#12' },
    })
    expect(h.github.openingReactions).toEqual([{ channelId: 'acme/widgets#12', content: 'eyes' }])
  })

  it('leaves an opening alone once people are talking in the thread', async () => {
    const h = harness()
    h.github.open('acme/widgets', '12', '@octocat 帮我看看这个仓库', { at: '2026-01-01T00:00:00Z' })
    h.github.addComment('acme/widgets', '12', '两个人自己聊', { at: '2026-01-01T00:05:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:05:00Z')
    await h.source.start()
    await listening(h)
    await h.source.stop()
    // Once there are comments the opening is context, and answering it again on
    // the next start would be the bot replying to its own conversation.
    expect(h.events).toEqual([])
    expect(h.github.openingReactions).toEqual([])
  })

  it('reads the opening of an issue it found by polling a repository', async () => {
    // The shape of a person filing an issue in their own repository: GitHub tells
    // the account nothing about its own repository's traffic, so nobody is
    // notified and only the direct poll finds the thread.
    const h = harness({ repos: ['me/own'] })
    await h.source.start()
    await waitUntil(() => h.github.calls.some((call) => call.path.startsWith('/repos/me/own/issues?')))
    h.github.open('me/own', '1', '@octocat 审一下这个仓库')
    await waitUntil(() => h.events.length > 0, 5000)
    await h.source.stop()
    expect(h.events[0]).toMatchObject({ text: '@octocat 审一下这个仓库', addressed: true, thread: { channelId: 'me/own#1' } })
  })

  it('hands over a comment said after it started listening', async () => {
    const h = harness()
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    h.github.addComment('acme/widgets', '12', '@octocat 这个页面白屏了', { at: '2026-01-01T00:05:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:05:00Z')
    await waitUntil(() => h.events.length > 0)
    await h.source.stop()
    expect(h.events[0]).toMatchObject({
      text: '@octocat 这个页面白屏了',
      addressed: true,
      thread: { source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#12' },
    })
  })

  it('puts an eye on the comment that called it', async () => {
    const h = harness()
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    const comment = h.github.addComment('acme/widgets', '12', '@octocat 在吗', { at: '2026-01-01T00:05:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:05:00Z')
    await waitUntil(() => h.events.length > 0)
    await h.source.stop()
    expect(h.github.reactions).toEqual([{ commentId: String(comment.id), content: 'eyes' }])
  })

  it('reacts to nothing when the comment was not addressed to it', async () => {
    const h = harness()
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    h.github.addComment('acme/widgets', '12', '顺手记一下', { at: '2026-01-01T00:05:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:05:00Z')
    await waitUntil(() => h.events.length > 0)
    await h.source.stop()
    // The eye means "seen, on it". A bot that puts one on every comment in every
    // watched thread is noise in a person's own notification trail.
    expect(h.github.reactions).toEqual([])
  })

  it('does not hand the same comment over twice', async () => {
    const h = harness()
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    h.github.addComment('acme/widgets', '12', '@octocat 一', { at: '2026-01-01T00:05:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:05:00Z')
    await waitUntil(() => h.events.length > 0)
    // Another notification for the same thread, and the same comment is still
    // the newest: the bookmark is what stops a second answer.
    h.github.notify('acme/widgets', '12', '2026-01-01T00:06:00Z')
    await waitUntil(() => h.github.calls.filter((call) => call.path.includes('since=')).length >= 2)
    await h.source.stop()
    expect(h.events).toHaveLength(1)
  })

  it("ignores its own comment, because this adapter is a person's account", async () => {
    const h = harness()
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    h.github.addComment('acme/widgets', '12', '我看看', { login: 'octocat', at: '2026-01-01T00:05:00Z' })
    h.github.notify('acme/widgets', '12', '2026-01-01T00:05:00Z')
    await waitUntil(() => h.github.calls.some((call) => call.path.includes('since=')))
    await h.source.stop()
    expect(h.events).toEqual([])
  })

  it('sees a comment in a watched repository that nobody was notified about', async () => {
    // The shape of a person testing their own bot: their own repository, their own
    // comment. GitHub notifies an account about nobody's traffic but its own, so
    // that stream stays empty forever and only a direct poll can find this.
    const h = harness({ repos: ['me/own'] })
    await h.source.start()
    await waitUntil(() => h.github.calls.some((call) => call.path.startsWith('/repos/me/own/issues?')))
    h.github.addComment('me/own', '1', '@octocat 在吗')
    await waitUntil(() => h.events.length > 0, 5000)
    await h.source.stop()
    expect(h.events[0]).toMatchObject({
      text: '@octocat 在吗',
      addressed: true,
      thread: { channelId: 'me/own#1' },
    })
  })

  it('does not poll a repository nobody named', async () => {
    const h = harness()
    h.github.notify('acme/widgets', '12', '2026-01-01T00:00:00Z')
    await h.source.start()
    await listening(h)
    await h.source.stop()
    // The notification stream is free; listing issues is one request per
    // repository per tick, and nobody asked for that.
    expect(h.github.calls.some((call) => call.path.includes('/issues?'))).toBe(false)
  })

  it('follows only the repositories it was told to follow', async () => {
    const h = harness({ repos: ['acme/widgets'] })
    h.github.notify('other/thing', '7', '2026-01-01T00:00:00Z')
    await h.source.start()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await h.source.stop()
    expect(h.github.calls.some((call) => call.path.includes('/repos/other/thing/'))).toBe(false)
  })

  it('skips a subject with no comment stream instead of retrying it forever', async () => {
    const h = harness()
    h.github.notify('acme/widgets', '9', '2026-01-01T00:00:00Z', 'Discussion')
    await h.source.start()
    await waitUntil(() => h.logs.length > 0)
    await h.source.stop()
    expect(h.logs.filter((line) => line.includes('Discussion'))).toHaveLength(1)
  })

  it('posts the answer as a comment on the issue', async () => {
    const h = harness()
    await h.source.start()
    const receipt = await h.source.deliver(
      { source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#12' },
      { text: '查了一下，是缓存没失效' },
    )
    await h.source.stop()
    expect(receipt.thread.channelId).toBe('acme/widgets#12')
    const posted = h.github.calls.find((call) => call.method === 'POST')
    expect(posted?.path).toBe('/repos/acme/widgets/issues/12/comments')
    expect(posted?.body).toEqual({ body: '查了一下，是缓存没失效' })
    expect(h.github.threads.get('acme/widgets#12')?.map((c) => c.body)).toEqual(['查了一下，是缓存没失效'])
  })

  it('turns a URL attachment into markdown and reports a local one it cannot send', async () => {
    const h = harness()
    await h.source.start()
    await h.source.deliver(
      { source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#12' },
      { text: '截图如下', attachments: ['https://example.test/a.png', '/tmp/local.png'] },
    )
    await h.source.stop()
    expect(h.github.threads.get('acme/widgets#12')?.[0]?.body).toBe('截图如下\n\n![image](https://example.test/a.png)')
    expect(h.logs.some((line) => line.includes('/tmp/local.png'))).toBe(true)
  })

  it('refuses a thread that belongs to another source', async () => {
    const h = harness()
    await h.source.start()
    await expect(
      h.source.deliver({ source: 'onebot', instance: 'default', channel: 'group', channelId: '1' }, { text: 'hi' }),
    ).rejects.toThrow(/refusing to deliver/)
    await h.source.stop()
  })

  it('refuses a thread it cannot turn into an issue address', async () => {
    const h = harness()
    await h.source.start()
    await expect(
      h.source.deliver({ source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets' }, { text: 'hi' }),
    ).rejects.toThrow(/not an issue address/)
    await h.source.stop()
  })

  it('reads a comment back by id, which is how a quote is resolved', async () => {
    const h = harness()
    const stored = h.github.addComment('acme/widgets', '12', '原来的话', { at: '2026-01-01T00:00:00Z' })
    await h.source.start()
    const read = await h.source.message(
      { source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#12' },
      String(stored.id),
    )
    await h.source.stop()
    expect(read).toMatchObject({ id: String(stored.id), text: '原来的话' })
  })
})
