import { describe, expect, it, vi } from 'vitest'
import { threadKey, ticketSchema, type ThreadRef } from '../src/domain/model.ts'
import { Dispatcher } from '../src/dispatch/dispatcher.ts'
import { WorkerPool } from '../src/dispatch/pool.ts'
import { TicketBoard } from '../src/dispatch/tickets.ts'
import type { WorkerJob, WorkerResult, WorkerSpawner } from '../src/dispatch/spawner.ts'
import { tellTool } from '../src/tools/tell.ts'
import { waitTool } from '../src/tools/wait.ts'
import { Watchdog } from '../src/watchdog/watchdog.ts'

const NOW = 1_700_000_000_000
const thread: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function harness(maxWorkers = 2) {
  const board = new TicketBoard()
  const sends: { sessionId: string; content: string }[] = []
  const jobs: WorkerJob[] = []
  const settle: ((r: WorkerResult) => void)[] = []
  /** Releasers for the woken-turn waits, so a test decides when that turn ended. */
  const waits: (() => void)[] = []
  const interrupted: string[] = []
  let refuseWith: unknown
  let failSpawn = false
  const spawner: WorkerSpawner = {
    async spawn(job: WorkerJob) {
      jobs.push(job)
      if (failSpawn) {
        failSpawn = false
        throw new Error('worker failed to start')
      }
      return {
        sessionId: 'worker-' + job.ticketId,
        result: new Promise<WorkerResult>((resolve) => settle.push(resolve)),
        dispose: async () => {},
      }
    },
    async send(sessionId, content) {
      if (refuseWith !== undefined) {
        const error = refuseWith
        refuseWith = undefined
        throw error
      }
      sends.push({ sessionId, content })
    },
    interrupt(sessionId) {
      interrupted.push(sessionId)
    },
    async waitIdle() {
      return new Promise<boolean>((resolve) => {
        waits.push(() => resolve(true))
      })
    },
  }
  const dispatcher = new Dispatcher({ board, pool: new WorkerPool(maxWorkers), spawner, now: () => NOW })
  return {
    board,
    dispatcher,
    sends,
    jobs,
    settle,
    waits,
    interrupted,
    tool: tellTool({ dispatcher }),
    /** Make the next delivery throw, so the refusal path is exercised. */
    refuse(error: unknown) {
      refuseWith = error
    },
    failNextSpawn() { failSpawn = true },
  }
}

async function dispatched(h: ReturnType<typeof harness>, goal = '查清楚白屏原因') {
  const result = await h.dispatcher.dispatch({
    goal,
    threads: [{ key: 'onebot/default/group:747348481', thread }],
    originTriggerId: 'super110/tool',
    fromPerson: true,
  })
  return result.ticket.id
}

/** End the ticket's first turn, the way a worker handing in a result ends it. */
async function finishedFirstTurn(h: ReturnType<typeof harness>) {
  h.settle.at(-1)?.({ stopReason: 'completed', output: '第一段完成' })
  await Promise.resolve()
  await Promise.resolve()
}

async function clarification(h: ReturnType<typeof harness>, command: string) {
  const initial = { ...thread, source: 'nearbot', replyToMessageId: command }
  const { ticket } = await h.dispatcher.dispatch({
    goal: '等澄清',
    threads: [{ key: threadKey(initial), thread: initial }],
    originTriggerId: command,
  })
  const question = { kind: 'blocked', text: '要哪种格式？', at: NOW } as const
  h.board.report(ticket.id, question, NOW)
  await finishedFirstTurn(h)
  h.board.expectFollowup(initial, { id: ticket.id, question })
  return ticket.id
}

describe('Dispatcher.tell', () => {
  it('hands the message to the worker that is running', async () => {
    const h = harness()
    const id = await dispatched(h)
    expect(await h.dispatcher.tell(id, '别动生产库')).toEqual({ ok: true, woken: false })
    expect(h.sends).toEqual([{ sessionId: 'worker-' + id, content: '别动生产库' }])
    // The instruction is on the record: whoever reads the ticket later sees who
    // steered it and when.
    expect(h.board.get(id)?.reports.at(-1)?.text).toContain('别动生产库')
  })

  // The case that used to be refused: the worker handed in its result, the
  // ticket moved to review, and the only way to continue was a brand-new ticket
  // that knew nothing the worker had read.
  it('wakes a worker whose turn already ended, on the same session', async () => {
    const h = harness()
    const id = await dispatched(h)
    await finishedFirstTurn(h)
    const outcome = await h.dispatcher.tell(id, '接着做第二段')
    expect(outcome).toEqual({ ok: true, woken: true })
    expect(h.sends.at(-1)?.sessionId).toBe('worker-' + id)
    expect(h.sends.at(-1)?.content).toContain('接着做第二段')
    // The worker is told how to hand the result back, because this turn's end is
    // not a ticket result the way an activation's is.
    expect(h.sends.at(-1)?.content).toContain('super110_report')
    expect(h.board.get(id)?.assignment?.status).toBe('running')
    expect(h.board.get(id)?.reports.at(-1)?.text).toContain('上级叫它继续')
  })

  it('settles the ticket when the woken turn ends, even if the worker said nothing', async () => {
    const h = harness()
    const id = await dispatched(h)
    await finishedFirstTurn(h)
    await h.dispatcher.tell(id, '接着做第二段')
    h.waits.at(-1)?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const ticket = h.board.get(id)
    expect(ticket?.assignment?.status).toBe('ended')
    expect(ticket?.reports.at(-1)?.kind).toBe('ready')
    expect(ticket?.reports.at(-1)?.text).toContain('这一轮结束')
  })

  it('stops a woken turn, which has no activation handle left to dispose', async () => {
    const h = harness()
    const id = await dispatched(h)
    await finishedFirstTurn(h)
    await h.dispatcher.tell(id, '接着干')
    await h.dispatcher.cancel(id, 'stop')
    expect(h.interrupted).toEqual(['worker-' + id])
  })

  it('refuses when every slot is taken', async () => {
    const h = harness(1)
    const first = await dispatched(h, '第一件')
    await finishedFirstTurn(h)
    // A second ticket takes the only slot and stays running.
    await dispatched(h, '第二件')
    expect(await h.dispatcher.tell(first, '接着干')).toEqual({ ok: false, reason: 'no-slot' })
    await finishedFirstTurn(h)
    expect(h.settle).toHaveLength(2)
    expect(await h.dispatcher.tell(first, '接着干')).toEqual({ ok: true, woken: true })
    expect(h.sends).toEqual([{ sessionId: 'worker-' + first, content: expect.stringContaining('接着干') }])
  })

  it('delivers a queued clarification to the original worker when a slot opens', async () => {
    const h = harness(1)
    const initial = { ...thread, source: 'nearbot', replyToMessageId: 'question-request' }
    const answer = { ...initial, replyToMessageId: 'user-answer' }
    const { ticket: first } = await h.dispatcher.dispatch({
      goal: '等澄清',
      threads: [{ key: threadKey(initial), thread: initial }],
      originTriggerId: 'request',
    })
    const question = { kind: 'blocked', text: '要哪种格式？', at: NOW } as const
    h.board.report(first.id, question, NOW)
    await finishedFirstTurn(h)
    expect(h.board.get(first.id)?.reports.at(-1)?.kind).toBe('blocked')
    h.board.expectFollowup(initial, { id: first.id, question })
    await dispatched(h, '占用唯一的槽位')
    expect(await h.dispatcher.tell(first.id, '用纯文本', answer)).toEqual({ ok: true, woken: false, queued: true })
    expect(h.sends).toEqual([])
    expect(h.board.get(first.id)?.threads[0]?.thread).toEqual(initial)
    await finishedFirstTurn(h)
    expect(h.settle).toHaveLength(2)
    expect(h.sends).toEqual([{ sessionId: 'worker-' + first.id, content: expect.stringContaining('用纯文本') }])
    expect(h.board.get(first.id)?.threads[0]?.thread).toEqual(answer)
    h.waits[0]?.()
    await vi.waitFor(() => expect(h.board.delivered(answer)?.id).toBe(first.id))
  })

  it('does not let a second ticket claim a clarification command queued for another ticket', async () => {
    const h = harness(1)
    const first = await clarification(h, 'request-one')
    const second = await clarification(h, 'request-two')
    await dispatched(h, '占用槽位')
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(first, '用纯文本', answer)).toMatchObject({ ok: true, queued: true })
    expect(await h.dispatcher.tell(second, '用纯文本', answer)).toMatchObject({ ok: false })
    await finishedFirstTurn(h)
    expect(await h.dispatcher.tell(second, '用纯文本', answer)).toMatchObject({ ok: false })
    expect(h.sends).toHaveLength(1)
  })

  it('can route one chat message to two explicitly escalated questions', async () => {
    const h = harness()
    const first = await clarification(h, 'request-one')
    const second = await clarification(h, 'request-two')
    for (const id of [first, second]) {
      h.board.update(id, (ticket) => ({ ...ticket, workerQuestionResultId: id, workerResultId: id }))
    }
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(first, 'Plain text', answer)).toMatchObject({ ok: true, woken: true })
    expect(await h.dispatcher.tell(second, 'Markdown', answer)).toMatchObject({ ok: true, woken: true })
    expect(h.sends.map(({ sessionId }) => sessionId)).toEqual(['worker-' + first, 'worker-' + second])
  })

  it('does not return the stale question from wait after queueing its answer', async () => {
    const h = harness(1)
    const id = await clarification(h, 'request')
    await dispatched(h, '占用槽位')
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(id, '用纯文本', answer)).toMatchObject({ ok: true, queued: true })
    const wait = waitTool({ board: h.board, stageOf: id => h.dispatcher.stageOf(id) })
    expect(await wait.execute({ ticket_id: id }, { signal: AbortSignal.abort() } as never))
      .toMatchObject({ outcome: 'cancelled' })
  })

  it('retries the stored clarification on the same worker after a queued delivery fails', async () => {
    const h = harness(1)
    const id = await clarification(h, 'request')
    await dispatched(h, '占用槽位')
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(id, '用纯文本', answer)).toMatchObject({ ok: true, queued: true })
    h.refuse(new Error('worker temporarily unavailable'))
    await finishedFirstTurn(h)
    await vi.waitFor(() => expect(h.board.get(id)?.reports.at(-1)?.kind).toBe('failed'))
    expect(h.board.awaitsFollowup(id, answer)).toBe(true)
    const stored = h.board.snapshot().map(ticket => ticketSchema.parse(JSON.parse(JSON.stringify(ticket))))
    h.board.hydrate(stored)
    expect(h.board.get(id)?.clarificationDelivery?.thread).toEqual(answer)
    expect(h.board.get(id)?.plan).toContain('Clarification — Q: 要哪种格式？\nA: 用纯文本')
    await h.dispatcher.retry(id)
    expect(h.settle).toHaveLength(2)
    expect(h.sends).toEqual([{ sessionId: 'worker-' + id, content: expect.stringContaining('Clarification — Q: 要哪种格式？\nA: 用纯文本') }])
    expect(h.board.get(id)?.threads[0]?.thread).toEqual(answer)
    expect(h.board.get(id)?.clarificationDelivery).toBeUndefined()
  })

  it('restarts with the original task and pending answer after the old worker is not resumable', async () => {
    const h = harness(1)
    const id = await clarification(h, 'request')
    await dispatched(h, '占用槽位')
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(id, '用纯文本', answer)).toMatchObject({ ok: true, queued: true })
    h.refuse(Object.assign(new Error('no continuation state'), { code: 'NOT_RESUMABLE' }))
    h.failNextSpawn()
    await finishedFirstTurn(h)
    await vi.waitFor(() => expect(h.board.get(id)?.reports.at(-1)?.kind).toBe('failed'))
    expect(h.board.get(id)?.workerSessionId).toBeUndefined()
    expect(h.jobs).toHaveLength(3)
    expect(h.jobs[2]?.task).toContain(h.jobs[0]!.task)
    expect(h.jobs[2]?.task).toContain('Clarification — Q: 要哪种格式？\nA: 用纯文本')
    expect(h.board.get(id)?.clarificationDelivery?.thread).toEqual(answer)
    await h.dispatcher.retry(id)
    expect(h.jobs[3]?.task).toBe(h.jobs[2]?.task)
    expect(h.sends).toEqual([])
    expect(h.board.get(id)?.threads[0]?.thread).toEqual(answer)
    expect(h.board.get(id)?.clarificationDelivery).toBeUndefined()
    expect(h.board.get(id)?.reports.at(-1)?.kind).toBe('progress')
  })

  it('keeps an accepted clarification in the task for later retries', async () => {
    const h = harness(1)
    const id = await clarification(h, 'request')
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(id, '用纯文本', answer)).toMatchObject({ ok: true, woken: true })
    h.waits[0]?.()
    await vi.waitFor(() => expect(h.board.delivered(answer)?.id).toBe(id))
    h.board.hydrate(h.board.snapshot().map(ticket => ticketSchema.parse(JSON.parse(JSON.stringify(ticket)))))
    await h.dispatcher.retry(id)
    expect(h.jobs[1]?.task).toContain('用纯文本')
  })

  it('replaces an unresumable worker when a queued retry gets its slot', async () => {
    const h = harness(1)
    const id = await clarification(h, 'request')
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    h.refuse(new Error('worker temporarily unavailable'))
    expect(await h.dispatcher.tell(id, '用纯文本', answer)).toMatchObject({ ok: false })
    await dispatched(h, '占用槽位')
    await h.dispatcher.retry(id)
    expect(h.board.get(id)?.assignment?.status).toBe('queued')
    h.refuse(Object.assign(new Error('no continuation state'), { code: 'NOT_RESUMABLE' }))
    await finishedFirstTurn(h)
    await vi.waitFor(() => expect(h.jobs).toHaveLength(3), { timeout: 200 })
    expect(h.jobs[2]?.task).toContain('用纯文本')
  })

  it('does not turn a budget-expired queued answer into a result for wait', async () => {
    const h = harness(1)
    const id = await clarification(h, 'request')
    await dispatched(h, '占用槽位')
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(id, '用纯文本', answer)).toMatchObject({ ok: true, queued: true })
    const watchdog = new Watchdog({
      board: h.board,
      spawner: { interrupt: () => {} },
      superRunning: () => false,
      superTurnStartedAt: () => undefined,
      cancelSuper: () => {},
      wakeSuper: () => {},
      progressOf: async () => undefined,
      now: () => NOW + 700_000,
    }, {
      heartbeatTimeoutMs: 800_000,
      workerTurnTimeoutMs: 800_000,
      superTurnTimeoutMs: 800_000,
      workerStallTimeoutMs: 800_000,
    })
    await watchdog.sweep()
    expect(h.sends).toEqual([])
    expect(h.board.get(id)?.reports.at(-1)?.kind).toBe('blocked')
    const wait = waitTool({ board: h.board, stageOf: id => h.dispatcher.stageOf(id) })
    expect(await wait.execute({ ticket_id: id }, { signal: AbortSignal.abort() } as never))
      .toMatchObject({ outcome: 'cancelled' })
  })

  it('does not forward a chat answer for an expired escalated question before the watchdog sweeps', async () => {
    const h = harness()
    const id = await clarification(h, 'request')
    h.board.update(id, (ticket) => ({
      ...ticket, createdAt: NOW - ticket.budget.wallMs - 1,
      workerQuestionResultId: 'question', workerResultId: 'question',
    }))
    const answer = { ...thread, source: 'nearbot', replyToMessageId: 'user-answer' }
    expect(await h.dispatcher.tell(id, 'Too late.', answer)).toEqual({ ok: false, reason: 'not-awaiting-answer' })
    expect(h.sends).toEqual([])
  })

  it('says unresumable when the worker session cannot be woken at all', async () => {
    const h = harness()
    const id = await dispatched(h)
    await finishedFirstTurn(h)
    h.refuse(Object.assign(new Error('has no supported continuation state'), { code: 'NOT_RESUMABLE' }))
    expect(await h.dispatcher.tell(id, '接着干')).toEqual({ ok: false, reason: 'unresumable' })
    // The slot it borrowed is handed back, so a refusal cannot leak capacity.
    expect(h.board.get(id)?.assignment?.status).toBe('ended')
  })

  it('keeps no-worker for a delivery that simply vanished', async () => {
    const h = harness()
    const id = await dispatched(h)
    await finishedFirstTurn(h)
    h.refuse(new Error('direct parent is not live'))
    expect(await h.dispatcher.tell(id, '接着干')).toEqual({ ok: false, reason: 'no-worker' })
  })

  it('refuses a ticket that ended', async () => {
    const h = harness()
    const id = await dispatched(h)
    await h.dispatcher.cancel(id, 'stop')
    expect(await h.dispatcher.tell(id, 'hi')).toEqual({ ok: false, reason: 'closed' })
  })

  it('refuses an unknown ticket', async () => {
    const h = harness()
    expect(await h.dispatcher.tell('tk-9', 'hi')).toEqual({ ok: false, reason: 'not-found' })
  })
})

describe('super110_tell', () => {
  it('says it woke the worker, so the model does not spend a second ticket', async () => {
    const h = harness()
    const id = await dispatched(h)
    await finishedFirstTurn(h)
    const result = await h.tool.execute({ ticket_id: id, message: '接着做第二段' })
    expect(result['ok']).toBe(true)
    expect(result['woken']).toBe(true)
    expect(String(result['note'])).toContain('叫回来')
  })

  it('turns an unresumable refusal into the two moves that are left', async () => {
    const h = harness()
    const id = await dispatched(h)
    await finishedFirstTurn(h)
    h.refuse(Object.assign(new Error('not continuable'), { code: 'NOT_RESUMABLE' }))
    const result = await h.tool.execute({ ticket_id: id, message: '接着干' })
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('unresumable')
    expect(String(result['message'])).toContain('super110_retry')
  })
})
