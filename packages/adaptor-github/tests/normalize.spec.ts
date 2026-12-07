import { describe, expect, it } from 'vitest'
import {
  addressedTo,
  channelIdOf,
  normalizeComment,
  normalizeIssueBody,
  parseChannelId,
  threadOf,
  type GitHubSelf,
} from '../src/normalize.ts'
import type { GitHubComment, GitHubIssue } from '../src/wire.ts'

const self: GitHubSelf = { login: 'octocat', id: '4242', name: 'Octo Cat' }
const options = { instance: 'default', self, mention: '' }

function comment(overrides: Partial<GitHubComment> = {}): GitHubComment {
  return {
    id: 1,
    body: '这个页面白屏了',
    user: { login: 'someone', id: 777 },
    created_at: '2026-01-01T00:00:00Z',
    html_url: 'https://github.test/x',
    ...overrides,
  }
}

describe('issue addresses', () => {
  it('round-trips owner/repo#number', () => {
    expect(parseChannelId(channelIdOf('acme/widgets', '12'))).toEqual({ owner: 'acme', repo: 'widgets', number: '12' })
  })

  it('refuses anything it did not build, rather than posting somewhere surprising', () => {
    // Half an address would put a comment about somebody's bug under somebody
    // else's repository, so every one of these has to fail closed.
    expect(parseChannelId('acme/widgets')).toBeUndefined()
    expect(parseChannelId('acme#12')).toBeUndefined()
    expect(parseChannelId('#12')).toBeUndefined()
    expect(parseChannelId('acme/widgets#twelve')).toBeUndefined()
    expect(parseChannelId('acme/extra/widgets#12')).toBeUndefined()
    expect(parseChannelId('')).toBeUndefined()
  })

  it('names the channel issue, because GitHub keeps issues and pull requests in one number space', () => {
    expect(threadOf(options, 'acme/widgets', '12')).toEqual({
      source: 'github',
      instance: 'default',
      channel: 'issue',
      channelId: 'acme/widgets#12',
    })
  })
})

describe('addressedTo', () => {
  it('recognizes the account login when no handle is configured', () => {
    expect(addressedTo('@octocat 看一下这个', 'octocat')).toBe(true)
  })

  it('ignores a longer login that merely starts the same way', () => {
    // GitHub logins are letters, digits and hyphens: any of those continuing
    // the run means the mention was somebody else's name.
    expect(addressedTo('@octocat-dev 看一下', 'octocat')).toBe(false)
    expect(addressedTo('@octocats 看一下', 'octocat')).toBe(false)
    expect(addressedTo('@octocat 看一下', 'octocat')).toBe(true)
    expect(addressedTo('@octocat. 看一下', 'octocat')).toBe(true)
  })

  it('is case-insensitive, because GitHub logins are', () => {
    expect(addressedTo('@OctoCat ping', 'octocat')).toBe(true)
  })

  it('says no when no handle is known at all', () => {
    expect(addressedTo('@anything', '')).toBe(false)
  })
})

describe('normalizeComment', () => {
  it('flattens one comment into a trigger', () => {
    const event = normalizeComment(comment({ body: '@octocat 看下' }), threadOf(options, 'acme/widgets', '12'), options)
    expect(event).toMatchObject({
      eventId: '1',
      addressed: true,
      origin: 'person',
      text: '@octocat 看下',
      sender: { id: '777', name: 'someone' },
      thread: { channelId: 'acme/widgets#12' },
    })
  })

  it("drops the account's own comment, because a bot answering itself never stops", () => {
    expect(normalizeComment(comment({ user: { login: 'OctoCat', id: 4242 } }), threadOf(options, 'acme/widgets', '12'), options)).toBeUndefined()
  })

  it('keeps a comment whose author was deleted', () => {
    const event = normalizeComment(comment({ user: null }), threadOf(options, 'acme/widgets', '12'), options)
    expect(event?.sender).toEqual({ id: 'ghost', name: 'ghost' })
  })

  it('leaves a comment that mentioned nobody unaddressed', () => {
    const event = normalizeComment(comment({ body: '两个人自己聊' }), threadOf(options, 'acme/widgets', '12'), options)
    expect(event?.addressed).toBe(false)
  })
})

function issue(overrides: Partial<GitHubIssue> = {}): GitHubIssue {
  return {
    id: 900012,
    number: 12,
    title: 'Audit',
    body: '@octocat 查一下有没有硬编码凭证',
    html_url: 'https://github.test/acme/widgets#12',
    url: 'https://api.github.com/repos/acme/widgets/issues/12',
    comments: 0,
    updated_at: '2026-01-01T00:00:00Z',
    user: { login: 'someone', id: 777 },
    ...overrides,
  }
}

describe('normalizeIssueBody', () => {
  it('flattens an opening addressed to the account', () => {
    const event = normalizeIssueBody(issue(), threadOf(options, 'acme/widgets', '12'), options)
    expect(event).toMatchObject({
      eventId: 'issue:900012',
      addressed: true,
      origin: 'person',
      text: '@octocat 查一下有没有硬编码凭证',
      sender: { id: '777', name: 'someone' },
      thread: { channelId: 'acme/widgets#12' },
    })
  })

  it('says nothing about an opening nobody addressed to it', () => {
    // A body is the thread's context far more often than it is a request;
    // answering every issue a repository gains is what gets a bot muted.
    expect(normalizeIssueBody(issue({ body: '记一下' }), threadOf(options, 'acme/widgets', '12'), options)).toBeUndefined()
  })

  it('says nothing once the thread has comments, because the opening is then context', () => {
    expect(normalizeIssueBody(issue({ comments: 3 }), threadOf(options, 'acme/widgets', '12'), options)).toBeUndefined()
  })

  it("drops an opening the account wrote itself, because a bot answering itself never stops", () => {
    expect(
      normalizeIssueBody(issue({ user: { login: 'OctoCat', id: 4242 } }), threadOf(options, 'acme/widgets', '12'), options),
    ).toBeUndefined()
  })
})
