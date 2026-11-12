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
  const history = h.defs.get('reset')
  const forward = h.defs.get('super110_forward')
  if (history === undefined) throw new Error('super110_history was not registered')
  if (forward === undefined) throw new Error('super110_forward was not registered')
  return { ...h, history, forward }
}

describe('resetSession', () => {
  it('drops the tickets that belonged to the conversation', async () => {
    const h = harness('ok')
    await h.service.start()
    h.service.registerSource(h.source)
    await h.service.startSource('mem', 'default', {}, h.source)
    await h.service.ingest('mem', 'default', event())
    const dispatch = h.defs.get('super110_dispatch')
    if (dispatch === undefined) throw new Error('super110_dispatch was not registered')
    await dispatch.execute({ goal: '查一下那张表的行数' })
    expect(h.service.listTickets()).toHaveLength(1)

    const result = await h.service.resetSession()
    // A ticket is a request made in this conversation, so leaving sixteen
    // finished ones behind made a reset look like it did nothing.
    expect(result.tickets).toBe(1)
    expect(h.service.listTickets()).toHaveLength(0)
  })
})
