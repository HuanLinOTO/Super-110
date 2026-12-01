import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import { replyAddress, threadKey, type ThreadRef } from '../src/domain/model.ts'
import { renderInbound } from '../src/prompt/persona.ts'
import { renderUiInteraction } from '../src/domain/ui-evidence.ts'
import type { InboundEvent, OutboundMessage, SourceFactory, SourceHost } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

function config(): Config {
  return {
    stateDir: '',
    maxWorkers: 2,
    heartbeatTimeoutMs: 60_000,
    workerTurnTimeoutMs: 600_000,
    workerStallTimeoutMs: 180_000,
    backgroundJobLimitMs: 1_800_000,
    superTurnTimeoutMs: 900_000,
    watchdogIntervalMs: 5000,
    maxToolRounds: 20,
    workerWorkspace: '',
    leadUpCount: 8,
    md2imgMaxMarkdownChars: 8_000,
    maxOutputTokens: 32_768,
    llmProvider: 'gw',
    llmModel: 'm',
    superReasoningEffort: 'off',
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    superAgentPreset: 'super110-router',
    owners: [],
    adminOnlyGroups: [],
    persona: '',
    // Full addresses: the list is the one statement of where the bot belongs, and
    // a bare id cannot say which instance or which kind of conversation it means.
    listen: ['mem:default:group:100', 'mem:default:group:200', 'mem:default:private:900'],
  }
}

interface ToolLike {
  name: string
  execute(args: Record<string, unknown>): Promise<Record<string, unknown>>
}

type WorkerResult = { stopReason: string; output: { type: string; text: string }[] }

function harness(overrides: Partial<Config> = {}, workerResult?: Promise<WorkerResult> | (() => Promise<WorkerResult>), sourceKind = 'mem') {
  let sourceHost: SourceHost | undefined
  const delivered: { thread: ThreadRef; message: OutboundMessage }[] = []
  const definitions = new Map<string, ToolLike>()
  const workerMessages: string[] = []
  const notices: string[] = []
  let refuseWorkerMessage = false
  const agent = {
    status: 'idle' as 'idle' | 'running',
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: (message: { content: { text?: string }[] }) => { notices.push(message.content[0]?.text ?? '') },
    cancel: () => {},
  }
  const ctx = {
    workspaceRegistry: { create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }) },
    agents: {
      get: () => ({ status: 'running', whenIdle: async () => {} }),
      resume: async (o: { setup?: (c: Context) => void }) => {
        o.setup?.(ctx as unknown as Context)
        return { agent, dispose: async () => {} }
      },
      create: async (o: { setup?: (c: Context) => void }) => {
        o.setup?.(ctx as unknown as Context)
        return { agent, dispose: async () => {} }
      },
    },
    permissionPresets: { set: () => {} },
    sessionTitle: { rename: () => {} },
    systemPrompt: { getSectionOrder: () => 0, getContextOrder: () => 0, section: () => {}, context: () => () => {} },
    tools: {
      register: (definition: ToolLike) => {
        definitions.set(definition.name, definition)
        return () => {}
      },
      restrict: () => () => {},
    },
    subagents: {
      startActivation: async () => ({
        childId: 'w',
        result: typeof workerResult === 'function' ? workerResult() : workerResult ?? Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }),
      sendMessage: async (_parent: unknown, _id: unknown, blocks: { text: string }[]) => {
        if (refuseWorkerMessage) throw new Error('worker temporarily unavailable')
        workerMessages.push(blocks[0]!.text)
      },
      interrupt: () => {},
    },
    get: () => undefined,
  } as unknown as Context

  const source: SourceFactory = {
    kind: sourceKind,
    create: (instance, _config, host) => {
      sourceHost = host
      return {
        kind: sourceKind,
        instance,
        start: async () => {},
        stop: async () => {},
        deliver: async (thread, message) => {
          delivered.push({ thread, message })
          return { thread }
        },
      }
    },
  }

  const service = new Orchestrator({ ctx, config: { ...config(), ...overrides }, stateDir: '/tmp/super110' })
  return { service, definitions, delivered, source, workerMessages, notices, refuseWorker: () => { refuseWorkerMessage = true }, getSourceHost: () => sourceHost! }
}

function event(thread: ThreadRef, overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    eventId: 'm-' + thread.channelId,
    thread,
    sender: { id: '1', name: '某甲' },
    text: '在吗',
    attachments: [],
    addressed: true,
    origin: 'person',
    ...overrides,
  }
}

const groupA: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '100', channelName: '甲群' }
const groupB: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '200', channelName: '乙群' }

async function readyWith(overrides: Partial<Config> = {}, workerResult?: Parameters<typeof harness>[1], sourceKind = 'mem'): Promise<ReturnType<typeof harness> & { reply: ToolLike }> {
  const h = harness(overrides, workerResult, sourceKind)
  await h.service.start()
  h.service.registerSource(h.source)
  await h.service.startSource(sourceKind, 'default', {}, h.source)
  const reply = h.definitions.get('super110_reply')
  if (reply === undefined) throw new Error('super110_reply was not registered')
  return { ...h, reply }
}

function ready(): ReturnType<typeof readyWith> {
  return readyWith()
}

describe('reply routing when several conversations wait', () => {
  it.each([
    ['default', 'session', 'default'],
    ['second', 'session', undefined],
    ['default', 'peer', undefined],
  ] as const)('scopes batched result turns to one chat connection (second target: %s/%s)', async (instance, channel, expected) => {
    const result = Promise.withResolvers<WorkerResult>()
    const h = await readyWith({ listenMode: 'denylist', listen: [] }, result.promise, 'nearbot')
    await h.service.startSource('nearbot', 'second', {})
    const first: ThreadRef = { source: 'nearbot', instance: 'default', channel: 'session', channelId: 'chat', replyToMessageId: 'first' }
    const second: ThreadRef = { ...first, instance, channel, replyToMessageId: 'second' }
    const dispatch = h.definitions.get('super110_dispatch')!
    const ids = []
    for (const thread of [first, second]) {
      await h.service.ingest('nearbot', thread.instance, event(thread, {
        eventId: thread.replyToMessageId!, origin: thread.channel === 'peer' ? 'peer' : 'person',
      }))
      ids.push(String((await dispatch.execute({ goal: 'Produce a result', title: 'Produce result' }))['ticket_id']))
    }
    result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] })
    await vi.waitFor(() => expect(ids.map((id) => h.service.getTicket(id)?.latestReport?.kind)).toEqual(['ready', 'ready']))
    expect(await h.service['watchdog'].sweep()).toContainEqual({
      kind: 'wake-super', ticketIds: expect.arrayContaining(ids),
    })

    const chatSource = () => h.service.sourceForResident('nearbot', true, 'session')?.instance
    expect(chatSource()).toBe(expected)
    expect(await h.reply.execute({ text: 'Done' })).toMatchObject({ ok: false })
    h.service.notify('A notice with no chat target')
    expect(chatSource()).toBeUndefined()
  })

  it('wakes Super with the answer address if the queued clarification cannot wake the worker', async () => {
    const initialTurn = Promise.withResolvers<WorkerResult>()
    const occupyingTurn = Promise.withResolvers<WorkerResult>()
    const turns = [initialTurn, occupyingTurn]
    const h = await readyWith({ maxWorkers: 1 }, () => turns.shift()!.promise)
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'one' }, { eventId: 'one' }))
    const dispatch = h.definitions.get('super110_dispatch')!
    const id = String((await dispatch.execute({ goal: '等澄清' }))['ticket_id'])
    h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })
    initialTurn.resolve({ stopReason: 'completed', output: [] })
    expect((await h.reply.execute({ text: '要哪种格式？', ticket_id: id }))['ok']).toBe(true)
    await h.service.ingest('mem', 'default', event(groupB))
    await dispatch.execute({ goal: '占用槽位' })
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'two' }, { eventId: 'two', text: '用纯文本' }))
    const address = 'mem:default:group:100#reply=two'
    expect(await h.definitions.get('super110_tell')!.execute({ ticket_id: id, message: '用纯文本', reply_to: address }))
      .toMatchObject({ ok: true, queued: true })
    h.refuseWorker()
    occupyingTurn.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '完成了' }] })
    await vi.waitFor(() => expect(h.service.getTicket(id)?.latestReport?.kind).toBe('failed'))
    expect(h.notices).toContainEqual(expect.stringMatching(/澄清答复未能送达.*mem:default:group:100#reply=two/))
  })

  it('keeps a clarification open when the worker finishes before the question is delivered', async () => {
    const worker = Promise.withResolvers<{ stopReason: string; output: { type: string; text: string }[] }>()
    const h = await readyWith({}, worker.promise)
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'one' }, { eventId: 'one' }))
    const dispatch = await h.definitions.get('super110_dispatch')!.execute({ goal: '一个需要澄清的任务' })
    const id = String(dispatch['ticket_id'])
    h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })
    worker.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '要哪种格式？' }] })
    await vi.waitFor(() => expect(h.service.getTicket(id)?.stage).not.toBe('working'))
    expect((await h.reply.execute({ text: '要哪种格式？', ticket_id: id }))['ok']).toBe(true)
    expect(h.service.getTicket(id)).toMatchObject({ status: 'open', latestReport: { kind: 'blocked' } })
  })

  it('delivers a blocked ticket’s clarification to a chat without a message-specific reply address', async () => {
    const worker = Promise.withResolvers<WorkerResult>()
    const h = await readyWith({}, worker.promise)
    await h.service.ingest('mem', 'default', event(groupA))
    const dispatch = h.definitions.get('super110_dispatch')!
    const id = String((await dispatch.execute({ goal: '等澄清' }))['ticket_id'])
    const question = '要哪种格式？'
    expect(h.service.reportFromWorker({ sessionId: 'w', text: question, milestone: 'decision' }))
      .toMatchObject({ ok: true, ticketId: id, kind: 'blocked' })

    expect(await h.reply.execute({ text: question, ticket_id: id })).toMatchObject({ ok: true })
    expect(h.delivered).toEqual([{ thread: groupA, message: { text: question } }])
    expect(h.service.getTicket(id)).toMatchObject({ status: 'open', latestReport: { kind: 'blocked' } })
    worker.resolve({ stopReason: 'completed', output: [] })
  })

  it('does not record an unrelated chat conclusion as a delivered worker question', async () => {
    const worker = Promise.withResolvers<WorkerResult>()
    const h = await readyWith({}, worker.promise)
    await h.service.ingest('mem', 'default', event(groupA))
    const id = String((await h.definitions.get('super110_dispatch')!.execute({ goal: '等澄清' }))['ticket_id'])
    h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })
    expect(await h.reply.execute({ text: '今天是星期五' })).toMatchObject({ ok: true })
    expect(h.delivered).toEqual([{ thread: groupA, message: { text: '今天是星期五' } }])

    await h.service.ingest('mem', 'default', event(groupA, { eventId: 'two', text: '用纯文本' }))
    expect(await h.definitions.get('super110_tell')!.execute({
      ticket_id: id, message: '用纯文本', reply_to: 'mem:default:group:100',
    })).toMatchObject({ ok: false, reason: 'not-awaiting-answer' })
    expect(h.workerMessages).toEqual([])
    worker.resolve({ stopReason: 'completed', output: [] })
  })

  it('lets Super match an unquoted OneBot group message to a delivered clarification', async () => {
    const worker = Promise.withResolvers<WorkerResult>()
    const thread = { ...groupA, source: 'onebot' }
    const address = 'onebot:default:group:100'
    const h = await readyWith({ listen: [address] }, worker.promise, 'onebot')
    await h.service.ingest('onebot', 'default', event(thread))
    const id = String((await h.definitions.get('super110_dispatch')!.execute({ goal: '等澄清' }))['ticket_id'])
    const question = '要哪种格式？'
    h.service.reportFromWorker({ sessionId: 'w', text: question, milestone: 'decision' })
    expect(await h.reply.execute({ text: question, ticket_id: id })).toMatchObject({ ok: true })
    expect(h.delivered).toEqual([{ thread, message: { text: question } }])
    const answer = '用纯文本'
    await h.service.ingest('onebot', 'default', event(thread, { eventId: 'two', addressed: false, text: answer }))
    expect(h.notices).toContainEqual(expect.stringContaining(answer))
    expect(h.workerMessages).toEqual([])
    expect(await h.definitions.get('super110_tell')!.execute({
      ticket_id: id, message: answer, reply_to: address,
    })).toMatchObject({ ok: true })
    expect(h.workerMessages).toEqual([expect.stringContaining('Clarification — Q: 要哪种格式？\nA: 用纯文本')])
    worker.resolve({ stopReason: 'completed', output: [] })
  })

  it('does not bind an unrelated unquoted OneBot reply to a ready ticket', async () => {
    const worker = Promise.withResolvers<WorkerResult>()
    const thread = { ...groupA, source: 'onebot' }
    const h = await readyWith({ listen: ['onebot:default:group:100'] }, worker.promise, 'onebot')
    await h.service.ingest('onebot', 'default', event(thread))
    const id = String((await h.definitions.get('super110_dispatch')!.execute({ goal: '检查结果' }))['ticket_id'])
    worker.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '检查完毕' }] })
    await vi.waitFor(() => expect(h.service.getTicket(id)?.latestReport?.kind).toBe('ready'))
    await h.service.ingest('onebot', 'default', event(thread, { eventId: 'unrelated', text: '今天星期几？' }))
    expect(await h.reply.execute({ text: '今天是星期五' })).toMatchObject({ ok: true })
    expect(h.delivered).toEqual([{ thread, message: { text: '今天是星期五' } }])
    expect(h.service.getTicket(id)?.status).toBe('open')
    const reply = { text: '检查完毕', ticket_id: id, to: 'onebot:default:group:100' }
    expect(await h.reply.execute(reply)).toMatchObject({ ok: false, reason: 'verification-required' })
    expect(await h.reply.execute({
      ...reply, verification_verdict: 'unverified', verification_notes: '无法独立核对。',
    })).toMatchObject({ ok: true })
    expect(h.service.getTicket(id)?.status).toBe('ended')
  })

  it('relays a reviewed unquoted OneBot reply for the single ready ticket without a ticket ID', async () => {
    const worker = Promise.withResolvers<WorkerResult>()
    const thread = { ...groupA, source: 'onebot' }
    const address = 'onebot:default:group:100'
    const h = await readyWith({ listen: [address] }, worker.promise, 'onebot')
    await h.service.ingest('onebot', 'default', event(thread))
    const id = String((await h.definitions.get('super110_dispatch')!.execute({ goal: '检查结果' }))['ticket_id'])
    worker.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '检查完毕' }] })
    await vi.waitFor(() => expect(h.service.getTicket(id)?.latestReport?.kind).toBe('ready'))

    expect(await h.reply.execute({
      to: address, text: '检查完毕', verification_verdict: 'unverified', verification_notes: '无法独立核对。',
    })).toMatchObject({ ok: true })
    expect(h.delivered).toEqual([{ thread, message: {
      text: '检查完毕\n\n未完全核验：无法独立核对。', workerVerification: 'unverified',
    } }])
    expect(h.service.getTicket(id)?.status).toBe('ended')
  })

  it('does not forward an unrelated command to a worker awaiting clarification', async () => {
    const worker = Promise.withResolvers<{ stopReason: string; output: { type: string; text: string }[] }>()
    const h = await readyWith({}, worker.promise)
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'one' }, { eventId: 'one' }))
    const dispatch = await h.definitions.get('super110_dispatch')!.execute({ goal: '一个需要澄清的任务' })
    const id = String(dispatch['ticket_id'])
    h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })
    expect((await h.reply.execute({ text: '要哪种格式？', ticket_id: id }))['ok']).toBe(true)
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'other' }, { eventId: 'other', text: '今天星期几？' }))
    expect(h.workerMessages).toEqual([])
    worker.resolve({ stopReason: 'completed', output: [] })
  })

  it.each(['telegram', 'discord', 'nearbot'])('resumes an idle %s worker with the question actually delivered and its answer', async (source) => {
    const worker = Promise.withResolvers<WorkerResult>()
    const thread = { ...groupA, source, channel: source === 'nearbot' ? 'session' : groupA.channel }
    const address = `${source}:default:${thread.channel}:100`
    const initial = source === 'nearbot' ? { ...thread, replyToMessageId: 'one' } : thread
    const answer = source === 'nearbot' ? { ...thread, replyToMessageId: 'two' } : thread
    const h = await readyWith({ listen: [address] }, worker.promise, source)
    await h.service.ingest(source, 'default', event(initial, { eventId: 'one' }))
    const id = String((await h.definitions.get('super110_dispatch')!.execute({ goal: '等澄清' }))['ticket_id'])
    const question = '要哪种格式？'
    h.service.reportFromWorker({ sessionId: 'w', text: question, milestone: 'decision' })
    worker.resolve({ stopReason: 'completed', output: [] })
    await vi.waitFor(() => expect(h.service.getTicket(id)?.stage).not.toBe('working'))
    expect(await h.reply.execute({ text: question, ticket_id: id })).toMatchObject({ ok: true })
    expect(h.delivered).toEqual([{ thread: initial, message: { text: question } }])

    await h.service.ingest(source, 'default', event(answer, { eventId: 'two', text: '用纯文本' }))
    const forwarded = h.workerMessages.slice()
    expect(await h.definitions.get('super110_tell')!.execute({
      ticket_id: id, message: '用纯文本', reply_to: source === 'nearbot' ? address + '#reply=two' : address,
    })).toMatchObject({ ok: true, woken: true })
    expect(forwarded).toEqual([])
    expect(h.workerMessages).toEqual([expect.stringContaining('Clarification — Q: 要哪种格式？\nA: 用纯文本')])
  })

  it('pairs a late answer with the delivered question, not a newer undelivered question', async () => {
    const first = Promise.withResolvers<WorkerResult>()
    const second = Promise.withResolvers<WorkerResult>()
    const turns = [first, second]
    const h = await readyWith({}, () => turns.shift()!.promise)
    const initial = { ...groupA, replyToMessageId: 'one' }
    const answer = { ...groupA, replyToMessageId: 'two' }
    await h.service.ingest('mem', 'default', event(initial, { eventId: 'one' }))
    const id = String((await h.definitions.get('super110_dispatch')!.execute({ goal: '等澄清' }))['ticket_id'])
    h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })
    expect(await h.reply.execute({ text: '要哪种格式？', ticket_id: id })).toMatchObject({ ok: true })
    first.resolve({ stopReason: 'completed', output: [] })
    await vi.waitFor(async () => {
      await h.service.retryTicket(id)
      expect(turns).toHaveLength(0)
    })
    h.service.reportFromWorker({ sessionId: 'w', text: '要用哪种语言？', milestone: 'decision' })
    await h.service.ingest('mem', 'default', event(answer, { eventId: 'two', text: '用纯文本' }))
    expect(await h.definitions.get('super110_tell')!.execute({
      ticket_id: id, message: '用纯文本', reply_to: 'mem:default:group:100#reply=two',
    })).toMatchObject({ ok: true })
    expect(h.workerMessages).toEqual([expect.stringContaining('Clarification — Q: 要哪种格式？\nA: 用纯文本')])
    second.resolve({ stopReason: 'completed', output: [] })
  })

  it.each(['result', 'question'] as const)('attributes a %s to its own ticket when two tickets share one command', async (kind) => {
    const questionTurn = Promise.withResolvers<WorkerResult>()
    const resultTurn = Promise.withResolvers<WorkerResult>()
    const turns = [questionTurn, resultTurn]
    const h = await readyWith({}, () => turns.shift()!.promise)
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'shared' }, { eventId: 'shared' }))
    const dispatch = h.definitions.get('super110_dispatch')!
    const questionId = String((await dispatch.execute({ goal: '需要澄清' }))['ticket_id'])
    h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })
    const resultId = String((await dispatch.execute({ goal: '给出结果' }))['ticket_id'])
    resultTurn.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '已完成' }] })
    await vi.waitFor(() => expect(h.service.getTicket(resultId)?.latestReport?.kind).toBe('ready'))
    const isQuestion = kind === 'question'
    const text = isQuestion ? '要哪种格式？' : '已完成'
    expect(await h.reply.execute({ text })).toMatchObject({ ok: false, reason: 'ambiguous-ticket' })
    expect(h.delivered).toHaveLength(0)
    expect(await h.reply.execute({
      text, ticket_id: isQuestion ? questionId : resultId,
      ...(isQuestion ? {} : { verification_verdict: 'unverified', verification_notes: '下属没有提供可核实的证据。' }),
    })).toMatchObject({ ok: true })
    expect(h.service.getTicket(resultId)?.status).toBe(isQuestion ? 'open' : 'ended')
    expect(h.service.getTicket(questionId)?.status).toBe('open')
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'answer' }, { eventId: 'answer', text: '用纯文本' }))
    expect(await h.definitions.get('super110_tell')!.execute({
      ticket_id: questionId, message: '用纯文本', reply_to: 'mem:default:group:100#reply=answer',
    })).toMatchObject(isQuestion ? { ok: true } : { ok: false, reason: 'not-awaiting-answer' })
    questionTurn.resolve({ stopReason: 'completed', output: [] })
  })

  it('delivers both Worker results in the one conclusion for a shared clarification answer', async () => {
    const h = await readyWith({ listenMode: 'denylist', listen: [] }, undefined, 'nearbot')
    const answer: ThreadRef = { source: 'nearbot', instance: 'default', channel: 'session', channelId: 'chat', replyToMessageId: 'answer' }
    await h.service.ingest('nearbot', 'default', event(answer, { eventId: 'answer' }))
    const board = h.service['board']
    const question = { kind: 'blocked', text: 'Which version?', at: Date.now() } as const
    const ids = ['tk-1', 'tk-2']
    for (const id of ids) {
      const request = { ...answer, replyToMessageId: id }
      board.create({
        id, goal: id, status: 'open', priority: 'normal', budget: { maxTurns: 30, wallMs: 600_000 },
        threads: [{ key: threadKey(request), thread: request, awaitingFollowup: question }],
        originTriggerId: id, workerResultId: id, workerQuestionResultId: id,
        clarificationDelivery: { thread: answer, planOffset: 0 },
      })
      board.acceptFollowup(id)
      board.update(id, (ticket) => ({ ...ticket, workerQuestionResultId: undefined }))
    }
    board.report(ids[0]!, { kind: 'ready', text: 'Published the release.', at: Date.now() })
    const reply = { to: replyAddress(answer), verification_verdict: 'unverified', verification_notes: 'No independent evidence.' }
    expect(await h.reply.execute({ ...reply, text: 'Published the release.', ticket_id: ids[0] }))
      .toMatchObject({ ok: false, reason: 'shared-answer-in-progress' })
    board.report(ids[1]!, { kind: 'ready', text: 'Updated the changelog.', at: Date.now() })
    expect(await h.reply.execute({ ...reply, text: 'Published the release.', ticket_id: ids[0] }))
      .toMatchObject({ ok: false, reason: 'shared-answer-needs-all-tickets' })
    expect(h.delivered).toHaveLength(0)
    expect(await h.reply.execute({ ...reply, text: 'Published the release and updated the changelog.', ticket_ids: ids }))
      .toMatchObject({ ok: true })
    expect(h.delivered.map(({ thread }) => thread.replyToMessageId)).toEqual(['answer'])
    expect(ids.map((id) => board.get(id)?.status)).toEqual(['ended', 'ended'])
  })

  it('requires a ticket-scoped citation for each result in a verified shared conclusion', async () => {
    const h = await readyWith({ listenMode: 'denylist', listen: [] }, undefined, 'nearbot')
    const answer: ThreadRef = { source: 'nearbot', instance: 'default', channel: 'session', channelId: 'chat', replyToMessageId: 'answer' }
    await h.service.ingest('nearbot', 'default', event(answer, { eventId: 'answer' }))
    const board = h.service['board']
    const question = { kind: 'blocked', text: 'Which version?', at: Date.now() } as const
    const ids = ['tk-1', 'tk-2']
    for (const id of ids) {
      const request = { ...answer, replyToMessageId: id }
      board.create({
        id, goal: id, status: 'open', priority: 'normal', budget: { maxTurns: 30, wallMs: 600_000 },
        threads: [{ key: threadKey(request), thread: request, awaitingFollowup: question }],
        originTriggerId: id, workerResultId: id, workerQuestionResultId: id,
        clarificationDelivery: { thread: answer, planOffset: 0 },
        workerArtifacts: [{ name: 'findings.md', body: 'Findings for ' + id }],
      })
      board.acceptFollowup(id)
      board.update(id, (ticket) => ({ ...ticket, workerQuestionResultId: undefined }))
      board.report(id, { kind: 'ready', text: 'Done ' + id, at: Date.now() })
    }
    const reply = {
      to: replyAddress(answer), text: 'Both are done.', ticket_ids: ids,
      verification_verdict: 'verified', verification_notes: 'Read both findings files.',
    }
    expect(await h.reply.execute({ ...reply, verified_evidence: ['findings.md'] }))
      .toMatchObject({ ok: false, reason: 'verification-evidence' })
    expect(await h.reply.execute({ ...reply, verified_evidence: ['tk-1:findings.md'] }))
      .toMatchObject({ ok: false, reason: 'verification-evidence' })
    expect(h.delivered).toHaveLength(0)
    expect(await h.reply.execute({ ...reply, verified_evidence: ['tk-1:findings.md', 'tk-2:findings.md'] }))
      .toMatchObject({ ok: true })
    expect(ids.map((id) => board.get(id)?.status)).toEqual(['ended', 'ended'])
  })

  it('verifies an interactive result only with a completed UI interaction record', async () => {
    const h = await readyWith({ listenMode: 'denylist', listen: [] }, undefined, 'nearbot')
    const answer: ThreadRef = { source: 'nearbot', instance: 'default', channel: 'session', channelId: 'chat', replyToMessageId: 'answer' }
    await h.service.ingest('nearbot', 'default', event(answer, { eventId: 'answer' }))
    const board = h.service['board']
    const question = { kind: 'blocked', text: 'Which theme?', at: Date.now() } as const
    const request = { ...answer, replyToMessageId: 'game' }
    const failed = renderUiInteraction('1', { task: 'Play one round.', status: 'incomplete', turns: 9, actions: 9, report: 'Start did nothing.' })
    const played = renderUiInteraction('2', { task: 'Play one round.', status: 'completed', turns: 4, actions: 3, report: 'Scored 312 ms.' })
    board.create({
      id: 'game', goal: 'Reaction game', status: 'open', priority: 'normal', budget: { maxTurns: 30, wallMs: 600_000 },
      threads: [{ key: threadKey(request), thread: request, awaitingFollowup: question }],
      originTriggerId: 'game', workerResultId: 'game', workerQuestionResultId: 'game', interactive: true,
      clarificationDelivery: { thread: answer, planOffset: 0 },
      workerArtifacts: [{ name: 'notes.md', body: 'Built the page.' }, failed, played],
    })
    board.acceptFollowup('game')
    board.update('game', (ticket) => ({ ...ticket, workerQuestionResultId: undefined }))
    board.report('game', { kind: 'ready', text: 'The game is live.', at: Date.now() })
    const reply = {
      to: replyAddress(answer), text: 'The game is live.', ticket_id: 'game',
      verification_verdict: 'verified', verification_notes: 'Played a round in the browser.',
    }
    expect(await h.reply.execute({ ...reply, verified_evidence: ['notes.md'] }))
      .toMatchObject({ ok: false, reason: 'verification-interaction' })
    expect(await h.reply.execute({ ...reply, verified_evidence: [failed.name] }))
      .toMatchObject({ ok: false, reason: 'verification-interaction' })
    expect(h.delivered).toHaveLength(0)
    expect(await h.reply.execute({ ...reply, verified_evidence: ['notes.md', played.name] }))
      .toMatchObject({ ok: true })
    expect(board.get('game')?.status).toBe('ended')
  })

  it('closes the original ticket by delivering the result to the command answering its clarification', async () => {
    const worker = Promise.withResolvers<{ stopReason: string; output: { type: string; text: string }[] }>()
    const h = await readyWith({}, worker.promise)
    const initial = { ...groupA, replyToMessageId: 'one' }
    const followup = { ...groupA, replyToMessageId: 'two' }
    await h.service.ingest('mem', 'default', event(initial, { eventId: 'one' }))
    const dispatch = await h.definitions.get('super110_dispatch')!.execute({ goal: '一个需要澄清的任务' })
    const id = String(dispatch['ticket_id'])
    expect(h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })).toMatchObject({ ok: true, ticketId: id })
    expect((await h.reply.execute({ text: '要哪种格式？', ticket_id: id }))['ok']).toBe(true)
    expect(h.service.getTicket(id)?.status).toBe('open')
    await h.service.ingest('mem', 'default', event(followup, { eventId: 'two', text: '用纯文本' }))
    const tell = h.definitions.get('super110_tell')!
    expect(h.workerMessages).toEqual([])
    expect(await tell.execute({ ticket_id: id, message: '用纯文本', reply_to: 'mem:default:group:100#reply=two' }))
      .toMatchObject({ ok: true })
    expect(h.workerMessages).toEqual([expect.stringContaining('用纯文本')])
    worker.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '这是结果' }] })
    await vi.waitFor(() => expect(h.service.getTicket(id)?.latestReport?.kind).toBe('ready'))
    expect((await h.reply.execute({
      text: '这是结果', to: 'mem:default:group:100#reply=two',
      verification_verdict: 'unverified', verification_notes: '无法独立检查下属的结果。',
    }))['ok']).toBe(true)
    expect(h.delivered.map(entry => entry.thread.replyToMessageId)).toEqual(['one', 'two'])
    expect(h.service.getTicket(id)?.status).toBe('ended')
  })

  it('retires a conclusion confirmed later by the source, without retiring other commands', async () => {
    const h = await ready()
    const earlier = { ...groupA, replyToMessageId: 'one' }
    await h.service.ingest('mem', 'default', event(earlier, { eventId: 'one' }))
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'two' }, { eventId: 'two' }))
    expect((await h.reply.execute({ text: 'not yet' }))['reason']).toBe('ambiguous-target')
    h.getSourceHost().onReplyDelivered?.(earlier)
    expect((await h.reply.execute({ text: 'two' }))['ok']).toBe(true)
    expect(h.delivered[0]?.thread.replyToMessageId).toBe('two')
  })

  it('gives each command in a single session its own published reply address', async () => {
    const h = await ready()
    const first = { ...groupA, replyToMessageId: 'one' }
    const second = { ...groupA, replyToMessageId: 'two' }
    await h.service.ingest('mem', 'default', event(first, { eventId: 'one' }))
    await h.service.ingest('mem', 'default', event(second, { eventId: 'two' }))
    const address = (thread: ThreadRef) => renderInbound({
      thread, sender: { id: 'person', name: 'Person' }, text: 'hello', addressed: true, at: 0,
    }).match(/reply_to="([^"]+)"/)?.[1]
    expect(address(first)).not.toBe(address(second))
    expect((await h.reply.execute({ text: 'which command?' }))['reason']).toBe('ambiguous-target')
    expect((await h.reply.execute({ text: 'which command?', to: 'group:100' }))['reason']).toBe('unknown-target')
    expect((await h.reply.execute({ text: 'one', to: address(first) }))['ok']).toBe(true)
    expect((await h.reply.execute({ text: 'two', to: 'group:100' }))['ok']).toBe(true)
    expect(h.delivered.map(entry => entry.thread.replyToMessageId)).toEqual(['one', 'two'])
  })

  it('refuses a reply with no target and names the candidates', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.service.ingest('mem', 'default', event(groupB, { eventId: 'm-2' }))

    const result = await h.reply.execute({ text: '好' })
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('ambiguous-target')
    // Guessing here would put one group's answer in the other group's chat.
    expect(h.delivered).toHaveLength(0)
    const candidates = result['candidates'] as { reply_to: string }[]
    // The full address, not `group:100`: a channel id is only unique within one
    // platform, and a model that answers `group:100` could be answering on any of
    // them.
    expect(candidates.map((entry) => entry.reply_to).sort()).toEqual([
      'mem:default:group:100',
      'mem:default:group:200',
    ])
  })

  it('sends to the named conversation, and a conclusion retires it', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.service.ingest('mem', 'default', event(groupB, { eventId: 'm-2' }))

    const first = await h.reply.execute({ text: '甲群的问题', to: 'group:100' })
    expect(first['ok']).toBe(true)
    expect(h.delivered[0]?.thread.channelId).toBe('100')

    // Only group B is still waiting, so the default is unambiguous again.
    const second = await h.reply.execute({ text: '乙群的回答' })
    expect(second['ok']).toBe(true)
    expect(h.delivered[1]?.thread.channelId).toBe('200')
  })

  it('keeps a conversation pending while only a progress line went out', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.service.ingest('mem', 'default', event(groupB, { eventId: 'm-2' }))

    const progress = await h.reply.execute({ text: '查着呢', kind: 'progress', to: 'group:100' })
    expect(progress['ok']).toBe(true)
    // "还在查" has not answered anyone, so the ambiguity must remain.
    const stillAmbiguous = await h.reply.execute({ text: '好' })
    expect(stillAmbiguous['reason']).toBe('ambiguous-target')
  })

  it('rejects an unknown to instead of falling back to the newest thread', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    const result = await h.reply.execute({ text: '好', to: 'group:999' })
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('unknown-target')
    expect(h.delivered).toHaveLength(0)
  })

  it('has no default target once nothing is waiting, so a poke from the panel cannot land in a group', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.reply.execute({ text: '在的' })

    // Nothing is owed an answer now. A turn started from the Web UI used to fall
    // back to "the last thread seen" and speak into whichever group had spoken
    // most recently — which is how one test message reached two real groups.
    const result = await h.reply.execute({ text: '面板里的一句话' })
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('no-thread')
    expect(h.delivered).toHaveLength(1)
  })

  it('does not answer into a waiting group when the wake came from another one', async () => {
    const h = await ready()
    // Group A asked, was answered, and its work went out to a worker.
    await h.service.ingest('mem', 'default', event(groupA))
    await h.reply.execute({ text: '在的', to: 'group:100' })
    // Group B is now the one waiting.
    await h.service.ingest('mem', 'default', event(groupB, { eventId: 'm-2' }))
    // The wake that follows belongs to A's ticket, not to B's question. This is
    // the shape that used to misfire: "the only conversation waiting" was B, so
    // A's finished work was delivered to B and B was retired as answered.
    h.service.notify('下属已经干完 tk-1', '下属完成 tk-1', groupA)

    const result = await h.reply.execute({ text: '甲群那件事做完了' })
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('ambiguous-target')
    expect(h.delivered).toHaveLength(1)

    // Named, it goes to A.
    const named = await h.reply.execute({ text: '甲群那件事做完了', to: 'mem:default:group:100' })
    expect(named['ok']).toBe(true)
    expect(h.delivered.at(-1)?.thread.channelId).toBe('100')
  })

  it('answers the conversation a notice names even when nobody is owed a reply', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.reply.execute({ text: '在的' })
    // Nothing is waiting now, but this turn was woken by a notice that says
    // which conversation it is about — that is enough to speak there.
    h.service.notify('票据 tk-1 有结果', '票据 tk-1', groupA)

    const result = await h.reply.execute({ text: '甲群那件事做完了' })
    expect(result['ok']).toBe(true)
    expect(h.delivered.at(-1)?.thread.channelId).toBe('100')
  })

  it('still answers a single waiting conversation without a target', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    const result = await h.reply.execute({ text: '在的' })
    expect(result['ok']).toBe(true)
    expect(h.delivered[0]?.thread.channelId).toBe('100')
  })
})

describe('reply targets come from the listening lists, not from history', () => {
  it('sends to a configured conversation nobody has spoken in yet', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    // Nobody has ever messaged from private:900 — "tell the owner" is exactly
    // this case, and only a config-derived target can serve it.
    const result = await h.reply.execute({ text: '搞定了', to: 'private:900' })
    expect(result['ok']).toBe(true)
    expect(h.delivered.at(-1)?.thread).toMatchObject({ channel: 'private', channelId: '900' })
  })

  it('lists the conversations it would accept when it refuses a name', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    const result = await h.reply.execute({ text: '好', to: 'group:555' })
    expect(result['reason']).toBe('unknown-target')
    // One list: what the refusal names is what resolveThread would have taken.
    const message = String(result['message'])
    expect(message).toContain('group:100')
    expect(message).toContain('private:900')
  })

  it('refuses a short address that fits two conversations', async () => {
    // The same id on two platforms: a bare `group:100` names neither, and
    // picking the first one remembered is how a QQ group number becomes a
    // Telegram chat.
    const h = await readyWith({ listen: ['mem:default:group:100', 'other:default:group:100'] })
    await h.service.ingest('mem', 'default', event(groupA))

    const short = await h.reply.execute({ text: '好', to: 'group:100' })
    expect(short['reason']).toBe('unknown-target')
    expect(h.delivered).toHaveLength(0)

    const full = await h.reply.execute({ text: '好', to: 'mem:default:group:100' })
    expect(full['ok']).toBe(true)
    expect(h.delivered[0]?.thread.source).toBe('mem')
  })

  it('says the deployment can speak nowhere instead of naming a format', async () => {
    const h = await readyWith({ listen: [] })
    const result = await h.reply.execute({ text: '好' })
    expect(result['reason']).toBe('no-thread')
    expect(String(result['message'])).toContain('名单是空的')
  })
})
