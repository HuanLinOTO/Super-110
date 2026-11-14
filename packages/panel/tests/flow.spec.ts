import { describe, expect, it } from 'vitest'
import { mergeFlow } from '../src/flow.ts'
import type { MessageRecordView, TicketView } from '../src/contract.ts'

const thread = { source: 'onebot', instance: 'default', channel: 'group', channelId: '1001', channelName: '技术群' }

function message(overrides: Partial<MessageRecordView> = {}): MessageRecordView {
  return {
    at: 1_700_000_000_000,
    direction: 'in',
    thread,
    sender: { id: '3509949348', name: 'huanlin' },
    text: '在吗',
    attachments: 0,
    verdict: 'woken',
    ...overrides,
  }
}

function ticket(overrides: Partial<TicketView> & { id: string }): TicketView {
  return {
    revision: 1,
    goal: '目标 ' + overrides.id,
    stage: 'working',
    priority: 'normal',
    status: 'open',
    threads: [{ key: 'onebot/default/group:1001', channel: 'group', channelId: '1001' }],
    heartbeatAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

describe('mergeFlow', () => {
  it('puts the three records on one timeline, newest first', () => {
    const flow = mergeFlow({
      messages: [message({ at: 300 }), message({ at: 100, direction: 'out', verdict: 'sent' })],
      tickets: [ticket({ id: 'tk-1', createdAt: 200 })],
      limit: 80,
    })
    expect(flow.map((entry) => [entry.kind, entry.at])).toEqual([
      ['in', 300],
      ['dispatch', 200],
      ['out', 100],
    ])
  })

  it('keeps the order stable for two rows stamped in the same millisecond', () => {
    const once = mergeFlow({
      messages: [message({ at: 200 }), message({ at: 200, direction: 'out', verdict: 'sent' })],
      tickets: [ticket({ id: 'tk-1', createdAt: 200 })],
      limit: 80,
    })
    const twice = mergeFlow({
      messages: [message({ at: 200, direction: 'out', verdict: 'sent' }), message({ at: 200 })],
      tickets: [ticket({ id: 'tk-1', createdAt: 200 })],
      limit: 80,
    })
    // The ledger's own order must not leak through: a feed that reshuffles
    // between polls reads as if it were inventing an order.
    expect(once.map((entry) => entry.kind)).toEqual(twice.map((entry) => entry.kind))
  })

  it('returns the newest rows up to the limit', () => {
    const flow = mergeFlow({
      messages: [message({ at: 100 }), message({ at: 200 }), message({ at: 300 })],
      tickets: [],
      limit: 2,
    })
    expect(flow.map((entry) => entry.at)).toEqual([300, 200])
  })

  it('carries the conditions a reader checks the verdict against', () => {
    const [inbound] = mergeFlow({
      messages: [message({ addressed: false, origin: 'person', attachments: 2 })],
      tickets: [],
      limit: 10,
    })
    expect(inbound).toMatchObject({ kind: 'in', addressed: false, origin: 'person', attachments: 2 })
  })

  it('keeps a delivery failure and its reason', () => {
    const [outbound] = mergeFlow({
      messages: [message({ direction: 'out', verdict: 'failed', note: 'no live source for "onebot/other"' })],
      tickets: [],
      limit: 10,
    })
    expect(outbound).toMatchObject({ kind: 'out', verdict: 'failed', note: 'no live source for "onebot/other"' })
  })

  it('carries the ticket a person would ask about', () => {
    const [dispatched] = mergeFlow({
      messages: [],
      tickets: [ticket({
        id: 'tk-9',
        goal: '把日志翻一遍',
        stage: 'working',
        latestReport: { kind: 'progress', text: '看着呢', at: 1_700_000_050_000 },
      })],
      limit: 10,
    })
    expect(dispatched).toMatchObject({
      kind: 'dispatch',
      ticketId: 'tk-9',
      goal: '把日志翻一遍',
      stage: 'working',
      latestReport: { kind: 'progress', text: '看着呢' },
    })
  })
})
