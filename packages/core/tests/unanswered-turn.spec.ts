import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import type { InboundEvent, OutboundMessage, SourceFactory } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

/**
 * What happens to a turn that ends without using the only exit.
 *
 * It used to be answered for: the model's own prose went out as the conclusion.
 * That guess spoke into a real group on 2026-11-19, so the loop no longer
 * speaks — it tells the model the turn went silent and leaves the judgement to
 * the one party that can make it.
 */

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

function harness() {
  const delivered: { thread: ThreadRef; message: OutboundMessage }[] = []
  const inbox: string[] = []
  const definitions = new Map<string, ToolLike>()
  let goIdle: () => void = () => {}
  const idle = new Promise<void>((resolve) => {
    goIdle = resolve
  })
  const agent = {
    status: 'idle' as 'idle' | 'running',
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: (message: { content?: { type: string; text?: string }[] }) => {
      const text = (message.content ?? []).map((part) => part.text ?? '').join(' ')
      inbox.push(text)
    },
    cancel: () => {},
    whenIdle: () => idle,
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
    subagents: { startActivation: async () => ({ childId: 'w', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => {} }), sendMessage: async () => {}, interrupt: () => {} },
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

  const service = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110' })
  return { service, definitions, delivered, inbox, source, goIdle }
}

const groupA: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '100', channelName: '甲群' }
const groupB: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '200', channelName: '乙群' }

function event(thread: ThreadRef): InboundEvent {
  return {
    eventId: 'm-' + thread.channelId,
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

async function ready() {
  const h = harness()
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

    // Nothing was spoken into the conversation on the model's behalf — that is
    // the whole point of removing the floor.
    expect(h.delivered).toHaveLength(0)
    // The model itself is told, with the address it would answer to.
    expect(h.inbox).toHaveLength(2)
    const reminder = h.inbox[1] ?? ''
    expect(reminder).toContain('一条消息都没发')
    expect(reminder).toContain('mem:default:group:100')
  })

  it('says nothing when the turn used the tool, even for another conversation', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    const sent = await h.reply.execute({ text: '那个号 157 次请求', to: 'mem:default:group:200' })
    expect(sent['ok']).toBe(true)
    h.goIdle()
    await settle()

    // The model found the exit. Whether the group that asked is content with
    // what it did is not this loop's decision to make.
    expect(h.delivered).toHaveLength(1)
    expect(h.inbox).toHaveLength(1)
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
    await settle()
    expect(h.inbox).toHaveLength(2)
    expect(h.delivered).toHaveLength(0)
  })
})
