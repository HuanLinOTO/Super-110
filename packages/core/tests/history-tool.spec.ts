import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import type { HistoryEntry, InboundEvent, SourceFactory } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

interface ToolLike {
  name: string
  execute(args: Record<string, unknown>): Promise<Record<string, unknown>>
}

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
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    superAgentPreset: 'super110-router',
    owners: [],
    adminOnlyGroups: [],
    persona: '',
    listen: ['100', '900'],
  }
}

const group: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '100' }

const forwardRows: HistoryEntry[] = [
  { id: 'forward:0', at: 1_700_000_000_000, sender: { id: '1', name: '甲' }, text: '转发里的第一句', attachments: [] },
]

const rows: HistoryEntry[] = [
  { id: 'm-0', at: 1_700_000_000_000, sender: { id: '3509949348', name: '幻灵' }, text: 'lumiya-extra-billing.csv', attachments: [] },
  { id: 'm-1', at: 1_700_000_001_000, sender: { id: '262444672', name: '灵灵灵' }, text: '这个', attachments: [] },
]

function harness(read: 'ok' | 'absent' = 'ok') {
  const defs = new Map<string, ToolLike>()
  const calls: number[] = []
  const forwards: string[] = []
  const agent = {
    status: 'idle' as 'idle' | 'running',
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: () => {},
    cancel: () => {},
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
        defs.set(definition.name, definition)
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
      deliver: async (thread) => ({ thread }),
      ...(read === 'absent'
        ? {}
        : {
            history: async (_thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]> => {
              calls.push(limit)
              return rows.slice(-limit)
            },
            forward: async (_thread: ThreadRef, forwardId: string): Promise<readonly HistoryEntry[]> => {
              forwards.push(forwardId)
              return forwardRows
            },
          }),
    }),
  }

  const service = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110' })
  return { service, defs, calls, forwards, source }
}

function event(): InboundEvent {
  return {
    eventId: 'm-1',
    thread: group,
    sender: { id: '262444672', name: '灵灵灵' },
    text: '这个',
    attachments: [],
    addressed: true,
    origin: 'person',
  }
}

async function ready(read: 'ok' | 'absent' = 'ok') {
  const h = harness(read)
  await h.service.start()
  h.service.registerSource(h.source)
  await h.service.startSource('mem', 'default', {}, h.source)
  await h.service.ingest('mem', 'default', event())
  const history = h.defs.get('super110_history')
  const forward = h.defs.get('super110_forward')
  if (history === undefined) throw new Error('super110_history was not registered')
  if (forward === undefined) throw new Error('super110_forward was not registered')
  return { ...h, history, forward }
}

describe('super110_history', () => {
  it('reads back the conversation that is waiting', async () => {
    const h = await ready()
    const result = await h.history.execute({})
    expect(result['ok']).toBe(true)
    expect(result['thread']).toBe('group:100')
    expect((result['lines'] as string[])[0]).toContain('lumiya-extra-billing.csv')
  })

  it('clamps the count instead of trusting it', async () => {
    const h = await ready()
    await h.history.execute({ count: 9999 })
    expect(h.calls.at(-1)).toBe(50)
    await h.history.execute({ count: -3 })
    expect(h.calls.at(-1)).toBe(1)
  })

  it('says the platform will not say, rather than returning nothing', async () => {
    const h = await ready('absent')
    const result = await h.history.execute({})
    // "I cannot read it" is actionable; an empty list reads as "nothing happened".
    expect(result['reason']).toBe('unreadable')
  })

  it('refuses a conversation it cannot resolve', async () => {
    const h = await ready()
    const result = await h.history.execute({ to: 'group:555' })
    expect(result['reason']).toBe('no-thread')
  })
})

describe('super110_forward', () => {
  it('opens a merged forward with the id from the placeholder', async () => {
    const h = await ready()
    const result = await h.forward.execute({ id: '777' })
    expect(result['ok']).toBe(true)
    expect(h.forwards).toEqual(['777'])
    expect((result['lines'] as string[])[0]).toContain('转发里的第一句')
  })

  it('refuses an empty id instead of guessing one', async () => {
    const h = await ready()
    expect((await h.forward.execute({ id: '  ' }))['reason']).toBe('empty-id')
  })

  it('says the platform will not expand one', async () => {
    const h = await ready('absent')
    expect((await h.forward.execute({ id: '777' }))['reason']).toBe('unreadable')
  })
})
