import { describe, expect, it } from 'vitest'
import type { ThreadRef } from '../src/domain/model.ts'
import { Dispatcher } from '../src/dispatch/dispatcher.ts'
import { WorkerPool } from '../src/dispatch/pool.ts'
import { TicketBoard } from '../src/dispatch/tickets.ts'
import type { WorkerJob, WorkerResult, WorkerSpawner } from '../src/dispatch/spawner.ts'
import { tellTool } from '../src/tools/tell.ts'

const NOW = 1_700_000_000_000
const thread: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function harness() {
  const board = new TicketBoard()
  const sends: { sessionId: string; content: string }[] = []
  const settle: ((r: WorkerResult) => void)[] = []
  const spawner: WorkerSpawner = {
    async spawn(job: WorkerJob) {
      return {
        sessionId: 'worker-' + job.ticketId,
        result: new Promise<WorkerResult>((resolve) => settle.push(resolve)),
        dispose: async () => {},
      }
    },
    async send(sessionId, content) {
      sends.push({ sessionId, content })
    },
    interrupt() {},
  }
  const dispatcher = new Dispatcher({ board, pool: new WorkerPool(2), spawner, now: () => NOW })
  return { board, dispatcher, sends, settle, tool: tellTool({ dispatcher }) }
}

async function dispatched(h: ReturnType<typeof harness>) {
  const result = await h.dispatcher.dispatch({
    goal: '查清楚白屏原因',
    threads: [{ key: 'onebot/default/group:747348481', thread }],
    originTriggerId: 'super110/tool',
    fromPerson: true,
  })
  return result.ticket.id
}

describe('Dispatcher.tell', () => {
  it('hands the message to the worker that is running', async () => {
    const h = harness()
    const id = await dispatched(h)
    expect(await h.dispatcher.tell(id, '别动生产库')).toEqual({ ok: true })
    expect(h.sends).toEqual([{ sessionId: 'worker-' + id, content: '别动生产库' }])
    // The instruction is on the record: whoever reads the ticket later sees who
    // steered it and when.
    expect(h.board.get(id)?.reports.at(-1)?.text).toContain('别动生产库')
  })

  it('refuses a ticket that has no live worker', async () => {
    const h = harness()
    const id = await dispatched(h)
    h.settle[0]?.({ stopReason: 'completed', output: 'done' })
    await Promise.resolve()
    await Promise.resolve()
    expect(await h.dispatcher.tell(id, '再说一句')).toEqual({ ok: false, reason: 'no-worker' })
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
  it('turns a refusal into words a model can act on', async () => {
    const h = harness()
    const id = await dispatched(h)
    h.settle[0]?.({ stopReason: 'completed', output: 'done' })
    await Promise.resolve()
    await Promise.resolve()
    const result = await h.tool.execute({ ticket_id: id, message: '再补一句' })
    expect(result['ok']).toBe(false)
    expect(String(result['message'])).toContain('super110_retry')
  })
})
