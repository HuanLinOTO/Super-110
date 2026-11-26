import { describe, expect, it } from 'vitest'
import type { NewTicket } from '../src/domain/model.ts'
import { TicketBoard } from '../src/dispatch/tickets.ts'
import { Watchdog } from '../src/watchdog/watchdog.ts'

const T0 = 1_700_000_000_000
const policy = {
  heartbeatTimeoutMs: 60_000,
  workerTurnTimeoutMs: 600_000,
  superTurnTimeoutMs: 900_000,
  workerStallTimeoutMs: 180_000,
}

function draft(overrides: Partial<NewTicket> = {}): NewTicket {
  return {
    id: 'tk-1',
    goal: '找到根因',
    status: 'open',
    priority: 'normal',
    budget: { maxTurns: 30, wallMs: 3_600_000 },
    threads: [],
    originTriggerId: 'super110/tool',
    ...overrides,
  }
}

function harness(
  options: { superRunning?: boolean; superStartedAt?: number; progress?: number } = {},
) {
  const board = new TicketBoard()
  const interrupts: string[] = []
  const cancelled: string[] = []
  const woke: string[][] = []
  /** What a worker's session cursor says; a test moves it to mean "still working". */
  const cursor: { at?: number } = { at: options.progress }
  let clock = T0
  const watchdog = new Watchdog(
    {
      board,
      spawner: {
        interrupt: (sessionId) => {
          interrupts.push(sessionId)
        },
      },
      superRunning: () => options.superRunning ?? false,
      superTurnStartedAt: () => options.superStartedAt,
      cancelSuper: (reason) => {
        cancelled.push(reason)
      },
      wakeSuper: (tickets) => {
        woke.push(tickets.map((ticket) => ticket.id))
      },
      // Undefined unless a test says otherwise: a deployment that cannot read
      // session history still has to be able to run this loop.
      progressOf: async () => cursor.at,
      now: () => clock,
    },
    policy,
  )
  return {
    board,
    watchdog,
    interrupts,
    cancelled,
    woke,
    setProgress(at: number | undefined) {
      cursor.at = at
    },
    advance(ms: number) {
      clock += ms
    },
    at: () => clock,
  }
}

describe('Watchdog progress', () => {
  /** One running ticket with a worker whose session a test can advance. */
  function running(h: ReturnType<typeof harness>) {
    h.board.create(draft(), T0)
    h.board.update(
      'tk-1',
      (t) => ({ ...t, assignment: { status: 'running', startedAt: T0, slot: true }, workerSessionId: 'worker-1' }),
      undefined,
      T0,
    )
  }

  // The question the heartbeat cannot answer: a worker in the middle of one long
  // command reports nothing and logs nothing to this board — but its own session
  // log is not silent, and that is the only progress channel a subagent has.
  it('notices a worker whose own session stopped advancing', async () => {
    const h = harness({ progress: 7 })
    running(h)
    expect(await h.watchdog.sweep()).toEqual([])
    h.advance(200_000)
    const actions = await h.watchdog.sweep()
    expect(actions).toContainEqual({ kind: 'stalled', ticketId: 'tk-1', reason: expect.any(String) })
  })

  it('stays quiet while the session keeps moving, however long the turn runs', async () => {
    const h = harness({ progress: 7 })
    running(h)
    await h.watchdog.sweep()
    h.advance(200_000)
    h.setProgress(8)
    const actions = await h.watchdog.sweep()
    expect(actions.filter((action) => action.kind === 'stalled')).toEqual([])
  })

  it('clears the warning once the worker moves again', async () => {
    const h = harness({ progress: 7 })
    running(h)
    await h.watchdog.sweep()
    h.advance(200_000)
    await h.watchdog.sweep()
    h.setProgress(9)
    const actions = await h.watchdog.sweep()
    expect(actions).toContainEqual({ kind: 'resumed', ticketId: 'tk-1' })
  })

  it('says nothing at all when nothing can read the session', async () => {
    // A deployment without session history is not a deployment with stuck workers.
    const h = harness()
    running(h)
    await h.watchdog.sweep()
    h.advance(200_000)
    const actions = await h.watchdog.sweep()
    expect(actions.filter((action) => action.kind === 'stalled')).toEqual([])
  })
})

describe('Watchdog nudges', () => {
  // The gap this closes: a worker finishes, the result lands on the board, and
  // nobody is told. On a quiet day the next person to speak can be hours away,
  // and the answer was ready the whole time.
  it('wakes the resident session when a result is waiting to be delivered', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.report('tk-1', { kind: 'ready', text: '白屏是缓存没失效', at: T0 }, T0)
    await h.watchdog.sweep()
    expect(h.woke).toEqual([['tk-1']])
  })

  it('says it once, not once per sweep', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.report('tk-1', { kind: 'ready', text: '白屏是缓存没失效', at: T0 }, T0)
    await h.watchdog.sweep()
    h.advance(5000)
    await h.watchdog.sweep()
    expect(h.woke).toHaveLength(1)
  })

  it('leaves a busy session alone, because the next sweep will find it idle', async () => {
    const h = harness({ superRunning: true })
    h.board.create(draft(), T0)
    h.board.report('tk-1', { kind: 'ready', text: '查清楚了', at: T0 }, T0)
    await h.watchdog.sweep()
    expect(h.woke).toEqual([])
  })

  it('stays quiet while a worker is still working', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.report('tk-1', { kind: 'progress', text: '还在查', at: T0 }, T0)
    await h.watchdog.sweep()
    expect(h.woke).toEqual([])
  })
})

describe('Watchdog heartbeat', () => {
  it('reports a silent worker without killing it, because silence is not a wedge', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.update(
      'tk-1',
      (t) => ({ ...t, assignment: { status: 'running', startedAt: T0, slot: true }, workerSessionId: 'w-1' }),
      undefined,
      T0,
    )
    h.advance(61_000)
    const actions = await h.watchdog.sweep()
    // A worker doing a long job cannot report — there is no progress channel
    // from a subagent to this board. Interrupting on that silence cancelled real
    // work in production, so it is now only worth a log line.
    expect(actions[0]?.kind).toBe('note')
    expect(h.interrupts).toEqual([])
    expect(h.board.get('tk-1')?.status).toBe('open')
    // No report written: touching the ticket here would be a fake heartbeat.
    expect(h.board.get('tk-1')?.reports).toHaveLength(0)
  })

  it('leaves a healthy running worker alone', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.update(
      'tk-1',
      (t) => ({ ...t, assignment: { status: 'running', startedAt: T0, slot: true }, workerSessionId: 'w-1' }),
      undefined,
      T0,
    )
    h.advance(30_000)
    expect(await h.watchdog.sweep()).toEqual([])
    expect(h.interrupts).toEqual([])
  })

  it('ignores a queued ticket, which by definition has no heartbeat to miss', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.update('tk-1', (t) => ({ ...t, assignment: { status: 'queued', slot: false } }), undefined, T0)
    h.advance(120_000)
    expect(await h.watchdog.sweep()).toEqual([])
  })
})

describe('Watchdog turn limit', () => {
  it('fails a worker turn that ran past the wall clock, and releases its assignment', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.update(
      'tk-1',
      (t) => ({ ...t, assignment: { status: 'running', startedAt: T0, slot: true }, workerSessionId: 'w-1' }),
      undefined,
      T0,
    )
    // Heartbeat stays fresh so only the turn limit trips.
    for (let i = 0; i < 11; i++) {
      h.advance(60_000)
      h.board.touch('tk-1', h.at())
      const actions = await h.watchdog.sweep()
      if (actions.length > 0) {
        expect(actions[0]?.kind).toBe('fail-ticket')
        break
      }
    }
    expect(h.board.get('tk-1')?.reports.at(-1)?.kind).toBe('failed')
    expect(h.board.get('tk-1')?.assignment?.status).toBe('ended')
  })
})

describe('Watchdog budget', () => {
  it('demotes a ticket that produced something to person/review', async () => {
    const h = harness()
    h.board.create(draft({ budget: { maxTurns: 30, wallMs: 1000 } }), T0)
    h.board.report('tk-1', { kind: 'progress', text: '看到一个线索', at: T0 }, T0)
    h.advance(2000)
    const actions = await h.watchdog.sweep()
    expect(actions[0]).toMatchObject({ kind: 'demote', to: 'review' })
    expect(h.board.get('tk-1')?.reports.at(-1)?.kind).toBe('ready')
  })

  it('keeps a finished result awaiting delivery after the budget runs out', async () => {
    const h = harness()
    h.board.create(draft({ budget: { maxTurns: 30, wallMs: 1000 } }), T0)
    h.board.report('tk-1', { kind: 'ready', text: '结果已整理好', at: T0 + 500 }, T0 + 500)
    h.advance(2000)
    expect(await h.watchdog.sweep()).not.toContainEqual(expect.objectContaining({ kind: 'demote' }))
    expect(h.board.get('tk-1')?.reports.at(-1)).toMatchObject({ kind: 'ready', text: '结果已整理好' })
  })

  it('drops a ticket that produced nothing', async () => {
    const h = harness()
    h.board.create(draft({ budget: { maxTurns: 30, wallMs: 1000 } }), T0)
    h.advance(2000)
    expect((await h.watchdog.sweep())[0]).toMatchObject({ kind: 'demote', to: 'dropped' })
    expect(h.board.get('tk-1')?.reports.at(-1)?.kind).toBe('dropped')
  })

  it('clears the owner question when the waiting Worker exhausts its budget', async () => {
    const h = harness()
    const thread = { source: 'nearbot', instance: 'default', channel: 'session', channelId: 'chat', replyToMessageId: 'request' }
    const question = { kind: 'blocked', text: 'Which version?', at: T0 } as const
    h.board.create(draft({
      budget: { maxTurns: 30, wallMs: 1000 },
      workerResultId: 'result', workerQuestionResultId: 'result',
      threads: [{ key: 'nearbot/default/session:chat', thread, awaitingFollowup: question }],
      reports: [question],
    }), T0)
    h.advance(2000)
    expect(await h.watchdog.sweep()).toContainEqual(expect.objectContaining({ kind: 'demote', to: 'dropped' }))
    expect(h.board.get('tk-1')?.workerQuestionResultId).toBeUndefined()
    expect(h.board.awaitsFollowup('tk-1')).toBe(false)
  })

  it('demotes on a passed deadline even when the time budget is generous', async () => {
    const h = harness()
    h.board.create(draft({ deadline: T0 + 500 }), T0)
    h.advance(600)
    expect((await h.watchdog.sweep())[0]).toMatchObject({ kind: 'demote', reason: 'deadline passed' })
  })

  it('does not count a previous run\'s reports against a restarted ticket', async () => {
    const h = harness()
    h.board.create(draft({ budget: { maxTurns: 3, wallMs: 3_600_000 } }), T0)
    // Three reports from an earlier worker that died with the process.
    for (let i = 0; i < 3; i++) h.board.report('tk-1', { kind: 'progress', text: 'old ' + String(i), at: T0 + i }, T0 + i)
    // Restarted afterwards: the new worker has said nothing yet.
    h.board.update(
      'tk-1',
      (t) => ({ ...t, assignment: { status: 'running', startedAt: T0 + 10_000, slot: true } }),
      undefined,
      T0 + 10_000,
    )
    h.advance(20_000)
    expect(await h.watchdog.sweep()).toEqual([])
  })

  it('demotes when the report count reaches the turn budget', async () => {
    const h = harness()
    h.board.create(draft({ budget: { maxTurns: 2, wallMs: 3_600_000 } }), T0)
    h.board.report('tk-1', { kind: 'progress', text: '一', at: T0 }, T0)
    h.board.report('tk-1', { kind: 'progress', text: '二', at: T0 }, T0)
    expect((await h.watchdog.sweep())[0]).toMatchObject({ kind: 'demote', reason: 'turn budget exhausted' })
  })
})

describe('Watchdog super session', () => {
  it('cancels a Super turn that has run too long', async () => {
    const h = harness({ superRunning: true, superStartedAt: T0 })
    h.advance(900_001)
    const actions = await h.watchdog.sweep()
    expect(actions.some((a) => a.kind === 'cancel-super')).toBe(true)
    expect(h.cancelled).toHaveLength(1)
  })

  it('leaves an idle session alone and does not cancel a short turn', async () => {
    const idle = harness({ superRunning: false, superStartedAt: T0 })
    idle.advance(1_000_000)
    expect((await idle.watchdog.sweep()).filter((a) => a.kind === 'cancel-super')).toEqual([])

    const quick = harness({ superRunning: true, superStartedAt: T0 })
    quick.advance(1000)
    expect((await quick.watchdog.sweep()).filter((a) => a.kind === 'cancel-super')).toEqual([])
  })

  it('never cancels a session whose turn start is unknown', async () => {
    const h = harness({ superRunning: true, superStartedAt: undefined })
    h.advance(10_000_000)
    expect((await h.watchdog.sweep()).filter((a) => a.kind === 'cancel-super')).toEqual([])
  })
})

describe('Watchdog stability', () => {
  it('does nothing at all when there is nothing to watch', async () => {
    expect(await harness().watchdog.sweep()).toEqual([])
  })

  it('does not touch an ended ticket', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.end('tk-1', 'person', 'done', T0)
    h.advance(10_000_000)
    expect(await h.watchdog.sweep()).toEqual([])
  })
})
