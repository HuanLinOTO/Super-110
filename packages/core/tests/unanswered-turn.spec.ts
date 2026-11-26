import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, type Message, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import type { InboundEvent, OutboundMessage, SourceFactory } from '../src/source/contract.ts'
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
    listen: ['mem:default:group:100', 'mem:default:group:200'],
  }
}

interface ToolLike {
  name: string
  execute(args: Record<string, unknown>): Promise<Record<string, unknown>>
}

type WorkerResult = { stopReason: string; output: { type: string; text: string }[] }

function harness(workerTurns: Promise<WorkerResult>[]) {
  const delivered: { thread: ThreadRef; message: OutboundMessage }[] = []
  const inbox: string[] = []
  const definitions = new Map<string, ToolLike>()
  const messages: Message[] = []
  let idle: PromiseWithResolvers<void> | undefined
  function goIdle(text?: string) {
    if (text !== undefined) {
      messages.push(createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'gw', model: 'm' } }))
    }
    idle?.resolve()
    idle = undefined
  }
  const agent = {
    status: 'idle' as 'idle' | 'running',
    session: { id: 'super110-super', header: { createdAt: 0 }, deriveMessages: () => messages.slice() },
    followup: (message: UserMessage) => {
      idle ??= Promise.withResolvers<void>()
      messages.push(message)
      inbox.push(message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(' '))
    },
    cancel: () => {},
    whenIdle: () => idle?.promise ?? Promise.resolve(),
  }
  const ctx = {
    workspaceRegistry: { create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }) },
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
    systemPrompt: { getSectionOrder: () => 0, getContextOrder: () => 0, section: () => {}, context: () => () => {} },
    tools: {
      register: (definition: ToolLike) => {
        definitions.set(definition.name, definition)
        return () => {}
      },
      restrict: () => () => {},
    },
    subagents: { startActivation: async () => ({ childId: 'w', result: workerTurns.shift() ?? Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => {} }), sendMessage: async () => {}, interrupt: () => {} },
    get: () => undefined,
  } as unknown as Context

  const source: SourceFactory = {
    kind: 'mem',
    create: (instance) => ({
      kind: 'mem',
      instance,
      start: async () => {},
      stop: async () => {},
      deliver: async (thread, message) => {
        delivered.push({ thread, message })
        return { thread }
      },
    }),
  }

  const service = new Orchestrator({ ctx, config: { ...config(), maxWorkers: 1 }, stateDir: '/tmp/super110' })
  return { service, definitions, delivered, inbox, source, goIdle }
}

const groupA: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '100', channelName: '甲群' }
const groupB: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '200', channelName: '乙群' }

function event(thread: ThreadRef): InboundEvent {
  return {
    eventId: 'm-' + (thread.replyToMessageId ?? thread.channelId),
    thread,
    sender: { id: '1', name: '某甲' },
    text: '查一下那个号最近的请求',
    attachments: [],
    addressed: true,
    origin: 'person',
  }
}

/** Let the idle handler's promise chain run to completion. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function ready(workerTurns: Promise<WorkerResult>[] = []) {
  const h = harness(workerTurns)
  await h.service.start()
  h.service.registerSource(h.source)
  await h.service.startSource('mem', 'default', {}, h.source)
  const reply = h.definitions.get('super110_reply')
  if (reply === undefined) throw new Error('super110_reply was not registered')
  return { ...h, reply }
}

describe('a turn that ends without using the tool', () => {
  it('tells the model it said nothing, and names who is waiting', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    expect(h.inbox).toHaveLength(1)
    h.goIdle()
    await settle()

    // Initial assistant prose is not sent; the model gets a chance to reply.
    expect(h.delivered).toHaveLength(0)
    // The model itself is told, with the address it would answer to.
    expect(h.inbox).toHaveLength(2)
    const reminder = h.inbox[1] ?? ''
    expect(reminder).toContain('super110_reply')
    expect(reminder).toContain('mem:default:group:100')
  })

  it('still reminds Super when it only replied to another conversation', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    const sent = await h.reply.execute({ text: '那个号 157 次请求', to: 'mem:default:group:200' })
    expect(sent['ok']).toBe(true)
    h.goIdle()
    await settle()

    expect(h.delivered).toHaveLength(1)
    expect(h.inbox).toHaveLength(2)
    expect(h.inbox[1]).toContain('mem:default:group:100')
  })

  it('says nothing once the conversation has been answered', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.reply.execute({ text: '在的' })
    h.goIdle()
    await settle()

    expect(h.delivered).toHaveLength(1)
    expect(h.inbox).toHaveLength(1)
  })

  it('does not arm itself on the reminder it just sent', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    h.goIdle()
    await settle()
    // The reminder starts a turn of its own. If that turn armed another check,
    // a model that stays silent would be nagged forever; only an inbound wake
    // arms this, so the inbox stops at the reminder.
    h.goIdle()
    await settle()
    expect(h.inbox).toHaveLength(2)
    expect(h.delivered).toHaveLength(0)
  })

  it('delivers a reply only through the tool, scoped to the exact inbound command despite older pending requests', async () => {
    const h = await ready()
    const older = { ...groupA, replyToMessageId: 'older' }
    const thread = { ...groupA, replyToMessageId: 'current' }
    await h.service.ingest('mem', 'default', event(older))
    h.goIdle()
    await settle()
    h.goIdle('Do not send this prose.')
    await settle()
    expect(h.inbox).toHaveLength(2)
    expect(h.delivered).toHaveLength(0)

    await h.service.ingest('mem', 'default', event(thread))
    h.goIdle('Do not send the initial prose.')
    await settle()
    expect(h.inbox).toHaveLength(4)
    expect(h.inbox[3]).toContain('mem:default:group:100#reply=current')
    expect(h.inbox[3]).not.toContain('#reply=older')
    expect(h.delivered).toHaveLength(0)

    expect(await h.reply.execute({ text: '37 + 58 = 95.', to: 'mem:default:group:100#reply=current' })).toMatchObject({ ok: true })
    h.goIdle()
    await settle()
    expect(h.delivered).toEqual([{ thread, message: { text: '37 + 58 = 95.' } }])
    expect(h.inbox).toHaveLength(4)
  })

  it('does not retry a request delegated to a worker', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    expect(await h.definitions.get('super110_dispatch')!.execute({ goal: '查请求' })).toMatchObject({ ok: true })
    h.goIdle('Internal handoff note.')
    await settle()
    expect(h.inbox).toHaveLength(1)
    expect(h.delivered).toHaveLength(0)
  })

  it('reminds Super about both unhandled commands when they arrive before idle', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.service.ingest('mem', 'default', event(groupB))
    h.goIdle('This belongs to the second room.')
    await settle()
    expect(h.inbox.slice(2)).toEqual([
      expect.stringContaining('mem:default:group:100'),
      expect.stringContaining('mem:default:group:200'),
    ])
    expect(h.delivered).toHaveLength(0)
  })

  it.each(['retry', 'cancel'])('re-prompts when %s does not answer the new command', async (action) => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'original' }))
    const { ticket_id } = await h.definitions.get('super110_dispatch')!.execute({ goal: '查请求' })
    h.goIdle()
    await settle()
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: action }))
    expect(await h.definitions.get('super110_' + action)!.execute({ ticket_id })).toMatchObject({ ok: true })
    const beforeIdle = h.inbox.length
    h.goIdle()
    await settle()
    expect(h.inbox.slice(beforeIdle)).toEqual([expect.stringContaining('mem:default:group:100#reply=' + action)])
  })

  it('does not retry a command whose clarification answer was queued by tell', async () => {
    const initial = Promise.withResolvers<WorkerResult>()
    const occupying = Promise.withResolvers<WorkerResult>()
    const h = await ready([initial.promise, occupying.promise])
    const dispatch = h.definitions.get('super110_dispatch')!
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'ask' }))
    const { ticket_id } = await dispatch.execute({ goal: '查请求' })
    h.service.reportFromWorker({ sessionId: 'w', text: '要哪种格式？', milestone: 'decision' })
    initial.resolve({ stopReason: 'completed', output: [] })
    expect(await h.reply.execute({ text: '要哪种格式？', ticket_id })).toMatchObject({ ok: true })
    h.goIdle()
    await settle()

    await h.service.ingest('mem', 'default', event(groupB))
    await dispatch.execute({ goal: '占用槽位' })
    await h.service.ingest('mem', 'default', event({ ...groupA, replyToMessageId: 'answer' }))
    expect(await h.definitions.get('super110_tell')!.execute({
      ticket_id, message: '用纯文本', reply_to: 'mem:default:group:100#reply=answer',
    })).toMatchObject({ ok: true, queued: true })
    const beforeIdle = h.inbox.length
    h.goIdle()
    await settle()
    expect(h.inbox).toHaveLength(beforeIdle)
    await h.service.dispose()
  })
})
