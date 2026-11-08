import { describe, expect, it } from 'vitest'
import { TicketBoard } from '../src/dispatch/tickets.ts'
import { isSettled, waitTool } from '../src/tools/wait.ts'
import type { Ticket } from '../src/domain/model.ts'
import type { ThreadRef } from '../src/domain/model.ts'

const thread: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function draft(overrides: Partial<Ticket> = {}): Omit<Ticket, 'revision' | 'createdAt' | 'updatedAt' | 'heartbeatAt'> {
  return {
    id: 'tk-1',
    goal: '查清楚白屏原因',
    status: 'open',
    priority: 'normal',
    budget: { maxTurns: 30, wallMs: 600_000 },
    threads: [{ key: 'onebot/default/group:747348481', thread }],
    originTriggerId: 'onebot/default/msg-1',
    reports: [],
    ...overrides,
  }
}

function tool() {
  const board = new TicketBoard()
  return { board, wait: waitTool({ board, stageOf: () => 'working' }) }
}

describe('isSettled', () => {
  it('treats a finished ticket as settled', () => {
    const board = new TicketBoard()
    const ticket = board.create(draft(), 1)
    board.end(ticket.id, 'person', 'done', 2)
    expect(isSettled(board.get(ticket.id)!)).toBe(true)
  })

  it('treats a ready report as settled even while the ticket stays open', () => {
    const board = new TicketBoard()
    const ticket = board.create(draft(), 1)
    board.report(ticket.id, { kind: 'ready', text: '查清楚了', at: 2 }, 2)
    expect(isSettled(board.get(ticket.id)!)).toBe(true)
  })

  it('does not treat progress as settled', () => {
    const board = new TicketBoard()
    const ticket = board.create(draft(), 1)
    board.report(ticket.id, { kind: 'progress', text: '在查', at: 2 }, 2)
    expect(isSettled(board.get(ticket.id)!)).toBe(false)
  })
})

describe('super110_wait', () => {
  it('returns immediately for a ticket that already has a result', async () => {
    const h = tool()
    const ticket = h.board.create(draft(), 1)
    h.board.report(ticket.id, { kind: 'ready', text: '查清楚了：缓存没带版本号', at: 2 }, 2)
    const result = (await h.wait.execute({ ticket_id: 'tk-1' }, {} as never)) as Record<string, unknown>
    expect(result['ok']).toBe(true)
    expect(result['outcome']).toBe('settled')
    expect((result['latest_report'] as { text: string }).text).toContain('缓存没带版本号')
  })

  it('wakes up as soon as the worker reports, instead of burning the whole budget', async () => {
    const h = tool()
    h.board.create(draft(), 1)
    setTimeout(() => {
      h.board.report('tk-1', { kind: 'ready', text: '好了', at: Date.now() }, Date.now())
    }, 120)
    const started = Date.now()
    const result = (await h.wait.execute({ ticket_id: 'tk-1', timeout_ms: 5000 }, {} as never)) as Record<string, unknown>
    expect(result['outcome']).toBe('settled')
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('gives up at the deadline and still reports the latest state', async () => {
    const h = tool()
    h.board.create(draft(), 1)
    h.board.report('tk-1', { kind: 'progress', text: '在查', at: 2 }, 2)
    const result = (await h.wait.execute({ ticket_id: 'tk-1', timeout_ms: 1000 }, {} as never)) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['outcome']).toBe('timeout')
    expect((result['latest_report'] as { kind: string }).kind).toBe('progress')
  })

  it('stops waiting when the turn is cancelled', async () => {
    const h = tool()
    h.board.create(draft(), 1)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const result = (await h.wait.execute(
      { ticket_id: 'tk-1', timeout_ms: 30_000 },
      { signal: controller.signal } as never,
    )) as Record<string, unknown>
    expect(result['outcome']).toBe('cancelled')
  })

  it('says so when the ticket does not exist, rather than waiting for it', async () => {
    const h = tool()
    const result = (await h.wait.execute({ ticket_id: 'tk-404' }, {} as never)) as Record<string, unknown>
    expect(result['outcome']).toBe('not-found')
  })
})
