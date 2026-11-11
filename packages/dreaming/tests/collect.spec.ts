import { describe, expect, it } from 'vitest'
import { classifyRole, collectWindow, renderWindow, type RawEvent, type SessionReader, type TicketFact } from '../src/collect.ts'

const OWNERS = ['onebot:3509949348', 'github:94176676', '600000000']

describe('classifyRole', () => {
  it('recognises an owner written as platform:id', () => {
    expect(classifyRole('<msg sender="幻灵qwq(3509949348)">hi</msg>', OWNERS)).toBe('owner')
  })

  it('recognises a bare owner id', () => {
    expect(classifyRole('<msg sender="某人(600000000)">hi</msg>', OWNERS)).toBe('owner')
  })

  it('calls everyone else a member', () => {
    expect(classifyRole('<msg sender="路人(123)">hi</msg>', OWNERS)).toBe('member')
  })

  it('fails closed when there is no sender attribute', () => {
    expect(classifyRole('a tool result with no sender', OWNERS)).toBe('unknown')
  })

  it('fails closed when the owner list is empty', () => {
    expect(classifyRole('<msg sender="幻灵qwq(3509949348)">hi</msg>', [])).toBe('member')
  })
})

function readerOf(sessions: Record<string, RawEvent[]>): SessionReader {
  return {
    sessionsSince: async () => Object.keys(sessions),
    eventsOf: async (id) => sessions[id] ?? [],
  }
}

const noTickets = { endedBetween: (): TicketFact[] => [] }

describe('collectWindow', () => {
  it('keeps only events inside the interval', async () => {
    const sessions = readerOf({
      s1: [
        { seq: 1, at: 100, type: 'user', text: 'before' },
        { seq: 2, at: 200, type: 'user', text: 'inside' },
        { seq: 3, at: 400, type: 'user', text: 'after' },
      ],
    })
    const window = await collectWindow({
      since: 150, until: 300, sessions, tickets: noTickets, owners: OWNERS, maxEvents: 50,
    })
    expect(window.events.map((e) => e.text)).toEqual(['inside'])
    expect(window.events[0].id).toBe('s1#2')
  })

  it('orders events chronologically across sessions', async () => {
    const sessions = readerOf({
      late: [{ seq: 1, at: 300, type: 'user', text: 'third' }],
      early: [
        { seq: 1, at: 100, type: 'user', text: 'first' },
        { seq: 2, at: 200, type: 'user', text: 'second' },
      ],
    })
    const window = await collectWindow({
      since: 0, until: 400, sessions, tickets: noTickets, owners: OWNERS, maxEvents: 50,
    })
    expect(window.events.map((e) => e.text)).toEqual(['first', 'second', 'third'])
  })

  it('keeps the newest events and reports the cut', async () => {
    const many: RawEvent[] = Array.from({ length: 10 }, (_, i) => ({
      seq: i + 1, at: 100 + i, type: 'user', text: 'e' + (i + 1),
    }))
    const window = await collectWindow({
      since: 0, until: 500, sessions: readerOf({ s: many }), tickets: noTickets, owners: OWNERS, maxEvents: 3,
    })
    expect(window.truncated).toBe(true)
    expect(window.events.map((e) => e.text)).toEqual(['e8', 'e9', 'e10'])
  })

  it('does not claim truncation when everything fits', async () => {
    const window = await collectWindow({
      since: 0, until: 500,
      sessions: readerOf({ s: [{ seq: 1, at: 100, type: 'user', text: 'only' }] }),
      tickets: noTickets, owners: OWNERS, maxEvents: 3,
    })
    expect(window.truncated).toBe(false)
  })

  it('carries the ended tickets through untouched', async () => {
    const ticket: TicketFact = {
      id: 't1', goal: 'fix it', status: 'ended',
      reports: [{ kind: 'failed', text: 'boom', at: 120 }],
    }
    const window = await collectWindow({
      since: 0, until: 500, sessions: readerOf({}), tickets: { endedBetween: () => [ticket] },
      owners: OWNERS, maxEvents: 3,
    })
    expect(window.tickets).toEqual([ticket])
  })
})

describe('renderWindow', () => {
  it('puts the citable id first on every event line', async () => {
    const window = await collectWindow({
      since: 0, until: 500,
      sessions: readerOf({ s: [{ seq: 7, at: 100, type: 'user', text: 'sender="幻灵qwq(3509949348)" 太长了' }] }),
      tickets: noTickets, owners: OWNERS, maxEvents: 3,
    })
    const text = renderWindow(window)
    expect(text).toContain('[s#7]')
    expect(text).toContain('owner#3509949348')
  })

  it('says so when the window was cut', async () => {
    const many: RawEvent[] = Array.from({ length: 5 }, (_, i) => ({
      seq: i + 1, at: 100 + i, type: 'user', text: 'x',
    }))
    const window = await collectWindow({
      since: 0, until: 500, sessions: readerOf({ s: many }), tickets: noTickets, owners: OWNERS, maxEvents: 2,
    })
    expect(renderWindow(window)).toContain('已截断')
  })
})
