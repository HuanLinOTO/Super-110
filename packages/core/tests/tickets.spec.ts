import { describe, expect, it } from 'vitest'
import type { NewTicket, Ticket } from '../src/domain/model.ts'
import { buildWorkerTask, outcomeOf } from '../src/dispatch/spawner.ts'
import { TicketBoard } from '../src/dispatch/tickets.ts'

const NOW = 1_700_000_000_000

function draft(overrides: Partial<NewTicket> = {}): NewTicket {
  return {
    id: 'tk-1',
    goal: '找到移动端白屏的根因',
    status: 'open',
    priority: 'normal',
    budget: { maxTurns: 30, wallMs: 600_000 },
    threads: [
      {
        key: 'onebot/default/group:747348481',
        thread: {
          source: 'onebot',
          instance: 'default',
          channel: 'group',
          channelId: '747348481',
          channelName: 'sharepoint',
        },
      },
    ],
    originTriggerId: 'onebot/default/9001',
    ...overrides,
  }
}

describe('TicketBoard', () => {
  it('assigns revision and timestamps on creation', () => {
    const board = new TicketBoard()
    const ticket = board.create(draft(), NOW)
    expect(ticket.revision).toBe(1)
    expect(ticket.createdAt).toBe(NOW)
    expect(ticket.heartbeatAt).toBe(NOW)
    expect(ticket.reports).toEqual([])
  })

  it('refuses a duplicate id instead of overwriting live state', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    expect(() => board.create(draft(), NOW)).toThrow(/already exists/)
  })

  it('increments revision on every mutation', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    const touched = board.touch('tk-1', NOW + 1)
    expect(touched.revision).toBe(2)
    const reported = board.report('tk-1', { kind: 'progress', text: '看到日志了', at: NOW + 2 }, NOW + 2)
    expect(reported.revision).toBe(3)
  })

  it('rejects a stale writer through compare-and-set', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    board.touch('tk-1', NOW + 1)
    expect(() => board.update('tk-1', (t) => t, 1, NOW + 2)).toThrow(/moved from revision 1 to 2/)
  })

  it('accepts a writer whose revision still matches', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    const updated = board.update('tk-1', (t) => ({ ...t, plan: '先看控制台' }), 1, NOW + 1)
    expect(updated.plan).toBe('先看控制台')
    expect(updated.revision).toBe(2)
  })

  it('rejects an update to a ticket that does not exist', () => {
    const board = new TicketBoard()
    expect(() => board.touch('nope')).toThrow(/does not exist/)
  })

  it('finds open tickets following a thread, which is what fans a message out', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    const thread = draft().threads[0]!.thread
    expect(board.followers(thread)).toEqual(['tk-1'])
    // A closed ticket no longer receives messages.
    board.end('tk-1', 'person', 'done', NOW + 1)
    expect(board.followers(thread)).toEqual([])
  })

  it('distinguishes a private thread from a group with the same numeric id', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    expect(
      board.followers({ source: 'onebot', instance: 'default', channel: 'private', channelId: '747348481' }),
    ).toEqual([])
  })

  it('ends a ticket once, even if asked twice', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    const first = board.end('tk-1', 'person', 'no longer needed', NOW + 1)
    const second = board.end('tk-1', 'watchdog', 'stalled', NOW + 2)
    expect(first.ended?.by).toBe('person')
    expect(second.revision).toBe(first.revision)
    expect(second.ended?.by).toBe('person')
  })

  it('filters by status and by thread', () => {
    const board = new TicketBoard()
    board.create(draft({ id: 'tk-1' }), NOW)
    board.create(draft({ id: 'tk-2', threads: [] }), NOW)
    expect(board.list({ status: 'open' })).toHaveLength(2)
    expect(board.list({ thread: draft().threads[0]!.thread })).toHaveLength(1)
  })

  it('restores from a snapshot without reusing an id', () => {
    const board = new TicketBoard()
    board.create(draft(), NOW)
    const snapshot = board.snapshot()

    const restored = new TicketBoard()
    restored.hydrate(snapshot)
    expect(restored.get('tk-1')?.goal).toBe('找到移动端白屏的根因')
    // The next id must not collide with a restored one.
    expect(restored.nextId()).toBe('tk-2')
  })
})

describe('outcomeOf', () => {
  it('treats only a completed run as success', () => {
    expect(outcomeOf({ stopReason: 'completed', output: '找到根因了' })).toEqual({ kind: 'ready', text: '找到根因了' })
  })

  it('reports a partial run as a failure rather than as a result', () => {
    const outcome = outcomeOf({ stopReason: 'max-tokens', output: '我看到' })
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') expect(outcome.reason).toContain('max-tokens')
  })

  it('separates a refusal from a failure, because they mean different things', () => {
    expect(outcomeOf({ stopReason: 'refusal', output: '' }).kind).toBe('dropped')
  })

  it('does not repeat the output when a diagnostic explains the failure', () => {
    const outcome = outcomeOf({ stopReason: 'error', output: 'garbage', diagnostic: 'provider 502' })
    if (outcome.kind === 'failed') {
      expect(outcome.reason).toContain('provider 502')
      expect(outcome.reason).not.toContain('garbage')
    }
  })
})

describe('buildWorkerTask', () => {
  it('carries the goal, the place and the report contract, because a worker shares no history', () => {
    const board = new TicketBoard()
    const ticket: Ticket = board.create(draft(), NOW)
    const task = buildWorkerTask(ticket, { text: '这个页面白屏了', sender: '某甲(10001)' })
    expect(task).toContain('找到移动端白屏的根因')
    expect(task).toContain('sharepoint(747348481)')
    expect(task).toContain('某甲(10001)')
    expect(task).toContain('这个页面白屏了')
    expect(task).toContain('无法直接与用户对话')
  })

  it('says so plainly when no conversation is attached', () => {
    const board = new TicketBoard()
    const ticket = board.create(draft({ threads: [] }), NOW)
    expect(buildWorkerTask(ticket)).toContain('（未提供）')
  })
})
