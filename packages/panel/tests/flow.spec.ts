import { describe, expect, it } from 'vitest'
import { CONTEXT_LIMIT, mergeFlow } from '../src/flow.ts'
import type { FlowInboundView, MessageRecordView, TicketView } from '../src/contract.ts'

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

  it('folds traffic no trigger followed into the card of the one that did', () => {
    const flow = mergeFlow({
      messages: [
        message({ at: 300 }),
        message({ at: 100, verdict: 'dropped-ambient', text: '今天天气不错' }),
        message({ at: 200, verdict: 'dropped-ambient', text: '嗯' }),
      ],
      tickets: [],
      limit: 80,
    })
    // One row, not three: a busy group writes a hundred lines an hour, and drawn
    // as rows they bury the one that actually asked for something.
    expect(flow).toHaveLength(1)
    expect(flow[0]).toMatchObject({ kind: 'in', at: 300 })
    expect((flow[0] as FlowInboundView).context?.map((line) => line.text)).toEqual(['今天天气不错', '嗯'])
  })

  it('never mixes two conversations talking at once', () => {
    const other = { ...thread, channelId: '2002', channelName: '另一个群' }
    const flow = mergeFlow({
      messages: [
        message({ at: 300 }),
        message({ at: 100, thread: other, verdict: 'dropped-ambient', text: '别的群的话' }),
        message({ at: 200, verdict: 'dropped-ambient', text: '这个群的话' }),
      ],
      tickets: [],
      limit: 80,
    })
    const context = (flow[0] as FlowInboundView).context ?? []
    expect(context.map((line) => line.text)).toEqual(['这个群的话'])
  })

  it('draws nothing for a conversation that never asked for anything', () => {
    const flow = mergeFlow({
      messages: [
        message({ at: 100, verdict: 'dropped-ambient' }),
        message({ at: 200, verdict: 'dropped-noise' }),
      ],
      tickets: [],
      limit: 80,
    })
    expect(flow).toEqual([])
  })

  it('keeps only the newest lead-up lines', () => {
    const messages = Array.from({ length: CONTEXT_LIMIT + 4 }, (_unused, index) =>
      message({ at: index + 1, verdict: 'dropped-ambient', text: 'm' + String(index) }))
    const flow = mergeFlow({ messages: [...messages, message({ at: 999 })], tickets: [], limit: 80 })
    const context = (flow[0] as FlowInboundView).context ?? []
    expect(context).toHaveLength(CONTEXT_LIMIT)
    expect(context.at(-1)?.text).toBe('m' + String(CONTEXT_LIMIT + 3))
  })

  it('shows a verdict this build has never heard of instead of swallowing it', () => {
    const flow = mergeFlow({ messages: [message({ verdict: 'something-new' })], tickets: [], limit: 80 })
    expect(flow.map((entry) => entry.kind)).toEqual(['in'])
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
