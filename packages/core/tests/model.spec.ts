import { describe, expect, it } from 'vitest'
import { parseListSpec, specNamesThread, threadKey, threadLabel, threadRefSchema, ticketSchema, triggerSchema } from '../src/domain/model.ts'

const at = 1_700_000_000_000

function trigger(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ob-1',
    receivedAt: at,
    thread: { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481', channelName: 'sharepoint' },
    sender: { id: '10001', name: '某甲' },
    text: '这个页面在移动端上白屏了',
    attachments: [],
    addressed: true,
    origin: 'person',
    ...overrides,
  }
}

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tk-1',
    revision: 0,
    goal: '找到移动端白屏的根因并给出修复方案',
    status: 'open',
    priority: 'normal',
    budget: { maxTurns: 30, wallMs: 600_000 },
    threads: [{ key: 'onebot/default/group:747348481', thread: { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' } }],
    originTriggerId: 'ob-1',
    reports: [],
    heartbeatAt: at,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  }
}

describe('parseListSpec', () => {
  it('reads a bare id as an entry for every platform and every kind of conversation', () => {
    expect(parseListSpec(' 747348481 ')).toEqual({ channelId: '747348481' })
  })

  it('reads the full address into the four parts that identify one conversation', () => {
    expect(parseListSpec('feishu:default:private:oc_d32e6840')).toEqual({
      source: 'feishu',
      instance: 'default',
      channel: 'private',
      channelId: 'oc_d32e6840',
    })
  })

  it('keeps the colons that belong to the channel id, which is everything after the third one', () => {
    expect(parseListSpec('matrix:default:group:!abc:matrix.org')).toEqual({
      source: 'matrix',
      instance: 'default',
      channel: 'group',
      channelId: '!abc:matrix.org',
    })
  })

  it('drops a half-written address rather than guessing which part was left out', () => {
    expect(parseListSpec('')).toBeUndefined()
    expect(parseListSpec('   ')).toBeUndefined()
    expect(parseListSpec('telegram:')).toBeUndefined()
    expect(parseListSpec(':123456')).toBeUndefined()
    // Two and three parts are one guess away from meaning something, and that
    // guess would decide which rooms the bot talks in. They mean nothing.
    expect(parseListSpec('telegram:-1001234567890')).toBeUndefined()
    expect(parseListSpec('default:private:900')).toBeUndefined()
    expect(parseListSpec('feishu::private:oc_x')).toBeUndefined()
    expect(parseListSpec('feishu:default:private:')).toBeUndefined()
  })
})

describe('specNamesThread', () => {
  const telegramPrivate = { source: 'telegram', instance: 'default', channel: 'private', channelId: '3509949348' }
  const onebotPrivate = { source: 'onebot', instance: 'default', channel: 'private', channelId: '3509949348' }
  const address = 'telegram:default:private:3509949348'

  it('matches a bare id on any platform, which is what a single-platform list means', () => {
    expect(specNamesThread('3509949348', telegramPrivate)).toBe(true)
    expect(specNamesThread('3509949348', onebotPrivate)).toBe(true)
  })

  it('keeps a full address off the other platform that happens to share the number', () => {
    expect(specNamesThread(address, telegramPrivate)).toBe(true)
    expect(specNamesThread(address, onebotPrivate)).toBe(false)
  })

  it('keeps a full address off a group that reuses the number, and off another instance', () => {
    expect(specNamesThread(address, { ...telegramPrivate, channel: 'group' })).toBe(false)
    expect(specNamesThread(address, { ...telegramPrivate, instance: 'work' })).toBe(false)
  })

  it('never matches a full address where the caller cannot say which part it names', () => {
    expect(specNamesThread(address, { channelId: '3509949348' })).toBe(false)
    expect(specNamesThread(address, { source: 'telegram', channelId: '3509949348' })).toBe(false)
  })

  it('matches nothing for an entry that says nothing', () => {
    expect(specNamesThread('', telegramPrivate)).toBe(false)
  })
})

describe('threadKey', () => {
  it('identifies a thread by channel and id, ignoring the mutable display name', () => {
    const a = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481', channelName: 'sharepoint' }
    const b = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481', channelName: 'renamed' }
    expect(threadKey(a)).toBe('onebot/default/group:747348481')
    expect(threadKey(b)).toBe(threadKey(a))
  })

  it('keeps a private chat distinct from a group with the same numeric id', () => {
    expect(threadKey({ source: 'onebot', instance: 'd', channel: 'private', channelId: '747348481' })).not.toBe(
      threadKey({ source: 'onebot', instance: 'd', channel: 'group', channelId: '747348481' }),
    )
  })

  it('addresses a thread for people and models with every part that can collide', () => {
    // A GitHub channel id has slashes in it, which is why the parts are joined
    // with colons: a reader splitting `github:owner/repo#1` on the first slash
    // would take `owner` for a platform name.
    expect(threadLabel({ source: 'github', instance: 'default', channel: 'issue', channelId: 'acme/widgets#1' })).toBe(
      'github:default:issue:acme/widgets#1',
    )
    expect(threadLabel({ source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' })).toBe(
      'onebot:default:group:747348481',
    )
  })

  it('rejects a thread without a channel id', () => {
    expect(threadRefSchema.safeParse({ source: 'onebot', instance: 'd', channel: 'group', channelId: '' }).success).toBe(false)
  })
})

describe('trigger', () => {
  it('accepts a normalized inbound message', () => {
    expect(triggerSchema.safeParse(trigger()).success).toBe(true)
  })

  it('accepts origin "bot" — dropping self-traffic is the caller\'s job, not the schema\'s', () => {
    const parsed = triggerSchema.parse(trigger({ origin: 'bot' }))
    expect(parsed.origin).toBe('bot')
  })

  it('rejects an unknown origin so a new source cannot smuggle one in', () => {
    expect(triggerSchema.safeParse(trigger({ origin: 'system' })).success).toBe(false)
  })

  it('requires a non-empty id, because it is the idempotency key', () => {
    expect(triggerSchema.safeParse(trigger({ id: '' })).success).toBe(false)
  })

  it('requires the sender id — a display name alone is never an identity', () => {
    expect(triggerSchema.safeParse(trigger({ sender: { name: '某甲' } })).success).toBe(false)
  })
})

describe('ticket', () => {
  it('accepts a ticket with its IM extension fields', () => {
    expect(ticketSchema.safeParse(ticket()).success).toBe(true)
  })

  it('rejects a negative revision, which would break compare-and-set', () => {
    expect(ticketSchema.safeParse(ticket({ revision: -1 })).success).toBe(false)
  })

  it('rejects a zero budget, which would make the ticket un-runnable', () => {
    expect(ticketSchema.safeParse(ticket({ budget: { maxTurns: 0, wallMs: 1 } })).success).toBe(false)
  })

  it('requires a goal: a ticket without a terminal state is not a work item', () => {
    expect(ticketSchema.safeParse(ticket({ goal: '' })).success).toBe(false)
  })

  it('rejects an unknown report kind so "waiting" cannot be smuggled in as prose', () => {
    const parsed = ticketSchema.safeParse(
      ticket({ reports: [{ kind: 'waiting', text: 'blocked on review', at }] }),
    )
    expect(parsed.success).toBe(false)
  })

  it('round-trips an ended ticket through JSON without losing the ending', () => {
    const ended = ticketSchema.parse(
      ticket({ status: 'ended', ended: { at, by: 'person', reason: 'no longer needed' } }),
    )
    const again = ticketSchema.parse(JSON.parse(JSON.stringify(ended)))
    expect(again.ended).toEqual({ at, by: 'person', reason: 'no longer needed' })
  })

  it('keeps optional fields absent rather than undefined, for exactOptionalPropertyTypes', () => {
    const parsed = ticketSchema.parse(ticket())
    expect('deadline' in parsed).toBe(false)
    expect('plan' in parsed).toBe(false)
  })
})
