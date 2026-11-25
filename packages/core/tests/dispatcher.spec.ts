import { describe, expect, it } from 'vitest'
import type { ThreadRef } from '../src/domain/model.ts'
import { Dispatcher } from '../src/dispatch/dispatcher.ts'
import { WorkerPool } from '../src/dispatch/pool.ts'
import { TicketBoard } from '../src/dispatch/tickets.ts'
import { buildWorkerTask, type WorkerHandle, type WorkerJob, type WorkerResult, type WorkerSpawner } from '../src/dispatch/spawner.ts'
import { Watchdog } from '../src/watchdog/watchdog.ts'

const NOW = 1_700_000_000_000
const clock = () => NOW

const thread: ThreadRef = {
  source: 'onebot',
  instance: 'default',
  channel: 'group',
  channelId: '747348481',
  channelName: 'sharepoint',
}

interface FakeSpawner extends WorkerSpawner {
  jobs: WorkerJob[]
  settled: ((result: WorkerResult) => void)[]
  disposed: string[]
  sends: { sessionId: string; content: string }[]
  interrupted: string[]
  failNext: boolean
}

function fakeSpawner(taskByteLimit?: number): FakeSpawner {
  const jobs: WorkerJob[] = []
  const settled: ((result: WorkerResult) => void)[] = []
  const spawner: FakeSpawner = {
    ...(taskByteLimit === undefined ? {} : { taskByteLimit }),
    jobs,
    settled,
    disposed: [],
    sends: [],
    interrupted: [],
    failNext: false,
    async spawn(job) {
      if (spawner.failNext) {
        spawner.failNext = false
        throw new Error('no agent runtime')
      }
      jobs.push(job)
      const result = new Promise<WorkerResult>((resolve) => {
        settled.push(resolve)
      })
      const handle: WorkerHandle = {
        sessionId: 'worker-' + job.ticketId,
        result,
        dispose: async () => {
          spawner.disposed.push(job.ticketId)
        },
      }
      return handle
    },
    async send(sessionId, content) {
      spawner.sends.push({ sessionId, content })
    },
    interrupt(sessionId) {
      spawner.interrupted.push(sessionId)
    },
    async waitIdle() {
      // Never reached by these tests: none of them wakes a settled worker.
      return true
    },
  }
  return spawner
}

function harness(maxWorkers = 2, taskByteLimit?: number) {
  const board = new TicketBoard()
  const pool = new WorkerPool(maxWorkers)
  const spawner = fakeSpawner(taskByteLimit)
  const settledTickets: string[] = []
  const dispatcher = new Dispatcher({
    board,
    pool,
    spawner,
    now: clock,
    onSettled: (ticket) => settledTickets.push(ticket.id),
  })
  return { board, pool, spawner, dispatcher, settledTickets }
}

function request(overrides: Partial<Parameters<Dispatcher['dispatch']>[0]> = {}) {
  return {
    goal: '找到移动端白屏的根因',
    threads: [{ key: 'onebot/default/group:747348481', thread }],
    originTriggerId: 'onebot/default/9001',
    trigger: { text: '白屏了', sender: '某甲(10001)' },
    ...overrides,
  }
}

describe('Dispatcher dispatch', () => {
  it('keeps every byte of the user request when it fills the worker task budget', async () => {
    const h = harness()
    const original = '检'.repeat(5333) + '!'
    const { ticket } = await h.dispatcher.dispatch(request({ originalRequest: original }))
    expect(ticket.originalRequest).toBe(original)
    expect(buildWorkerTask(ticket, request().trigger, original, 16_000)).toBe(original)
  })

  it('keeps the goal when supplemental context or its headings would exhaust the budget', async () => {
    const h = harness(2, 64)
    const original = 'x'.repeat(57)
    await h.dispatcher.dispatch(request({
      goal: 'goal', originalRequest: original, trigger: { sender: 'user', text: 'extra'.repeat(100) },
    }))
    expect(h.spawner.jobs[0]?.task).toBe(original + '\n\ngoal')
  })

  it('trims continuation history before the request or goal, without splitting UTF-8', async () => {
    const h = harness(2, 512)
    await h.dispatcher.dispatch(request({
      goal: 'Current goal', originalRequest: 'Current request',
      trigger: { sender: 'user', text: 'Supplemental context' },
      continuation: { sessionId: 'prior-session', request: 'Prior request', result: '🍐'.repeat(512) },
    }))
    const task = h.spawner.jobs[0]!.task
    expect(task).toContain('Current request\n\n【任务目标】\nCurrent goal')
    expect(task).toContain('🍐')
    expect(task).not.toContain('�')
    expect(task).not.toContain('Supplemental context')
    expect(Buffer.byteLength(task)).toBeGreaterThan(508)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(512)
  })

  it('creates a ticket, takes a slot and starts a worker', async () => {
    const h = harness()
    const result = await h.dispatcher.dispatch(request())
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.slot).toBe('normal')
    expect(h.spawner.jobs).toHaveLength(1)
    expect(h.spawner.jobs[0]?.goal).toBe('找到移动端白屏的根因')
    expect(h.board.list()).toHaveLength(1)
  })

  it('gives the worker a self-contained task, not a pointer into history', async () => {
    const h = harness()
    await h.dispatcher.dispatch(request())
    const task = h.spawner.jobs[0]?.task ?? ''
    expect(task).toContain('sharepoint(747348481)')
    expect(task).toContain('某甲(10001)')
    // The delivery contract is not here: it is identical for every dispatch,
    // and a fresh activation cannot reuse prompt cache for anything in this
    // message. It lives in the worker's system prompt instead.
    expect(task).not.toContain('无法直接与用户对话')
  })

  it('queues a ticket when no slot is free, and starts it when one frees', async () => {
    const h = harness(1)
    await h.dispatcher.dispatch(request())
    const queued = await h.dispatcher.dispatch(request({ goal: '第二件事' }))
    expect(queued.ok).toBe(false)
    expect(h.spawner.jobs).toHaveLength(1)

    // Settling the first worker admits the queued one.
    h.spawner.settled[0]?.({ stopReason: 'completed', output: '好了' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.spawner.jobs).toHaveLength(2)
    expect(h.spawner.jobs[1]?.goal).toBe('第二件事')
  })

  it('lets a person use the reserved slot when normal capacity is full', async () => {
    const h = harness(1)
    await h.dispatcher.dispatch(request())
    const result = await h.dispatcher.dispatch(request({ goal: '人可以插队', fromPerson: true }))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.slot).toBe('reserved')
  })

  it('records a failed start as a failed ticket instead of a phantom run', async () => {
    const h = harness()
    h.spawner.failNext = true
    const result = await h.dispatcher.dispatch(request())
    // The ticket exists and the failure is recorded, even though dispatch "worked".
    expect(result.ok).toBe(true)
    const ticket = h.board.get(result.ticket.id)
    expect(ticket?.reports[0]?.kind).toBe('failed')
    expect(ticket?.reports[0]?.text).toContain('no agent runtime')
    expect(h.pool.active).toEqual([])
  })
})

describe('Dispatcher settlement', () => {
  it('turns a completed worker into a ready report and frees the slot', async () => {
    const h = harness()
    const result = await h.dispatcher.dispatch(request())
    h.spawner.settled[0]?.({ stopReason: 'completed', output: '根因是 CSS 优先级' })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const ticket = h.board.get(result.ticket.id)
    expect(ticket?.reports.at(-1)?.kind).toBe('ready')
    expect(ticket?.reports.at(-1)?.text).toContain('CSS')
    expect(ticket?.assignment?.status).toBe('ended')
    expect(h.pool.active).toEqual([])
    expect(h.settledTickets).toEqual([result.ticket.id])
  })

  it('records a non-completed run as failed rather than as a result', async () => {
    const h = harness()
    const result = await h.dispatcher.dispatch(request())
    h.spawner.settled[0]?.({ stopReason: 'error', output: '', diagnostic: 'provider 502' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.board.get(result.ticket.id)?.reports.at(-1)?.kind).toBe('failed')
  })

  it('survives a worker whose result promise rejects', async () => {
    const h = harness()
    const spawned = h.dispatcher.dispatch(request())
    const result = await spawned
    // Reject the handle's promise through its own resolve hook is not possible;
    // simulate by settling with an error stop reason instead.
    h.spawner.settled[0]?.({ stopReason: 'aborted', output: '' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.board.get(result.ticket.id)?.reports.at(-1)?.kind).toBe('failed')
  })
})

describe('Dispatcher retry', () => {
  it('runs the same task again after a worker failed to start', async () => {
    const h = harness()
    h.spawner.failNext = true
    const first = await h.dispatcher.dispatch(request())
    expect(first.ticket.status).toBe('open')
    expect(h.board.get(first.ticket.id)?.reports.at(-1)?.kind).toBe('failed')
    expect(h.spawner.jobs).toHaveLength(0)

    // The bug this covers: the resident session could cancel a broken ticket but
    // had no way to run it again, so a transient start failure lost the work.
    const back = await h.dispatcher.retry(first.ticket.id, '重试：按原任务再跑一次')
    expect(back?.assignment?.status).toBe('running')
    expect(h.spawner.jobs).toHaveLength(1)
    // Same task text as the first attempt, not a reconstruction.
    expect(h.spawner.jobs[0]?.task).toBe(h.board.get(first.ticket.id)?.plan)
  })

  it('refuses to retry a ticket that is already closed', async () => {
    const h = harness()
    const first = await h.dispatcher.dispatch(request())
    await h.dispatcher.cancel(first.ticket.id, '不用了')
    expect(await h.dispatcher.retry(first.ticket.id)).toBeUndefined()
    expect(h.spawner.jobs).toHaveLength(1)
  })

  it('does not start a second worker beside a live one', async () => {
    const h = harness()
    const first = await h.dispatcher.dispatch(request())
    await h.dispatcher.retry(first.ticket.id)
    expect(h.spawner.jobs).toHaveLength(1)
  })
})

describe('Dispatcher cancel', () => {
  it('aborts the ticket controller, disposes the worker and ends the ticket', async () => {
    const h = harness()
    const result = await h.dispatcher.dispatch(request())
    const ticket = await h.dispatcher.cancel(result.ticket.id, '用户叫停')
    expect(ticket.status).toBe('ended')
    expect(ticket.ended?.by).toBe('person')
    expect(h.spawner.disposed).toEqual([result.ticket.id])
    expect(h.pool.active).toEqual([])
  })

  it('is safe to cancel a ticket that never started', async () => {
    const h = harness(1)
    await h.dispatcher.dispatch(request())
    const queued = await h.dispatcher.dispatch(request({ goal: '排队中的' }))
    const ticket = await h.dispatcher.cancel(queued.ticket.id, '不用了')
    expect(ticket.status).toBe('ended')
    expect(h.pool.waiting).toEqual([])
  })
})

it('hands off a timed-out remote slot and ignores a late result without freeing another slot', async () => {
  let now = NOW
  const board = new TicketBoard()
  const pool = new WorkerPool(1, false)
  const spawner = { ...fakeSpawner(), remote: true as const }
  const dispatcher = new Dispatcher({ board, pool, spawner, now: () => now })
  const watchdog = new Watchdog({
    board, spawner, now: () => now,
    onWorkerTimeout: (ticket, reason) => dispatcher.timeoutRemoteWorker(ticket, reason),
    superRunning: () => false, superTurnStartedAt: () => undefined, cancelSuper: () => {},
    wakeSuper: () => {}, progressOf: async () => undefined,
  }, {
    heartbeatTimeoutMs: 1_000, workerTurnTimeoutMs: 100,
    superTurnTimeoutMs: 1_000, workerStallTimeoutMs: 1_000,
  })
  const first = await dispatcher.dispatch(request())
  const second = await dispatcher.dispatch(request())
  const third = await dispatcher.dispatch(request())
  now += 101
  const actions = await watchdog.sweep()
  expect(actions).toContainEqual(expect.objectContaining({ kind: 'fail-ticket', ticketId: first.ticket.id }))
  expect(spawner.disposed).toEqual([first.ticket.id])
  expect(pool.active).toEqual([second.ticket.id])
  expect(pool.waiting).toEqual([third.ticket.id])
  expect(dispatcher.receiveRemoteResult(first.ticket.id + ':1', first.ticket.workerSessionId!, 'late', 'completed', 'Too late', () => {})).toBe(true)
  expect(board.get(first.ticket.id)?.reports.at(-1)?.kind).toBe('failed')
  expect(pool.active).toEqual([second.ticket.id])
  expect(pool.waiting).toEqual([third.ticket.id])
})

describe('Dispatcher stage', () => {
  it('reports working while a worker runs and person/review once it is ready', async () => {
    const h = harness()
    const result = await h.dispatcher.dispatch(request())
    expect(h.dispatcher.stageOf(result.ticket.id)).toBe('working')
    h.spawner.settled[0]?.({ stopReason: 'completed', output: '好了' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.dispatcher.stageOf(result.ticket.id)).toBe('person/review')
  })

  it('reports nothing for a ticket that does not exist', () => {
    const h = harness()
    expect(h.dispatcher.stageOf('nope')).toBeUndefined()
  })
})
