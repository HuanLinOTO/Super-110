import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import type { HistoryEntry, InboundEvent, SourceFactory } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

function config(overrides: Partial<Config> = {}): Config {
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
    ...overrides,
  }
}

const group: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '100' }

function row(id: string, name: string, uid: string, text: string): HistoryEntry {
  return { id, at: 1_700_000_000_000, sender: { id: uid, name }, text, attachments: [] }
}

const asked = row('m-1', '灵灵灵', '262444672', '这个')
const earlier = row('m-0', '多玩幻灵qwq', '3509949348', 'C:\\Users\\huanlin\\Downloads\\lumiya-extra-billing-20261108.csv')

function harness(options: { read?: 'ok' | 'absent' | 'throws'; window?: number; rows?: HistoryEntry[] } = {}) {
  const read = options.read ?? 'ok'
  const rows = options.rows ?? [earlier, asked]
  const prompts: string[] = []
  const calls: number[] = []
  const agent = {
    status: 'idle' as 'idle' | 'running',
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: (message: { content: readonly { type: string; text?: string }[] }) => {
      prompts.push(message.content.map((block) => block.text ?? '').join(''))
    },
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
    tools: { register: () => () => {}, restrict: () => () => {} },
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
              if (read === 'throws') throw new Error('platform said no')
              return rows.slice(-limit)
            },
          }),
    }),
  }

  const service = new Orchestrator({
    ctx,
    config: config(options.window === undefined ? {} : { leadUpCount: options.window }),
    stateDir: '/tmp/super110',
  })
  return { service, prompts, calls, source }
}

function event(): InboundEvent {
  return {
    eventId: 'm-1',
    thread: group,
    sender: { id: '262444672', name: '灵灵灵' },
    text: '@3509949348 这个',
    attachments: [],
    addressed: true,
    origin: 'person',
  }
}

async function ready(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options)
  await h.service.start()
  h.service.registerSource(h.source)
  await h.service.startSource('mem', 'default', {}, h.source)
  return h
}

function contextOf(prompt: string): string {
  return /<context>(.*)<\/context>/.exec(prompt)?.[1] ?? ''
}

describe('the lead-up to a wake-up', () => {
  it('arrives with the message, so a second sentence has a first one', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event())
    const lead = contextOf(h.prompts[0] ?? '')
    // Ambient traffic is dropped before it reaches the model, so without this
    // the quoted file path was nowhere: not in the prompt, not in the session.
    expect(lead).toContain('lumiya-extra-billing-20261108.csv')
    expect(lead).toContain('多玩幻灵qwq(3509949348)')
  })

  it('does not repeat the message being answered', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event())
    expect(contextOf(h.prompts[0] ?? '')).not.toContain('这个')
  })

  it('asks for one row more than the window, so it can drop that row', async () => {
    const h = await ready({ window: 3 })
    await h.service.ingest('mem', 'default', event())
    expect(h.calls).toEqual([4])
  })

  it('costs nothing when the window is closed', async () => {
    const h = await ready({ window: 0 })
    await h.service.ingest('mem', 'default', event())
    expect(h.calls).toEqual([])
    expect(h.prompts[0]).not.toContain('<context>')
  })

  it('survives a source that cannot read history', async () => {
    const h = await ready({ read: 'absent' })
    expect(await h.service.ingest('mem', 'default', event())).toBe('woken')
    expect(h.prompts[0]).toContain('这个')
    expect(h.prompts[0]).not.toContain('<context>')
  })

  it('survives a platform that refuses to answer', async () => {
    const h = await ready({ read: 'throws' })
    expect(await h.service.ingest('mem', 'default', event())).toBe('woken')
    expect(h.prompts[0]).toContain('这个')
  })

  it('bounds one long line instead of letting it become the prompt', async () => {
    const h = await ready({ rows: [row('m-2', '甲', '1', 'x'.repeat(400)), asked] })
    await h.service.ingest('mem', 'default', event())
    const lead = contextOf(h.prompts[0] ?? '')
    expect([...lead].filter((ch) => ch === 'x')).toHaveLength(200)
    expect(lead.endsWith('…')).toBe(true)
  })
})
