import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import type { InboundEvent } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function config(): Config {
  return {
    stateDir: '',
    maxWorkers: 3,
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
    llmProvider: 'newapi',
    llmModel: 'GLM5.2N',
    superReasoningEffort: 'off',
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    owners: [],
    adminOnlyGroups: [],
    persona: '',
    listen: ['747348481', '3509949348'],
  }
}

interface ToolLike {
  name: string
  execute(args: Record<string, unknown>): Promise<Record<string, unknown>>
}

interface Harness {
  readonly service: Orchestrator
  readonly record: {
    followups: unknown[]
    cancels: { cause: { kind?: string }; options: unknown }[]
    definitions: Map<string, ToolLike>
    activations: number
    disposed: number
    workerSignal: AbortSignal | undefined
    status: 'idle' | 'running'
  }
  /** Let the running worker finish, with the report a real one would produce. */
  finishWorker(): Promise<void>
}

function harness(): Harness {
  let settle: ((value: unknown) => void) | undefined
  const workerResult = new Promise<unknown>((resolve) => {
    settle = resolve
  })
  const record: Harness['record'] = {
    followups: [],
    cancels: [],
    definitions: new Map(),
    activations: 0,
    disposed: 0,
    workerSignal: undefined,
    status: 'idle',
  }
  const agent = {
    get status() {
      return record.status
    },
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: (message: unknown) => {
      record.followups.push(message)
    },
    cancel: (cause: { kind?: string }, options: unknown) => {
      record.cancels.push({ cause, options })
    },
  }

  const ctx = {
    workspaceRegistry: {
      create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }),
    },
    agents: {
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
    systemPrompt: {
      getSectionOrder: () => 0,
      getContextOrder: () => 0,
      section: () => {},
      context: () => () => {},
    },
    tools: {
      register: (definition: ToolLike) => {
        record.definitions.set(definition.name, definition)
        return () => {}
      },
      restrict: () => () => {},
    },
    subagents: {
      startActivation: async (spec: { signal?: AbortSignal }) => {
        record.activations += 1
        // What a person talking must never reach: the worker's own channel.
        record.workerSignal = spec.signal
        return {
          childId: 'worker-1',
          result: workerResult,
          dispose: async () => {
            record.disposed += 1
          },
        }
      },
      sendMessage: async () => {},
      interrupt: () => {},
    },
    get: () => undefined,
  } as unknown as Context

  const service = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110' })
  return {
    service,
    record,
    finishWorker: async () => {
      settle?.({ stopReason: 'completed', output: [{ type: 'text', text: '查清楚了：是缓存没带版本号' }] })
      // Two turns of the microtask queue: settle() runs on the promise, the
      // board write happens inside it.
      await new Promise((resolve) => setTimeout(resolve, 10))
    },
  }
}

function event(overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    eventId: 'msg-1',
    thread: group,
    sender: { id: '10001', name: '某甲' },
    text: '这个页面在手机上白屏了',
    attachments: [],
    addressed: true,
    origin: 'person',
    ...overrides,
  }
}

describe('a person talking while a worker is running', () => {
  it('interrupts the turn, answers first, and leaves the worker its own signal', async () => {
    const h = harness()
    await h.service.ingest('onebot', 'default', event())

    // Super delegates — as it does in production, through the tool.
    const dispatch = h.record.definitions.get('super110_dispatch')
    expect(dispatch).toBeDefined()
    const dispatched = await dispatch?.execute({ goal: '查清楚白屏的原因' })
    expect(dispatched?.['ok']).toBe(true)
    expect(h.record.activations).toBe(1)
    expect(h.record.workerSignal?.aborted).toBe(false)

    // Now a person speaks while the turn is running.
    h.record.status = 'running'
    const outcome = await h.service.ingest('onebot', 'default', event({ eventId: 'msg-2', text: '还在吗' }))

    expect(outcome).toBe('woken')
    expect(h.record.cancels).toHaveLength(1)
    expect(h.record.cancels[0]?.cause.kind).toBe('user')
    // The message reached the session: the person is answered first.
    expect(h.record.followups).toHaveLength(2)

    // The one thing this architecture may never get wrong: the worker is not
    // the turn. Its signal must still be live.
    expect(h.record.workerSignal?.aborted).toBe(false)
    expect(h.record.disposed).toBe(0)
  })

  it('still delivers the worker result after the interruption', async () => {
    const h = harness()
    await h.service.ingest('onebot', 'default', event())
    const dispatch = h.record.definitions.get('super110_dispatch')
    const dispatched = await dispatch?.execute({ goal: '查清楚白屏的原因' })
    const ticketId = String(dispatched?.['ticket_id'])

    h.record.status = 'running'
    await h.service.ingest('onebot', 'default', event({ eventId: 'msg-2', text: '还在吗' }))

    await h.finishWorker()

    const view = h.service.getTicket(ticketId)
    expect(view?.latestReport?.kind).toBe('ready')
    expect(view?.latestReport?.text).toContain('缓存没带版本号')
    expect(view?.stage).toBe('person/review')
    expect(h.record.disposed).toBe(0)
  })

  it('cancels the worker only when the ticket is cancelled, not when a person speaks', async () => {
    const h = harness()
    await h.service.ingest('onebot', 'default', event())
    const dispatch = h.record.definitions.get('super110_dispatch')
    const dispatched = await dispatch?.execute({ goal: '查清楚白屏的原因' })
    const ticketId = String(dispatched?.['ticket_id'])

    h.record.status = 'running'
    await h.service.ingest('onebot', 'default', event({ eventId: 'msg-2', text: '还在吗' }))
    expect(h.record.disposed).toBe(0)

    const cancel = h.record.definitions.get('super110_cancel')
    await cancel?.execute({ ticket_id: ticketId, reason: '不用查了' })
    expect(h.record.disposed).toBe(1)
    expect(h.record.workerSignal?.aborted).toBe(true)
    expect(h.service.getTicket(ticketId)?.status).toBe('ended')
  })
})
