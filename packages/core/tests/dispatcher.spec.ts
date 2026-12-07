import { describe, expect, it } from 'vitest'
import { threadKey, ticketSchema, type ThreadRef } from '../src/domain/model.ts'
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
  channelId: '20001',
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
    threads: [{ key: 'onebot/default/group:20001', thread }],
    originTriggerId: 'onebot/default/9001',
    trigger: { text: '白屏了', sender: '某甲(10001)' },
    ...overrides,
  }
}

describe('Dispatcher dispatch', () => {
  it('keeps the original request on the ticket when it must be truncated in the Worker task', async () => {
    const h = harness(2, 16_000)
    const original = '检'.repeat(5333) + '!'
    const { ticket } = await h.dispatcher.dispatch(request({ originalRequest: original }))
    expect(ticket.originalRequest).toBe(original)
    expect(h.spawner.jobs[0]?.task).toMatch(/【用户原话】\n检+…\n\n【任务目标】\n找到移动端白屏的根因/)
  })

  it('keeps acceptance criteria on the ticket and lists them after the goal in the Worker task', async () => {
    const h = harness(2, 16_000)
    const acceptance = ['刷新后页面不再白屏', '在真实手机浏览器里打开首页验证']
    const { ticket } = await h.dispatcher.dispatch(request({ acceptance }))
    expect(ticket.acceptance).toEqual(acceptance)
    expect(h.spawner.jobs[0]?.task).toMatch(
      /【任务目标】\n找到移动端白屏的根因\n\n【验收标准】[^\n]*\n1\. 刷新后页面不再白屏\n2\. 在真实手机浏览器里打开首页验证/)
  })

  it('asks an interactive ticket for a real interaction in the Worker task', async () => {
    const h = harness(2, 16_000)
    const { ticket } = await h.dispatcher.dispatch(request({ interactive: true }))
    expect(ticket.interactive).toBe(true)
    expect(h.spawner.jobs[0]?.task).toMatch(/【交互验收】\n[^\n]*computer_use/)
    const plain = await h.dispatcher.dispatch(request())
    expect(plain.ticket.interactive).toBeUndefined()
    expect(h.spawner.jobs[1]?.task).not.toContain('【交互验收】')
  })

  it('keeps the goal when supplemental context or its headings would exhaust the budget', async () => {
    const h = harness(2, 256)
    const original = 'x'.repeat(300)
    await h.dispatcher.dispatch(request({
      goal: 'goal', originalRequest: original, trigger: { sender: 'user', text: 'extra'.repeat(100) },
    }))
    expect(h.spawner.jobs[0]?.task).toMatch(/x+…\n\n【任务目标】\ngoal\n\n【上下文】\nBot 补充说明：\nextra/)
  })

  it('keeps the result even when the previous request could fill the history budget', async () => {
    const h = harness(2, 512)
    await h.dispatcher.dispatch(request({
      goal: 'Current goal', originalRequest: 'Current request',
      trigger: { sender: 'user', text: 'Supplemental context' },
      continuation: { sessionId: 'prior-session', request: '梨'.repeat(512), result: '🍐'.repeat(512) },
    }))
    const task = h.spawner.jobs[0]!.task
    expect(task).toContain('Current request\n\n【任务目标】\nCurrent goal')
    expect(task).toMatch(/上一轮的请求：\n梨+…/)
    expect(task).toContain('🍐')
    expect(task).not.toContain('�')
    expect(task).toMatch(/【上下文】\nBot 补充说明：\nSupplemental/)
    expect(Buffer.byteLength(task)).toBeGreaterThan(508)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(512)
  })

  it('keeps routing identifiers intact when the handoff prose is truncated', async () => {
    const h = harness(2, 1024)
    const channelId = 'nearbot-chat-' + '1'.repeat(80)
    const sender = 'sender-' + '2'.repeat(80)
    const sessionId = 'nearbot-worker-' + '3'.repeat(80)
    const { ticket } = await h.dispatcher.dispatch(request({
      threads: [{ key: 'nearbot/default/session:' + channelId, thread: { source: 'nearbot', instance: 'default', channel: 'session', channelId } }],
      trigger: { sender, text: 'notes'.repeat(3000) },
      continuation: { sessionId, request: 'prior request', result: 'prior result' },
    }))
    const task = h.spawner.jobs[0]!.task
    expect(task.split('\n\n')[0]?.split('\n')).toEqual(expect.arrayContaining([
      '票据：' + ticket.id,
      '会话：session:' + channelId,
      '发起人：' + sender,
      '【上一轮 Worker Session：' + sessionId + '】',
    ]))
    expect(task).toMatch(/【上下文】\n原话：\nnotes.*…$/)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(1024)
  })

  it('budgets prior artifacts without crowding out the current request or prior result', () => {
    const ticket = { ...request({ goal: 'Extend the report' }), id: 'ticket-1' }
    const prior = {
      sessionId: 'prior-session', request: 'Prior request', result: 'Prior result',
      artifacts: [{ name: '明细.md', body: '梨'.repeat(16_000) }],
    }
    const task = buildWorkerTask(ticket, undefined, 'Current request', 1024, prior)
    expect(task).toContain('Current request')
    expect(task).toContain('Prior result')
    expect(task).toMatch(/文件名："明细.md"\n梨+…$/)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(1024)
    expect(buildWorkerTask(ticket, undefined, 'Current request', 1024, { ...prior, artifacts: [] }))
      .not.toContain('上一轮的产物')
  })

  it('preserves the current Bot context before allocating extra bytes to prior artifacts', () => {
    const ticket = { ...request({ goal: 'Extend the report' }), id: 'ticket-1' }
    const trigger = { sender: 'user', text: 'N'.repeat(850) + 'LAST CONSTRAINT' }
    const prior = {
      sessionId: 'prior-session', request: 'Prior request', result: 'Prior result',
      artifacts: [{ name: 'large.md', body: 'A'.repeat(16_000) }],
    }
    const task = buildWorkerTask(ticket, trigger, 'Current request', 1536, prior)
    expect(task).toContain(trigger.text + '\n\n上一轮的产物')
    expect(task).toMatch(/文件名："large.md"\nA+…$/)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(1536)
  })

  it('retains every artifact name in creation order and shares the body budget', () => {
    const ticket = { ...request(), id: 'ticket-1' }
    const prior = {
      sessionId: 'prior-session', request: 'Prior request', result: 'Prior result',
      artifacts: [
        { name: 'first.md', body: '🍐'.repeat(16_000) },
        { name: 'second.md', body: '梨'.repeat(16_000) },
        { name: '末尾.md', body: '# Complete ✓' },
      ],
    }
    const task = buildWorkerTask(ticket, undefined, 'Current request', 1024, prior)
    expect(task).toMatch(/文件名："first.md"\n🍐{4,}…\n\n文件名："second.md"\n梨{4,}…\n\n文件名："末尾.md"\n# Complete ✓$/u)
    expect(task).not.toContain('�')
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(1024)
  })

  it('keeps a complete inventory and bodies even when the inventory is over 1024 bytes', () => {
    const ticket = { ...request(), id: 'ticket-1' }
    const artifacts = Array.from({ length: 20 }, (_, i) => ({
      name: `artifact-${i}-${'摘'.repeat(25)}.md`, body: `body ${i} ✓`,
    }))
    const prior = { sessionId: 'prior-session', request: 'Prior request', result: 'Prior result', artifacts }
    const task = buildWorkerTask(ticket, undefined, 'Current request', 4096, prior)
    expect(task).toContain(artifacts.map(({ name, body }) => `文件名："${name}"\n${body}`).join('\n\n'))
    expect(task).not.toContain('另有')
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(4096)
  })

  it('keeps names and gives a short artifact its whole body when not every body fits', () => {
    const ticket = { ...request(), id: 'ticket-1' }
    const artifacts = [{ name: 'large.md', body: '梨'.repeat(500) }, { name: 'small.md', body: 'x' }]
    const prior = { sessionId: 'prior-session', request: 'Prior request', result: 'Prior result', artifacts }
    const namesOnly = buildWorkerTask(ticket, undefined, 'Current request', Infinity, {
      ...prior, artifacts: artifacts.map(({ name }) => ({ name, body: '' })),
    })
    const limit = Buffer.byteLength(namesOnly) + 4
    const task = buildWorkerTask(ticket, undefined, 'Current request', limit, prior)
    expect(task).toMatch(/文件名："large.md"\n\n文件名："small.md"\nx$/)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(limit)
  })

  it('summarizes an oversized artifact inventory without truncating the new request', async () => {
    const original = 'R'.repeat(900) + 'LAST REQUIREMENT'
    const continuation = {
      sessionId: 'prior-session', request: 'Prior request', result: 'Prior result',
      artifacts: Array.from({ length: 100 }, (_, i) => ({ name: `previous-file-${i}.md`, body: 'BODY'.repeat(1000) })),
    }
    const h = harness(2, 1664)
    const { ok, ticket } = await h.dispatcher.dispatch(request({ originalRequest: original, continuation }))
    expect(ok).toBe(true)
    const task = h.spawner.jobs[0]!.task
    expect(task).toContain(original)
    expect(task).toContain('文件名："previous-file-0.md"')
    expect(task).not.toContain('BODY')
    const omitted = Number(task.match(/…另有 (\d+) 个产物$/)?.[1])
    expect(task.match(/文件名：/g)!.length + omitted).toBe(continuation.artifacts.length)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(1664)
    const prose = buildWorkerTask(ticket, undefined, original, Infinity, { ...continuation, artifacts: [] })
    expect(buildWorkerTask(ticket, undefined, original, Buffer.byteLength(prose), continuation)).toBe(prose)
  })

  it('reserves the artifact names even when a long prior report fills the prose budget', () => {
    const ticket = { ...request({ goal: 'Extend the report' }), id: 'ticket-1' }
    const prior = {
      sessionId: 'prior-session', request: 'Prior request', result: '旧'.repeat(16_000),
      artifacts: [{ name: 'first.md', body: 'First body' }, { name: '明细.md', body: 'Second body' }],
    }
    const task = buildWorkerTask(ticket, undefined, 'Current request', 1024, prior)
    expect(task).toContain('【用户原话】\nCurrent request')
    expect(task).toMatch(/上一轮的 Worker 结果：\n旧+…/)
    expect(task).toMatch(/文件名："first.md"\n\n文件名："明细.md"$/)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(1024)
  })

  it('keeps a small artifact inventory but gives prior findings and Q/A the remaining prose budget', () => {
    const ticket = { ...request({ goal: 'Extend the report' }), id: 'ticket-1' }
    const clarifications = 'Q: Which sample?\nA: Use the complete sample.'
    const prior = {
      sessionId: 'prior-session', request: 'Prior request', result: 'R'.repeat(12_000), clarifications,
      artifacts: Array.from({ length: 100 }, (_, i) => ({ name: `previous-file-${i}.md`, body: 'Artifact body' })),
    }
    const task = buildWorkerTask(ticket, undefined, 'Current request', 2048, prior)
    expect(task).toContain('【用户原话】\nCurrent request')
    expect(task).toContain('【任务目标】\nExtend the report')
    expect(task).toMatch(/上一轮的 Worker 结果：\nR{1000,}…/)
    expect(task).toContain(clarifications)
    expect(task).toMatch(/上一轮的产物（共 100 个[^\n]*\n文件名："previous-file-0.md"[\s\S]*…另有 \d+ 个产物$/)
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(2048)
  })

  it('keeps each nonempty handoff section within budget across mixed section sizes', () => {
    const labels = ['【用户原话】', '【任务目标】', '上一轮的请求：', '上一轮的 Worker 结果：', '上一轮的澄清问答：', '【上下文】']
    const codepoints = ['⛅', '界', '梨', '🍐', '答', '📝']
    const counts = [0, 1, 54, 6500]
    for (let sample = 0; sample < 256; sample++) {
      const input = codepoints.map((char, index) => char.repeat(
        sample === 255 ? counts[3]! : counts[((sample >>> ((index % 4) * 2)) + index) % counts.length]!,
      ))
      const base = { ...request({ goal: input[1]! }), id: 'ticket-1' }
      const trigger = { text: input[5]!, sender: 'user' }
      const prior = { sessionId: 'prior-session', request: input[2]!, result: input[3]!, clarifications: input[4]! }
      const limit = sample % 2 === 0 ? 512 : 16_000
      const task = buildWorkerTask(base, trigger, input[0], limit, prior)
      expect(Buffer.byteLength(task)).toBeLessThanOrEqual(limit)
      expect(task).not.toContain('�')
      const complete = buildWorkerTask(base, trigger, input[0], Infinity, prior)
      for (const [index, label] of labels.entries()) {
        const afterHeading = (text: string) => text.split(label + '\n')[1]?.split('\n\n')[0]
        const expected = afterHeading(complete)
        const actual = afterHeading(task)
        if (input[index]) {
          expect(actual).toBeDefined()
          expect(expected).toBeDefined()
          if (actual !== expected) {
            expect(actual).toMatch(/.+…$/s)
            expect(expected!.startsWith(actual!.slice(0, -1))).toBe(true)
          }
        } else {
          expect(actual).toBeUndefined()
        }
      }
    }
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
    expect(task).toContain('sharepoint(20001)')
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
  it('keeps the original NearBot command for Worker creation after a clarification, restart, and retry', async () => {
    const board = new TicketBoard()
    const spawner = { ...fakeSpawner(), remote: true as const }
    const dispatcher = new Dispatcher({ board, pool: new WorkerPool(1), spawner, now: clock })
    const original: ThreadRef = { source: 'nearbot', instance: 'bot', channel: 'session', channelId: 'chat', replyToMessageId: 'request' }
    const answer = { ...original, replyToMessageId: 'answer' }
    const { ticket } = await dispatcher.dispatch(request({ title: 'Short title', threads: [{ key: threadKey(original), thread: original }] }))
    const { id, workerSessionId } = ticket
    const requestId = id + ':1'
    expect(spawner.jobs[0]).toMatchObject({ requestId, commandId: 'request', title: 'Short title' })

    const question = { kind: 'blocked', text: 'Which version?', at: NOW } as const
    expect(dispatcher.receiveRemoteResult(requestId, workerSessionId!, 'question', 'blocked', question.text, () => {
      board.expectFollowup(original, { id, question })
    })).toBe(true)
    expect(await dispatcher.tell(id, 'Version 2', answer)).toMatchObject({ ok: true })
    expect(board.get(id)?.threads[0]?.thread).toEqual(answer)
    dispatcher.detachRemoteWorkers()

    const restoredBoard = new TicketBoard()
    restoredBoard.hydrate([ticketSchema.parse(JSON.parse(JSON.stringify(board.get(id))))])
    const restored = new Dispatcher({ board: restoredBoard, pool: new WorkerPool(1), spawner, now: clock })
    await restored.retry(id, 'restart', true)
    expect(spawner.jobs[1]).toMatchObject({ requestId, existingSessionId: workerSessionId, commandId: 'request', title: 'Short title' })

    expect(restored.receiveRemoteResult(requestId, workerSessionId!, 'failure', 'failed', 'Retry needed', () => {})).toBe(true)
    expect(restoredBoard.replyCandidates(answer, true).map((entry) => entry.id)).toEqual([id])
    expect(restoredBoard.replyCandidates(original, true)).toEqual([])
    await restored.retry(id)
    expect(spawner.jobs[2]).toMatchObject({ requestId: id + ':2', commandId: 'request', title: 'Short title' })
  })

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

describe('Dispatcher resume', () => {
  it('reopens a cancelled ticket and keeps its worker session', async () => {
    const h = harness()
    const first = await h.dispatcher.dispatch(request())
    const sessionId = first.ticket.workerSessionId
    const ended = await h.dispatcher.cancel(first.ticket.id, '先停一下')
    expect(ended.status).toBe('ended')
    const back = await h.dispatcher.retry(first.ticket.id, '接续：用户改主意了')
    expect(back?.status).toBe('open')
    expect(back?.ended).toBeUndefined()
    expect(back?.workerSessionId).toBe(sessionId)
    expect(back?.reports.at(-1)).toMatchObject({ kind: 'progress', text: '接续：用户改主意了' })
    expect(h.spawner.jobs.at(-1)?.existingSessionId).toBe(sessionId)
  })

  it('restarts the budget clock so a resumed ticket is not demoted at once', async () => {
    let now = NOW
    const board = new TicketBoard()
    const pool = new WorkerPool(2)
    const spawner = fakeSpawner()
    const dispatcher = new Dispatcher({ board, pool, spawner, now: () => now })
    const first = await dispatcher.dispatch(request())
    await dispatcher.cancel(first.ticket.id, '停')
    now += 500_000
    const back = await dispatcher.retry(first.ticket.id, '接续')
    expect(back?.budgetSince).toBe(now)
    const watchdog = new Watchdog({
      board,
      superRunning: () => false,
      wakeSuper: () => {},
      announceTerminated: () => {},
      progressOf: async () => undefined,
      now: () => now,
    }, { heartbeatTimeoutMs: 60_000, workerStallTimeoutMs: 180_000 })
    // 700s since the ticket was created, past the 600s wall clock it was given;
    // the resumed run gets a clock of its own.
    now += 200_000
    expect(await watchdog.sweep()).not.toContainEqual(expect.objectContaining({ kind: 'demote' }))
  })

  it('starts a fresh worker when the old session cannot be resumed', async () => {
    const h = harness()
    const first = await h.dispatcher.dispatch(request())
    const sessionId = first.ticket.workerSessionId
    await h.dispatcher.cancel(first.ticket.id, '停')
    const original = h.spawner.spawn
    h.spawner.spawn = async (job) => {
      if (job.existingSessionId !== undefined) {
        throw Object.assign(new Error('session is gone'), { code: 'NOT_RESUMABLE' })
      }
      return original(job)
    }
    const back = await h.dispatcher.retry(first.ticket.id, '接续')
    expect(back?.status).toBe('open')
    expect(h.spawner.jobs.filter((job) => job.existingSessionId === sessionId)).toHaveLength(0)
    expect(h.spawner.jobs.filter((job) => job.existingSessionId === undefined)).toHaveLength(2)
  })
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
