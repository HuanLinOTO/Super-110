import { describe, expect, it } from 'vitest'
import { threadKey, threadRefSchema, ticketSchema, triggerSchema } from '../src/domain/model.ts'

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
