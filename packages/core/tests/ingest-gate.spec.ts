import { describe, expect, it } from 'vitest'
import type { ThreadRef, Trigger } from '../src/domain/model.ts'
import { threadKey } from '../src/domain/model.ts'
import { SeenTriggers, decideIngest, isListenedThread, type IngestPolicy } from '../src/ingest/gate.ts'

const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }
const privateChat: ThreadRef = { source: 'onebot', instance: 'default', channel: 'private', channelId: '3509949348' }
const otherGroup: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '999' }
const issue: ThreadRef = { source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#12' }

const policy: IngestPolicy = { listen: ['747348481', '3509949348'] }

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

it('admits a source wake only when the source vouches for it and still deduplicates it', () => {
  const seen = new SeenTriggers()
  const wake = trigger({ origin: 'wake', thread: { source: 'nearbot', instance: 'control-bot', channel: 'session', channelId: 'chat' } })
  const input = { policy: { listen: [] }, seen }
  expect(decideIngest({ ...input, trigger: wake })).toEqual({ action: 'wake' })
  expect(decideIngest({ ...input, trigger: { ...wake, addressed: false } })).toEqual({ action: 'drop', reason: 'not-authorized' })
  expect(decideIngest({ ...input, trigger: wake, called: () => false })).toEqual({ action: 'drop', reason: 'not-authorized' })
  seen.add(wake.id)
  expect(decideIngest({ ...input, trigger: wake })).toEqual({ action: 'drop', reason: 'duplicate' })
})

describe('isListenedThread', () => {
  it('admits a group and a private chat the list names by id', () => {
    expect(isListenedThread(group, policy)).toBe(true)
    expect(isListenedThread(privateChat, policy)).toBe(true)
    expect(isListenedThread(otherGroup, policy)).toBe(false)
  })

  it('admits nothing when the list is empty — a bot must not answer by accident', () => {
    expect(isListenedThread(group, { listen: [] })).toBe(false)
  })

  it('reads an issue like any other conversation, so it needs no list of its own', () => {
    // Neither list names it: 747348481 and 3509949348 are other conversations.
    expect(isListenedThread(issue, policy)).toBe(false)
    expect(isListenedThread(issue, { listen: ['acme/widgets#12'] })).toBe(true)
    expect(isListenedThread(issue, { listen: ['github:default:issue:acme/widgets#12'] })).toBe(true)
  })

  it('matches only the kind of conversation a full address names', () => {
    // The same number is a group and a person on QQ, and they are two rooms.
    const privateWithGroupNumber: ThreadRef = { ...group, channel: 'private' }
    const groupOnly: IngestPolicy = { listen: ['onebot:default:group:747348481'] }
    expect(isListenedThread(group, groupOnly)).toBe(true)
    expect(isListenedThread(privateWithGroupNumber, groupOnly)).toBe(false)
  })

  it('matches only the instance a full address names', () => {
    const otherInstance: ThreadRef = { ...group, instance: 'work' }
    const mainOnly: IngestPolicy = { listen: ['onebot:default:group:747348481'] }
    expect(isListenedThread(group, mainOnly)).toBe(true)
    expect(isListenedThread(otherInstance, mainOnly)).toBe(false)
  })

  it('reads a bare id as covering every kind of conversation, which is what makes it short', () => {
    const bare: IngestPolicy = { listen: ['747348481'] }
    expect(isListenedThread(group, bare)).toBe(true)
    expect(isListenedThread({ ...group, channel: 'private' }, bare)).toBe(true)
  })

  it('reads the same list as exclusions under a denylist', () => {
    const deny: IngestPolicy = { ...policy, listenMode: 'denylist' }
    expect(isListenedThread(group, deny)).toBe(false)
    expect(isListenedThread(privateChat, deny)).toBe(false)
    expect(isListenedThread(otherGroup, deny)).toBe(true)
  })

  it('admits everything under an empty denylist, which is what makes it a denylist', () => {
    const deny: IngestPolicy = { listenMode: 'denylist', listen: [] }
    expect(isListenedThread(group, deny)).toBe(true)
    expect(isListenedThread(otherGroup, deny)).toBe(true)
  })

  it('admits an issue under an empty denylist, so a fresh deployment is not silent', () => {
    const deny: IngestPolicy = { listenMode: 'denylist', listen: [] }
    expect(isListenedThread(issue, deny)).toBe(true)
  })

  it('keeps a full address from opening the same id on another platform', () => {
    const telegram: ThreadRef = { source: 'telegram', instance: 'default', channel: 'private', channelId: '3509949348' }
    const scoped: IngestPolicy = { listen: ['telegram:default:private:3509949348'] }
    expect(isListenedThread(telegram, scoped)).toBe(true)
    expect(isListenedThread(privateChat, scoped)).toBe(false)
  })

  it('excludes only the named platform under a denylist, leaving the same id elsewhere alone', () => {
    const telegram: ThreadRef = { source: 'telegram', instance: 'default', channel: 'private', channelId: '3509949348' }
    const deny: IngestPolicy = { listenMode: 'denylist', listen: ['telegram:default:private:3509949348'] }
    expect(isListenedThread(telegram, deny)).toBe(false)
    expect(isListenedThread(privateChat, deny)).toBe(true)
  })
})

describe('decideIngest', () => {
  it('drops the bot\'s own traffic before anything else', () => {
    const decision = decideIngest({ trigger: trigger({ origin: 'bot', thread: otherGroup }), policy, seen: new SeenTriggers() })
    expect(decision).toEqual({ action: 'drop', reason: 'self' })
  })

  it('applies the listen allowlist and denylist to NearBot peer threads', () => {
    const thread = { source: 'nearbot', instance: 'control-bot', channel: 'peer', channelId: 'request' }
    const seen = new SeenTriggers()
    const incoming = trigger({ origin: 'peer', thread })
    const listen = ['nearbot:control-bot:peer:request']
    expect(decideIngest({ trigger: incoming, policy: { listen: [] }, seen })).toEqual({ action: 'drop', reason: 'not-listening' })
    expect(decideIngest({ trigger: incoming, policy: { listen }, seen })).toEqual({ action: 'wake' })
    expect(decideIngest({ trigger: incoming, policy: { listenMode: 'denylist', listen }, seen })).toEqual({ action: 'drop', reason: 'not-listening' })
    expect(decideIngest({ trigger: incoming, policy: { listenMode: 'denylist', listen: [] }, seen })).toEqual({ action: 'wake' })
    expect(decideIngest({ trigger: trigger({ origin: 'bot', thread }), policy, seen })).toEqual({ action: 'drop', reason: 'self' })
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

  it('reads the summons from the source rather than from the trigger', () => {
    // Slack's thread reply: the trigger says nobody addressed the bot, and the
    // source knows the thread's root is a message it posted.
    const reply = trigger({ addressed: false, replyTo: '1700000000.000100' })
    expect(decideIngest({ trigger: reply, policy, seen: new SeenTriggers() })).toEqual({
      action: 'drop',
      reason: 'ambient',
    })
    expect(
      decideIngest({ trigger: reply, policy, seen: new SeenTriggers(), called: () => true }),
    ).toEqual({ action: 'wake' })
  })

  it('never wakes on a source that answers no, whatever the trigger claims', () => {
    expect(
      decideIngest({ trigger: trigger({ addressed: true }), policy, seen: new SeenTriggers(), called: () => false }),
    ).toEqual({ action: 'drop', reason: 'ambient' })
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
