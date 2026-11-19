import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import type { InboundEvent, OutboundMessage, SourceFactory } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

/**
 * The floor under the outbound tool, and its one dangerous neighbour.
 *
 * A turn that answers in prose and stops used to leave a person watching a chat
 * window that never moves, so a turn that ends with the conversation still
 * waiting sends its last words out. The failure this file is about is the same
 * floor firing on a turn that had already answered — elsewhere, on purpose.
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

/** What the model wrote in prose this turn, as the session log would show it. */
const PROSE = '查完了，私聊发你了：那个号近 24 小时 157 次请求，82% 在 copilot 那条'

function harness() {
  const delivered: { thread: ThreadRef; message: OutboundMessage }[] = []
  const definitions = new Map<string, ToolLike>()
  let goIdle: () => void = () => {}
  const idle = new Promise<void>((resolve) => {
    goIdle = resolve
  })
  const agent = {
    status: 'idle' as 'idle' | 'running',
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: () => {},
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
    get: (name: string) =>
      name === 'sessionQuery'
        ? {
            filterEvents: async () => [{ type: 'assistant/message', text: PROSE }],
          }
        : undefined,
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
  return { service, definitions, delivered, source, goIdle }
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

describe('the silence floor', () => {
  it('sends the leftover prose when the turn never found the tool', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    h.goIdle()
    await settle()

    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]?.thread.channelId).toBe('100')
    expect(String(h.delivered[0]?.message.text)).toContain('私聊发你了')
  })

  it('leaves the prose alone when the turn already answered somewhere else', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    // The owner asked for the details in a private chat, so the answer goes
    // there and the group is still owed an acknowledgement.
    const sent = await h.reply.execute({ text: '那个号 157 次请求，82% 在 copilot 那条', to: 'mem:default:group:200' })
    expect(sent['ok']).toBe(true)
    h.goIdle()
    await settle()

    // The aside names channels the owner asked to keep out of the group. The
    // floor must not decide the group is owed it just because the group is
    // still waiting.
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]?.thread.channelId).toBe('200')
  })

  it('still sends the prose when the turn only said "still looking"', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    // A progress line is not an answer, and a turn that ends on one leaves the
    // person waiting exactly as a silent turn would.
    await h.reply.execute({ text: '查着呢', kind: 'progress', to: 'mem:default:group:200' })
    h.goIdle()
    await settle()

    expect(h.delivered).toHaveLength(2)
    expect(h.delivered.at(-1)?.thread.channelId).toBe('100')
  })

  it('stays quiet once a conclusion has closed the conversation', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    await h.reply.execute({ text: '在的' })
    h.goIdle()
    await settle()

    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]?.thread.channelId).toBe('100')
  })
})
