import { describe, expect, it } from 'vitest'
import type { ThreadRef, Trigger } from '../src/domain/model.ts'
import { threadKey } from '../src/domain/model.ts'
import { SeenTriggers, decideIngest, isListenedThread, type IngestPolicy } from '../src/ingest/gate.ts'

const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }
const privateChat: ThreadRef = { source: 'onebot', instance: 'default', channel: 'private', channelId: '3509949348' }
const otherGroup: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '999' }
const issue: ThreadRef = { source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#12' }

const policy: IngestPolicy = { listenGroups: ['747348481'], listenPrivate: ['3509949348'] }

function trigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'onebot/default/msg-1',
    receivedAt: 1_700_000_000_000,
    thread: group,
    sender: { id: '10001', name: '某甲' },
    text: '在吗',
    attachments: [],
    addressed: true,
    origin: 'person',
    ...overrides,
  }
}

describe('isListenedThread', () => {
  it('admits only configured groups and private chats', () => {
    expect(isListenedThread(group, policy)).toBe(true)
    expect(isListenedThread(privateChat, policy)).toBe(true)
    expect(isListenedThread(otherGroup, policy)).toBe(false)
  })

  it('admits nothing when the lists are empty — a bot must not answer by accident', () => {
    expect(isListenedThread(group, { listenGroups: [], listenPrivate: [] })).toBe(false)
  })

  it('refuses a channel kind it has no rule for', () => {
    expect(isListenedThread({ ...group, channel: 'discussion' }, policy)).toBe(false)
  })

  it('reads issue threads against their own list, because an issue is not a group', () => {
    expect(isListenedThread(issue, { ...policy, listenIssues: ['github:acme/widgets#12'] })).toBe(true)
    expect(isListenedThread(issue, policy)).toBe(false)
    // A bare entry is the whole channel id, and a GitHub id already names its
    // repository, so the unqualified form is unambiguous here. The `github:`
    // prefix is for the platforms whose ids are bare numbers.
    expect(isListenedThread(issue, { ...policy, listenIssues: ['acme/widgets#12'] })).toBe(true)
    expect(isListenedThread(issue, { ...policy, listenIssues: ['onebot:acme/widgets#12'] })).toBe(false)
  })

  it('reads the same lists as exclusions under a denylist', () => {
    const deny: IngestPolicy = { ...policy, listenMode: 'denylist' }
    expect(isListenedThread(group, deny)).toBe(false)
    expect(isListenedThread(privateChat, deny)).toBe(false)
    expect(isListenedThread(otherGroup, deny)).toBe(true)
  })

  it('admits everything under an empty denylist, which is what makes it a denylist', () => {
    const deny: IngestPolicy = { listenMode: 'denylist', listenGroups: [], listenPrivate: [] }
    expect(isListenedThread(group, deny)).toBe(true)
    expect(isListenedThread(otherGroup, deny)).toBe(true)
  })

  it('still refuses a channel kind it has no rule for, either way', () => {
    const deny: IngestPolicy = { ...policy, listenMode: 'denylist' }
    expect(isListenedThread({ ...group, channel: 'discussion' }, deny)).toBe(false)
  })

  it('admits an issue under an empty denylist, so a fresh deployment is not silent', () => {
    const deny: IngestPolicy = { listenMode: 'denylist', listenGroups: [], listenPrivate: [] }
    expect(isListenedThread(issue, deny)).toBe(true)
  })

  it('keeps a platform-qualified entry from opening the same id on another platform', () => {
    const telegram: ThreadRef = { source: 'telegram', instance: 'default', channel: 'private', channelId: '3509949348' }
    const scoped: IngestPolicy = { listenGroups: [], listenPrivate: ['telegram:3509949348'] }
    expect(isListenedThread(telegram, scoped)).toBe(true)
    expect(isListenedThread(privateChat, scoped)).toBe(false)
  })

  it('excludes only the named platform under a denylist, leaving the same id elsewhere alone', () => {
    const telegram: ThreadRef = { source: 'telegram', instance: 'default', channel: 'private', channelId: '3509949348' }
    const deny: IngestPolicy = { listenMode: 'denylist', listenGroups: [], listenPrivate: ['telegram:3509949348'] }
    expect(isListenedThread(telegram, deny)).toBe(false)
    expect(isListenedThread(privateChat, deny)).toBe(true)
  })
})

describe('decideIngest', () => {
  it('drops the bot\'s own traffic before anything else', () => {
    const decision = decideIngest({ trigger: trigger({ origin: 'bot', thread: otherGroup }), policy, seen: new SeenTriggers() })
    expect(decision).toEqual({ action: 'drop', reason: 'self' })
  })

  it('drops a replayed message so a reconnect cannot double-answer', () => {
    const seen = new SeenTriggers()
    seen.add('onebot/default/msg-1')
    expect(decideIngest({ trigger: trigger(), policy, seen })).toEqual({ action: 'drop', reason: 'duplicate' })
  })

  it('drops a conversation the deployment never opened', () => {
    expect(decideIngest({ trigger: trigger({ thread: otherGroup }), policy, seen: new SeenTriggers() })).toEqual({
      action: 'drop',
      reason: 'not-listening',
    })
  })

  it('drops ambient chatter nobody addressed to the bot', () => {
    expect(decideIngest({ trigger: trigger({ addressed: false }), policy, seen: new SeenTriggers() })).toEqual({
      action: 'drop',
      reason: 'ambient',
    })
  })

  it('wakes for a message that addresses the bot in a listened conversation', () => {
    expect(decideIngest({ trigger: trigger(), policy, seen: new SeenTriggers() })).toEqual({ action: 'wake' })
  })

  it('lets a following ticket outrank the ambient filter, because the worker asked for it', () => {
    const followed = new Set([threadKey(group)])
    expect(
      decideIngest({ trigger: trigger({ addressed: false }), policy, seen: new SeenTriggers(), followedThreads: followed }),
    ).toEqual({ action: 'wake' })
  })

  it('still refuses an unlistened conversation even when a stale ticket claims it', () => {
    const followed = new Set([threadKey(otherGroup)])
    expect(
      decideIngest({ trigger: trigger({ thread: otherGroup }), policy, seen: new SeenTriggers(), followedThreads: followed }),
    ).toEqual({ action: 'drop', reason: 'not-listening' })
  })
})

describe('SeenTriggers', () => {
  it('remembers what it was given', () => {
    const seen = new SeenTriggers()
    expect(seen.has('a')).toBe(false)
    seen.add('a')
    expect(seen.has('a')).toBe(true)
    expect(seen.size).toBe(1)
  })

  it('is idempotent, so double-recording does not grow the set', () => {
    const seen = new SeenTriggers()
    seen.add('a')
    seen.add('a')
    expect(seen.size).toBe(1)
  })

  it('evicts the oldest id instead of growing without bound', () => {
    const seen = new SeenTriggers(3)
    for (const id of ['a', 'b', 'c', 'd']) seen.add(id)
    expect(seen.size).toBe(3)
    expect(seen.has('a')).toBe(false)
    expect(seen.has('d')).toBe(true)
  })
})
